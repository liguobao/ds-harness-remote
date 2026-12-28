import type { Translate } from '../client-locale.js'
import type { StatusFeed } from '../status-stream.js'
import type {
  ClientReact,
  PortalRenderer,
  RemoteStatus,
  SessionsClientServiceLike,
  WorkspacesClientServiceLike,
} from './types.js'

/**
 * The local sidebar keeps its Workspace groups but hides the synthetic remote
 * ones. Remote Sessions are rendered here under their own project groups.
 */
export interface FederatedSectionProps {
  t: Translate
  statusFeed: StatusFeed<RemoteStatus>
  sessions: SessionsClientServiceLike
  workspaces: WorkspacesClientServiceLike
  openSession: (sessionId: string) => void
  archiveSession?: (sessionId: string) => Promise<void> | void
  setPinned?: (sessionId: string, pinned: boolean) => Promise<void> | void
  openSessionMenu?: (
    target: { kind: 'session'; value: { sessionId: string; displayTitle: string } },
    point: { x: number; y: number },
  ) => void
}

interface SummaryLike {
  id: string
  title?: string
  displayTitle?: string
  cwd?: string
  parentId?: string
  origin?: unknown
  blank?: boolean
  running?: boolean
  updatedAt: number
}

interface SessionsSnapshotLike {
  ids: ReadonlyArray<string>
  byId: Readonly<Record<string, SummaryLike | undefined>>
  phase: string
}

interface WorkspaceLike {
  workspaceId: string
  title: string
  path: string
  sessionIds: ReadonlyArray<string>
  /** Membership before federation accounts for remote Ungrouped Sessions. */
  sourceSessionIds?: ReadonlyArray<string>
}

interface WorkspacesSnapshotLike {
  items: ReadonlyArray<WorkspaceLike>
  archivedSessionIds?: ReadonlyArray<string>
  pinnedSessionIds?: ReadonlyArray<string>
  phase?: string
}

export interface FederatedSessionRow {
  readonly sessionId: string
  readonly title: string
  readonly updatedAt: number
  readonly hostId: string
  readonly hostName: string
  readonly workspaceTitle: string
  readonly ungrouped?: boolean
  readonly running: boolean
  /** Stable source key: the remote Workspace id, or a cwd fallback for orphan Sessions. */
  readonly workspaceKey: string
  readonly cwd?: string
}

export interface FederatedSessionGroup {
  readonly key: string
  readonly title: string
  readonly hostName: string
  readonly ungrouped?: boolean
  readonly rows: FederatedSessionRow[]
}

const FEDERATED_PREFIX = 'remote~'

function encodedFederatedHostId(hostId: string): string {
  return encodeURIComponent(hostId).replace(/~/g, '%7E')
}

/** Compare project paths without separator or trailing-slash differences; Windows paths are case-insensitive. */
export function workspacePathKey(path: string): string {
  const slashed = path.replace(/\\/g, '/')
  const windowsPath = /^(?:[A-Za-z]:\/|\/\/)/.test(slashed)
  const normalized = slashed.replace(/\/+$/u, '') || (slashed.startsWith('/') ? '/' : '')
  return windowsPath ? normalized.toLowerCase() : normalized
}

/** Parse a composite Session id into its physical Host and native Session ids. */
export function parseFederatedSessionId(sessionId: string): { hostId: string; nativeId: string } | undefined {
  if (!sessionId.startsWith(FEDERATED_PREFIX)) return undefined
  const end = sessionId.indexOf('~', FEDERATED_PREFIX.length)
  if (end < 0 || end === sessionId.length - 1) return undefined
  try {
    return { hostId: decodeURIComponent(sessionId.slice(FEDERATED_PREFIX.length, end)), nativeId: sessionId.slice(end + 1) }
  } catch {
    return undefined
  }
}

/** Build the remote Session rows shown beside the local Workspace groups. */
export function selectFederatedSessionRows(
  sessions: SessionsSnapshotLike,
  workspaces: WorkspacesSnapshotLike,
  hosts: ReadonlyArray<{ deviceId: string; name: string; virtual?: boolean }>,
): FederatedSessionRow[] {
  const hostNames = new Map(hosts.map(host => [host.deviceId, host.name]))
  const virtualHosts = new Set(hosts.filter(host => host.virtual === true).map(host => host.deviceId))
  const archived = new Set(workspaces.archivedSessionIds ?? [])
  const remoteWorkspaces = workspaces.items.filter(workspace => workspace.workspaceId.startsWith(FEDERATED_PREFIX))
  const workspacesBySession = new Map<string, WorkspaceLike>()
  for (const workspace of remoteWorkspaces) {
    for (const sessionId of workspace.sourceSessionIds ?? workspace.sessionIds) {
      if (!workspacesBySession.has(sessionId)) workspacesBySession.set(sessionId, workspace)
    }
  }
  const rows: FederatedSessionRow[] = []
  for (const sessionId of sessions.ids) {
    const parsed = parseFederatedSessionId(sessionId)
    if (parsed === undefined || archived.has(sessionId)) continue
    const summary = sessions.byId[sessionId]
    if (summary === undefined || summary.blank === true
      || (summary.origin === 'subagent' || summary.origin === 'side')) continue
    const hostName = hostNames.get(parsed.hostId)
    if (hostName === undefined) continue
    const cwdKey = summary.cwd === undefined ? undefined : workspacePathKey(summary.cwd)
    let workspace = workspacesBySession.get(sessionId)
    if (workspace === undefined && virtualHosts.has(parsed.hostId) && cwdKey !== undefined) {
      const hostPrefix = `${FEDERATED_PREFIX}${encodedFederatedHostId(parsed.hostId)}~`
      const hostWorkspaces = remoteWorkspaces.filter(item => item.workspaceId.startsWith(hostPrefix))
      workspace = hostWorkspaces.find(item => workspacePathKey(item.path) === cwdKey) ?? (() => {
        // Older Sessions can carry a cwd spelling that no longer equals the
        // Workspace path (for example a moved parent directory). Virtual
        // backend sources have one checked project, so a folder-name fallback
        // is safe there. Native DSH membership stays authoritative: remote
        // "Ungrouped" Sessions often use a project cwd but must remain
        // Ungrouped in the local view.
        const folder = cwdKey.split('/').pop()
        const candidates = hostWorkspaces.filter(item =>
          workspacePathKey(item.path).split('/').pop() === folder)
        return candidates.length === 1 ? candidates[0] : undefined
      })()
    }
    const prefix = `${hostName} · `
    const workspaceTitle = workspace === undefined
      ? ''
      : workspace.title.startsWith(prefix) ? workspace.title.slice(prefix.length) : workspace.title
    rows.push({
      sessionId,
      title: summary.title?.trim() || summary.displayTitle?.trim() || sessionId,
      updatedAt: summary.updatedAt,
      hostId: parsed.hostId,
      hostName,
      workspaceTitle,
      ...(workspace === undefined ? { ungrouped: true } : {}),
      running: summary.running === true,
      workspaceKey: workspace?.workspaceId ?? `ungrouped:${parsed.hostId}`,
      ...(summary.cwd === undefined ? {} : { cwd: summary.cwd }),
    })
  }
  return rows.sort((left, right) => right.updatedAt - left.updatedAt)
}

/** Group remote Sessions by their source project, keeping the biggest recency first. */
export function groupFederatedSessionRows(rows: ReadonlyArray<FederatedSessionRow>): FederatedSessionGroup[] {
  const groups = new Map<string, FederatedSessionGroup>()
  for (const row of [...rows].sort((left, right) => right.updatedAt - left.updatedAt)) {
    const key = row.workspaceKey
    const existing = groups.get(key)
    if (existing !== undefined) {
      existing.rows.push(row)
      continue
    }
    groups.set(key, {
      key, title: row.workspaceTitle, hostName: row.hostName, rows: [row],
      ...(row.ungrouped === true ? { ungrouped: true } : {}),
    })
  }
  return [...groups.values()]
}

function relativeTime(timestamp: number, now: number, locale: string): string {
  const seconds = Math.round((timestamp - now) / 1000)
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
  if (Math.abs(seconds) < 60) return formatter.format(seconds, 'second')
  const minutes = Math.round(seconds / 60)
  if (Math.abs(minutes) < 60) return formatter.format(minutes, 'minute')
  const hours = Math.round(minutes / 60)
  if (Math.abs(hours) < 24) return formatter.format(hours, 'hour')
  return formatter.format(Math.round(hours / 24), 'day')
}

function computerIcon(React: ClientReact, size: number): unknown {
  return React.createElement('svg', {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.1,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
  }, React.createElement('rect', { x: 1.5, y: 2.5, width: 13, height: 9, rx: 1.5 }),
  React.createElement('path', { d: 'M5 14h6M8 11.5v2.5' }))
}

function folderIcon(React: ClientReact): unknown {
  return React.createElement('svg', {
    width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.1,
    strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  }, React.createElement('path', { d: 'M1.8 4.2c0-.6.5-1 1-1h3l1.4 1.6h5c.6 0 1 .4 1 1v6c0 .6-.4 1-1 1H2.8c-.5 0-1-.4-1-1V4.2Z' }))
}

function moreIcon(React: ClientReact): unknown {
  return React.createElement('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': true },
    React.createElement('circle', { cx: 3.2, cy: 8, r: 1.2 }),
    React.createElement('circle', { cx: 8, cy: 8, r: 1.2 }),
    React.createElement('circle', { cx: 12.8, cy: 8, r: 1.2 }))
}

function archiveIcon(React: ClientReact): unknown {
  return React.createElement('svg', {
    width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.15,
    strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  },
  React.createElement('rect', { x: 2, y: 2.3, width: 12, height: 3.1, rx: 0.8 }),
  React.createElement('path', { d: 'M3.2 5.4v7.1c0 .6.4 1 1 1h7.6c.6 0 1-.4 1-1V5.4M6.2 8.4h3.6' }))
}

function pinIcon(React: ClientReact, pinned: boolean): unknown {
  return React.createElement('svg', {
    width: 15, height: 15, viewBox: '0 0 16 16', fill: pinned ? 'currentColor' : 'none', stroke: 'currentColor',
    strokeWidth: 1.15, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  }, React.createElement('path', { d: 'M9.2 1.8 14.2 6.8l-1.3 1.3-1.5-.5-2.1 2.1.5 1.9-1.2 1.2-2.7-2.7-3.1 3.1-.9-.9 3.1-3.1L2.3 6.5 3.5 5.3l1.9.5 2.1-2.1-.5-1.5 1.2-1.2Z' }))
}

function chevronIcon(React: ClientReact, expanded: boolean): unknown {
  return React.createElement('svg', {
    width: 10, height: 10, viewBox: '0 0 10 10', fill: 'currentColor', 'aria-hidden': true,
    style: { transform: expanded ? 'rotate(90deg)' : undefined, transition: 'transform .12s ease' },
  }, React.createElement('path', { d: 'M2.5 1.2 7.7 5 2.5 8.8Z' }))
}

const COLLAPSED_GROUPS_KEY = 'ds-harness-remote.federated.collapsed-groups'

function readCollapsedGroups(): Record<string, boolean> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(COLLAPSED_GROUPS_KEY) ?? '{}')
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'))
  } catch {
    return {}
  }
}

/**
 * Create the footer-resident bridge that portals the remote Session section
 * into the native sidebar's scroll area, just above the local lists.
 */
export function createFederatedSessionSection(React: ClientReact, portal: PortalRenderer | undefined) {
  return function FederatedSessionSectionBridge(props: FederatedSectionProps): unknown {
    const [anchor, setAnchor] = React.useState<HTMLElement | null>(null)
    const [hovered, setHovered] = React.useState<{ row: FederatedSessionRow; left: number; top: number } | undefined>(undefined)
    const [collapsed, setCollapsed] = React.useState<Record<string, boolean>>(() => readCollapsedGroups())
    const [pendingAction, setPendingAction] = React.useState<string | undefined>(undefined)
    const [actionFailed, setActionFailed] = React.useState(false)
    const status = React.useSyncExternalStore(
      listener => props.statusFeed.subscribe(() => listener()),
      () => props.statusFeed.getSnapshot(),
    )
    const sessions = React.useSyncExternalStore(
      listener => props.sessions.list.subscribe(listener),
      () => props.sessions.list.getSnapshot() as unknown as SessionsSnapshotLike,
    )
    const workspaces = React.useSyncExternalStore(
      listener => props.workspaces.list.subscribe(listener),
      () => props.workspaces.list.getSnapshot() as unknown as WorkspacesSnapshotLike,
    )
    const hosts = status?.federatedHosts ?? []
    const hasFederatedHosts = portal !== undefined && hosts.length > 0
    const sectionReady = hasFederatedHosts && anchor !== null

    React.useEffect(() => {
      if (typeof document === 'undefined' || !sectionReady) return
      const root = document.documentElement
      root.setAttribute('data-dsh-remote-federated-section', 'true')
      return () => root.removeAttribute('data-dsh-remote-federated-section')
    }, [sectionReady])

    React.useEffect(() => {
      if (typeof document === 'undefined' || !hasFederatedHosts) return
      let host: HTMLDivElement | undefined
      let observer: MutationObserver | undefined
      let resize: ResizeObserver | undefined
      let observedRegion: HTMLElement | undefined
      let attempts = 0
      let timer: number | undefined
      let frame: number | undefined

      const hideWhenRail = (layout: HTMLElement): void => {
        if (host === undefined) return
        // The slot outlet between the layout region and WorkspaceBrowser is
        // `display: contents`, so it measures as zero. Measure the layout
        // region instead, or the whole section would always be hidden.
        host.style.display = layout.clientWidth < 150 ? 'none' : ''
        observedRegion = layout
        if (resize === undefined && typeof ResizeObserver === 'function') {
          resize = new ResizeObserver(() => { if (host !== undefined) host.style.display = layout.clientWidth < 150 ? 'none' : '' })
          resize.observe(layout)
        }
      }

      const detach = (): void => {
        host?.remove()
        resize?.disconnect()
        resize = undefined
        observedRegion = undefined
        setAnchor(current => current === null ? current : null)
      }

      const sync = (): void => {
        if (timer !== undefined) { window.clearTimeout(timer); timer = undefined }
        const header = document.querySelector<HTMLElement>('[data-sidebar-workspace-header]')
        const list = document.querySelector<HTMLElement>('[data-sidebar-list-area]')
        const browser = header?.parentElement
        const region = browser?.parentElement
        const scroll = region?.parentElement
        if (header === null || list === null || browser === null || browser === undefined
          || region === null || region === undefined || scroll === null || scroll === undefined
          || !browser.contains(list) || region.parentElement !== scroll) {
          detach()
          if (attempts < 80) {
            attempts += 1
            timer = window.setTimeout(sync, 100)
          }
          return
        }
        attempts = 0
        if (host === undefined) {
          host = document.createElement('div')
          host.className = 'dshRemoteFederatedSessionsHost'
          host.setAttribute('data-dsh-remote-session-section', '')
        }
        if (!host.isConnected || host.parentElement !== region.parentElement || host.nextElementSibling !== region) {
          region.parentElement?.insertBefore(host, region)
        }
        // Measure once when attached to this scroll region. Later size changes
        // belong to the ResizeObserver, so unrelated DOM mutations stay cheap.
        if (observedRegion !== scroll) {
          resize?.disconnect()
          resize = undefined
          hideWhenRail(scroll)
        }
        setAnchor(current => current === host ? current : host ?? null)
      }

      const scheduleSync = (): void => {
        if (frame !== undefined) return
        if (typeof window.requestAnimationFrame !== 'function') {
          sync()
          return
        }
        frame = window.requestAnimationFrame(() => {
          frame = undefined
          sync()
        })
      }

      sync()
      observer = new MutationObserver(scheduleSync)
      observer.observe(document.body, { childList: true, subtree: true })
      return () => {
        if (timer !== undefined) window.clearTimeout(timer)
        if (frame !== undefined) window.cancelAnimationFrame(frame)
        observer?.disconnect()
        resize?.disconnect()
        host?.remove()
      }
    }, [hasFederatedHosts])

    if (portal === undefined || anchor === null) return null
    if (hosts.length === 0) return null
    const rows = selectFederatedSessionRows(sessions, workspaces, hosts)
    const groups = groupFederatedSessionRows(rows)
    const pinned = new Set(workspaces.pinnedSessionIds ?? [])
    const locale = typeof document !== 'undefined' ? document.documentElement.lang || 'en' : 'en'
    const t = props.t
    const open = (row: FederatedSessionRow): void => {
      setHovered(undefined)
      props.openSession(row.sessionId)
    }
    const toggleGroup = (key: string): void => {
      setHovered(undefined)
      setCollapsed(current => {
        const next = { ...current, [key]: current[key] !== true }
        try { window.localStorage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify(next)) } catch { /* Storage is optional. */ }
        return next
      })
    }
    const hoverProps = (row: FederatedSessionRow): Record<string, unknown> => ({
      onContextMenu: (event: { preventDefault(): void; clientX: number; clientY: number }) => {
        event.preventDefault()
        props.openSessionMenu?.({
          kind: 'session',
          value: { sessionId: row.sessionId, displayTitle: row.title },
        }, { x: event.clientX, y: event.clientY })
      },
      onMouseEnter: (event: { currentTarget: HTMLElement }) => {
        const rect = event.currentTarget.getBoundingClientRect()
        setHovered({
          row,
          left: Math.min(rect.right + 10, window.innerWidth - 326),
          top: Math.min(rect.top - 8, window.innerHeight - 170),
        })
      },
      onMouseLeave: () => setHovered(current => current?.row.sessionId === row.sessionId ? undefined : current),
      onFocus: (event: { currentTarget: HTMLElement }) => {
        const rect = event.currentTarget.getBoundingClientRect()
        setHovered({
          row,
          left: Math.min(rect.right + 10, window.innerWidth - 326),
          top: Math.min(rect.top - 8, window.innerHeight - 170),
        })
      },
      onBlur: () => setHovered(undefined),
    })
    const runAction = (key: string, action: (() => Promise<void> | void) | undefined): void => {
      if (action === undefined || pendingAction !== undefined) return
      setActionFailed(false)
      setPendingAction(key)
      void Promise.resolve().then(action).catch(reason => {
        console.warn('ds-harness-remote: remote Session action failed:', reason)
        setActionFailed(true)
      }).finally(() => {
        setPendingAction(current => current === key ? undefined : current)
      })
    }
    const renderRow = (row: FederatedSessionRow): unknown => React.createElement('div', {
      key: row.sessionId,
      role: 'listitem',
      tabIndex: 0,
      className: 'dshRemoteFederatedSessionRow',
      onClick: () => open(row),
      onKeyDown: (event: { key: string; target: unknown; currentTarget: unknown; preventDefault(): void }) => {
        if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return
        event.preventDefault()
        open(row)
      },
      ...hoverProps(row),
    },
    React.createElement('span', { className: 'dshRemoteFederatedSessionTitle' }, row.title),
    React.createElement('span', { className: 'dshRemoteFederatedSessionDevice' }, computerIcon(React, 16)),
    React.createElement('span', { className: 'dshRemoteFederatedRowActions' },
      React.createElement('button', {
        type: 'button',
        className: 'dshRemoteFederatedRowAction',
        title: t('federatedMoreActions'),
        'aria-label': t('federatedMoreActions'),
        disabled: props.openSessionMenu === undefined || pendingAction !== undefined,
        onClick: (event: { stopPropagation(): void; currentTarget: HTMLElement }) => {
          event.stopPropagation()
          const rect = event.currentTarget.getBoundingClientRect()
          props.openSessionMenu?.({
            kind: 'session',
            value: { sessionId: row.sessionId, displayTitle: row.title },
          }, { x: rect.left, y: rect.bottom + 4 })
        },
      }, moreIcon(React)),
      React.createElement('button', {
        type: 'button',
        className: 'dshRemoteFederatedRowAction',
        title: t('federatedArchiveSession'),
        'aria-label': t('federatedArchiveSession'),
        disabled: props.archiveSession === undefined || pendingAction !== undefined,
        onClick: (event: { stopPropagation(): void }) => {
          event.stopPropagation()
          runAction(`archive:${row.sessionId}`, props.archiveSession === undefined ? undefined : () => props.archiveSession!(row.sessionId))
        },
      }, archiveIcon(React)),
      React.createElement('button', {
        type: 'button',
        className: `dshRemoteFederatedRowAction${pinned.has(row.sessionId) ? ' isPinned' : ''}`,
        title: t(pinned.has(row.sessionId) ? 'federatedUnpinSession' : 'federatedPinSession'),
        'aria-label': t(pinned.has(row.sessionId) ? 'federatedUnpinSession' : 'federatedPinSession'),
        'aria-pressed': pinned.has(row.sessionId),
        disabled: props.setPinned === undefined || pendingAction !== undefined,
        onClick: (event: { stopPropagation(): void }) => {
          event.stopPropagation()
          const next = !pinned.has(row.sessionId)
          runAction(`pin:${row.sessionId}`, props.setPinned === undefined ? undefined : () => props.setPinned!(row.sessionId, next))
        },
      }, pinIcon(React, pinned.has(row.sessionId)))))
    const renderGroup = (group: FederatedSessionGroup): unknown => {
      const expanded = collapsed[group.key] !== true
      const groupTitle = group.ungrouped === true
        ? t('federatedUngrouped')
        : group.title || t('federatedUnknownWorkspace')
      return React.createElement('div', { key: group.key, className: 'dshRemoteFederatedProject' },
        React.createElement('button', {
          type: 'button',
          className: 'dshRemoteFederatedProjectHeader',
          'aria-expanded': expanded,
          title: group.hostName,
          onClick: () => toggleGroup(group.key),
        },
        React.createElement('span', { className: 'dshRemoteFederatedProjectChevron' }, chevronIcon(React, expanded)),
        React.createElement('span', { className: 'dshRemoteFederatedProjectFolder' }, folderIcon(React)),
        React.createElement('span', { className: 'dshRemoteFederatedProjectTitle' }, groupTitle),
        React.createElement('span', { className: 'dshRemoteFederatedProjectCount' }, String(group.rows.length))),
        expanded
          ? React.createElement('div', { className: 'dshRemoteFederatedProjectSessions', role: 'list' }, ...group.rows.map(renderRow))
          : null)
    }
    const section = React.createElement('section', {
      className: 'dshRemoteFederatedSessions',
      'aria-label': t('federatedSectionTitle'),
    },
    React.createElement('div', { className: 'dshRemoteFederatedSessionsHeader' },
      React.createElement('span', null, t('federatedSectionTitle')),
      React.createElement('span', { className: 'dshRemoteFederatedSessionsCount' }, t('federatedSectionCount', { count: String(rows.length) }))),
    actionFailed ? React.createElement('p', { className: 'dshRemoteFederatedSessionsError', role: 'alert' }, t('federatedActionFailed')) : null,
    rows.length === 0
      ? React.createElement('p', { className: 'dshRemoteFederatedSessionsEmpty' }, t('federatedSectionEmpty'))
      : React.createElement('div', { className: 'dshRemoteFederatedSessionList' }, ...groups.map(renderGroup))
    )

    const hoveredRow = hovered === undefined ? undefined : rows.find(row => row.sessionId === hovered.row.sessionId)
    const hoverCard = hovered === undefined || hoveredRow === undefined ? undefined : portal(React.createElement('div', {
      className: 'dshRemoteFederatedSessionHoverCard', role: 'tooltip',
      style: { position: 'fixed', left: `${hovered.left}px`, top: `${hovered.top}px` },
    },
    React.createElement('strong', { className: 'dshRemoteFederatedSessionHoverTitle' }, hoveredRow.title),
    hoveredRow.cwd === undefined
      ? null
      : React.createElement('div', { className: 'dshRemoteFederatedSessionHoverPath' }, hoveredRow.cwd),
    React.createElement('div', { className: 'dshRemoteFederatedSessionSource' },
      folderIcon(React), React.createElement('span', null, hoveredRow.ungrouped === true
        ? t('federatedUngrouped')
        : hoveredRow.workspaceTitle || t('federatedUnknownWorkspace'))),
    React.createElement('div', { className: 'dshRemoteFederatedSessionSource' },
      React.createElement('span', { className: 'dshRemoteFederatedSessionDevice' }, computerIcon(React, 15)),
      React.createElement('span', null, hoveredRow.hostName)),
    React.createElement('div', { className: 'dshRemoteFederatedSessionHoverMeta' },
      React.createElement('span', null, relativeTime(hoveredRow.updatedAt, Date.now(), locale)),
      React.createElement('span', { className: 'dshRemoteFederatedSessionHoverStatus' },
        React.createElement('span', {
          className: `dshRemoteFederatedSessionHoverDot${hoveredRow.running ? ' isRunning' : ''}`,
          'aria-hidden': true,
        }),
        t(hoveredRow.running ? 'federatedRunning' : 'federatedIdle')))), document.body)

    return React.createElement(React.Fragment, null, portal(section, anchor), hoverCard ?? null)
  }
}
