import type { Translate } from '../client-locale.js'
import type { StatusFeed } from '../status-stream.js'
import type { RemoteDevice, RemoteStatus, RemoteToolsPreference } from './types.js'

export type RemoteControlCall = <T>(endpoint: string, payload?: unknown) => Promise<T>

export interface InputTriggerCandidate {
  name: string
  label: string
  description: string
  icon: unknown
  section: string
  value: string
}

export interface InputTriggerSourceLike {
  trigger: '@'
  name: string
  order: number
  showGroupTitle: false
  candidates: (
    session: unknown,
    request: { query: string; signal?: AbortSignal },
  ) => Promise<InputTriggerCandidate[]>
  onPick: (pick: { candidate: { label?: string; name: string; value: string } }) => { text: string }
}

export interface InputTriggersServiceLike {
  registerSource(source: InputTriggerSourceLike): () => void
}

export interface RemoteHostMentionSourceDeps {
  control: RemoteControlCall
  remoteTools: RemoteToolsPreference
  t: Translate
  icon: unknown
  hostCache: Map<string, RemoteDevice>
}

export interface InstallRemoteHostMentionOptions {
  inputTriggers: InputTriggersServiceLike
  control: RemoteControlCall
  statusFeed: StatusFeed<RemoteStatus>
  remoteTools: RemoteToolsPreference
  t: Translate
  icon: unknown
  isHostcTunnel?: boolean
  hostCache?: Map<string, RemoteDevice>
  retryDelaysMs?: readonly number[]
}

const DEFAULT_RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const

function isUnsupportedSettingsEndpointError(reason: unknown): boolean {
  if (typeof reason !== 'object' || reason === null || !('code' in reason)) return false
  const code = (reason as { code?: unknown }).code
  return code === 'METHOD_NOT_FOUND' || code === 'METHOD_NOT_ALLOWED' || code === 'FEATURE_NOT_SUPPORTED'
}

export function createRemoteHostMentionSource(deps: RemoteHostMentionSourceDeps): InputTriggerSourceLike {
  return {
    trigger: '@',
    name: '主机',
    order: -20,
    showGroupTitle: false,
    candidates: async (_session, request) => {
      const enabled = deps.remoteTools.read()
      if (enabled === false || request.signal?.aborted) return []
      if (enabled === undefined) {
        let settings: { config?: { remoteTools?: { enabled?: boolean } } } | undefined
        try {
          settings = await deps.control<{ config?: { remoteTools?: { enabled?: boolean } } }>('settings.get')
        } catch (reason) {
          if (request.signal?.aborted || deps.remoteTools.read() === false) return []
          if (!isUnsupportedSettingsEndpointError(reason)) return []
          if (deps.remoteTools.read() === undefined) deps.remoteTools.publish(true)
        }
        if (request.signal?.aborted || deps.remoteTools.read() === false) return []
        if (settings !== undefined) {
          if (settings.config?.remoteTools?.enabled === false) {
            deps.remoteTools.publish(false)
            return []
          }
          if (deps.remoteTools.read() === undefined) {
            deps.remoteTools.publish(true)
          }
        }
      }
      const devices = await deps.control<RemoteDevice[]>('devices').catch(() => [])
      if (request.signal?.aborted || deps.remoteTools.read() === false) return []
      const query = request.query.trim().toLocaleLowerCase()
      const section = deps.t('host')
      return devices
        .filter(device => device.online && (query === '' || `${device.name} ${device.deviceId}`.toLocaleLowerCase().includes(query)))
        .map(device => {
          deps.hostCache.set(device.name, device)
          return {
            name: device.name,
            label: device.name,
            description: deps.t('remoteHostMention', { platform: device.platform }),
            icon: deps.icon,
            section,
            value: JSON.stringify({ deviceId: device.deviceId, label: device.name, platform: device.platform }),
          }
        })
    },
    onPick: pick => {
      // Use the selected candidate's identity, never the name-keyed UI
      // cache: multiple Hosts can have the same display name.
      const host = JSON.parse(pick.candidate.value) as { deviceId: string; label: string }
      return { text: `@${host.label} (Remote hostId=${JSON.stringify(host.deviceId)}) ` }
    },
  }
}

export function installRemoteHostMentionSource(options: InstallRemoteHostMentionOptions): () => void {
  if (options.isHostcTunnel) return () => {}

  const hostCache = options.hostCache ?? new Map<string, RemoteDevice>()
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
  const source = createRemoteHostMentionSource({
    control: options.control,
    remoteTools: options.remoteTools,
    t: options.t,
    icon: options.icon,
    hostCache,
  })

  let disposed = false
  let unregisterSource: (() => void) | undefined
  let clickBound = false
  let probing = false
  let retryIndex = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let unsubscribeStatus: (() => void) | undefined

  const stopHostFileOpen = (event: Event): void => {
    if (typeof Element === 'undefined') return
    const target = event.target instanceof Element
      ? event.target.closest('button,[role="button"],a') ?? event.target
      : undefined
    if (!(target instanceof Element)) return
    const text = target.textContent?.trim().replace(/^@/, '') ?? ''
    const device = hostCache.get(text)
    if (!device) return
    event.preventDefault()
    event.stopImmediatePropagation()
    let invocation = `@${device.name}`
    let container: Element | null = target
    for (let depth = 0; depth < 20 && container !== null; depth += 1) {
      const candidate = container.textContent?.trim() ?? ''
      if (candidate.includes(device.name) && candidate.length > invocation.length && candidate.length < 4000) invocation = candidate
      container = container.parentElement
    }
    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent('dsh-remote-host-reference', {
        detail: { label: device.name, platform: device.platform, deviceId: device.deviceId, invocation },
      }))
    }
  }

  const mount = (): void => {
    if (disposed || unregisterSource !== undefined) return
    if (!clickBound && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('click', stopHostFileOpen, true)
      clickBound = true
    }
    unregisterSource = options.inputTriggers.registerSource(source)
  }

  const unmount = (): void => {
    if (clickBound && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('click', stopHostFileOpen, true)
      clickBound = false
    }
    if (unregisterSource !== undefined) {
      const unregister = unregisterSource
      unregisterSource = undefined
      unregister()
    }
    hostCache.clear()
  }

  const clearRetry = (): void => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
    if (unsubscribeStatus !== undefined) {
      const unsubscribe = unsubscribeStatus
      unsubscribeStatus = undefined
      unsubscribe()
    }
  }

  const sync = (): void => {
    const enabled = options.remoteTools.read()
    if (enabled === true) {
      clearRetry()
      mount()
    } else if (enabled === false) {
      clearRetry()
      unmount()
    }
  }

  const scheduleRetry = (): void => {
    if (disposed || options.remoteTools.read() !== undefined) return
    if (unsubscribeStatus === undefined) {
      let ignoreInitialStatusReplay = true
      unsubscribeStatus = options.statusFeed.subscribe(status => {
        if (ignoreInitialStatusReplay) {
          ignoreInitialStatusReplay = false
          return
        }
        if (!disposed && options.remoteTools.read() === undefined && status.controlUnavailable !== true) {
          void probe()
        }
      })
      ignoreInitialStatusReplay = false
    }
    if (retryTimer === undefined && retryIndex < retryDelaysMs.length) {
      const delayMs = retryDelaysMs[retryIndex++]!
      retryTimer = setTimeout(() => {
        retryTimer = undefined
        void probe()
      }, delayMs)
    }
  }

  const probe = async (): Promise<void> => {
    if (disposed || probing || options.remoteTools.read() !== undefined) return
    probing = true
    let shouldRetry = false
    try {
      const settings = await options.control<{ config?: { remoteTools?: { enabled?: boolean } } }>('settings.get')
      if (disposed || options.remoteTools.read() !== undefined) return
      clearRetry()
      options.remoteTools.publish(settings?.config?.remoteTools?.enabled !== false)
    } catch (reason) {
      if (disposed || options.remoteTools.read() !== undefined) return
      if (isUnsupportedSettingsEndpointError(reason)) {
        // Older Hosts without settings.get still expose the @ host source;
        // showGroupTitle: false keeps the pending menu from flashing a header.
        clearRetry()
        options.remoteTools.publish(true)
      } else {
        shouldRetry = true
      }
    } finally {
      probing = false
    }
    if (shouldRetry) scheduleRetry()
  }

  const unsubscribePreference = options.remoteTools.subscribe(sync)
  if (options.remoteTools.read() !== undefined) {
    sync()
  } else {
    void probe()
  }

  return () => {
    disposed = true
    clearRetry()
    unsubscribePreference()
    unmount()
  }
}
