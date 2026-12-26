type Fetch = typeof globalThis.fetch

const IP_HOST = /^(?:[\d.]+|\[[0-9a-f:]+\])$/i

export interface LanWebPageLocation {
  readonly href?: string
  readonly protocol?: string
  readonly hostname?: string
  readonly origin?: string
  readonly search?: string
}

export interface LanWebProbeOptions {
  readonly desktop?: boolean
}

function resolveLanStatusUrl(location: string | LanWebPageLocation | undefined): URL | undefined {
  if (location === undefined) return undefined
  let protocol: string | undefined
  let hostname: string | undefined
  let origin: string | undefined
  let search: string | undefined

  const rawHref = typeof location === 'string' ? location : location.href
  if (typeof rawHref === 'string' && rawHref.length > 0) {
    try {
      const page = new URL(rawHref)
      protocol = page.protocol
      hostname = page.hostname
      origin = page.origin
      search = page.search
    } catch {
      return undefined
    }
  } else if (typeof location === 'object' && location !== null) {
    protocol = location.protocol
    hostname = location.hostname
    origin = location.origin
    search = location.search
  } else {
    return undefined
  }

  if (protocol !== 'http:' || typeof hostname !== 'string' || !IP_HOST.test(hostname)) return undefined
  // Same-machine LAN leases also use loopback. The navigation hint only enables
  // the authenticated probe, never direct routing by itself.
  if (hostname.startsWith('127.') || hostname === '[::1]') {
    const navigation = globalThis.performance?.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined
    if (!navigation?.serverTiming?.some(metric => metric.name === 'dsh-lan')) return undefined
  }
  if (typeof search === 'string' && new URLSearchParams(search).get('dshDesktop') === '1') return undefined
  if (typeof origin !== 'string' || origin.length === 0) return undefined
  try {
    return new URL('/__remote/lan-status', origin)
  } catch {
    return undefined
  }
}

export function createLanWebProbe(
  original: Fetch,
  location: string | LanWebPageLocation | undefined,
  options: LanWebProbeOptions = {},
): ((signal: AbortSignal) => Promise<boolean>) | undefined {
  if (options.desktop === true) return undefined
  const statusUrl = resolveLanStatusUrl(location)
  if (statusUrl === undefined) return undefined

  let verified: boolean | undefined
  let pending: Promise<boolean> | undefined

  return async signal => {
    signal.throwIfAborted()
    if (verified !== undefined) return verified
    pending ??= original(statusUrl, {
      credentials: 'same-origin',
      signal: AbortSignal.timeout(10_000),
    }).then(response => {
      void response.body?.cancel().catch(() => undefined)
      if (response.status === 204 && response.headers.get('x-dsh-web-lan') === '1') {
        verified = true
      } else if (response.status === 404 || response.status === 405 || (response.status >= 200 && response.status < 300)) {
        verified = false
      }
      return verified ?? false
    }).catch(() => false).finally(() => { pending = undefined })

    const probe = pending
    return new Promise<boolean>((resolve, reject) => {
      const onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
      void probe.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    })
  }
}
