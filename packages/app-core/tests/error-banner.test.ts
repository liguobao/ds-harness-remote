import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

type EffectSlot = {
  fn: () => void | (() => void)
  deps: readonly unknown[] | undefined
  pending: boolean
  cleanup?: () => void
}

type MemoSlot = {
  value: unknown
  deps: readonly unknown[] | undefined
}

type ComponentInstance = {
  id: string
  render: () => unknown
  tree: unknown
  states: unknown[]
  refs: Array<{ current: unknown }>
  effects: Array<EffectSlot | undefined>
  memos: Array<MemoSlot | undefined>
  mounted: boolean
  dirty: boolean
}

const reactHarness = vi.hoisted(() => {
  const instances: ComponentInstance[] = []
  let activeInstance: ComponentInstance | null = null
  let stateIndex = 0
  let refIndex = 0
  let effectIndex = 0
  let memoIndex = 0
  let nextId = 0
  let batchDepth = 0

  function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
    return prev === undefined
      || next === undefined
      || prev.length !== next.length
      || next.some((dep, i) => !Object.is(dep, prev[i]))
  }

  function requireInstance(hookName: string): ComponentInstance {
    if (activeInstance === null) {
      throw new Error(`${hookName} called outside render`)
    }
    return activeInstance
  }

  function expandTree(node: unknown): unknown {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expandTree)
    const el = node as { type?: unknown; props?: Record<string, unknown> }
    if (typeof el.type === 'function') {
      const rendered = (el.type as (props: Record<string, unknown>) => unknown)(el.props ?? {})
      return expandTree(rendered)
    }
    if (typeof el.type === 'symbol') {
      return expandTree(el.props?.children)
    }
    if (el.props && 'children' in el.props) {
      return {
        ...el,
        props: {
          ...el.props,
          children: expandTree(el.props.children),
        },
      }
    }
    return el
  }

  function flush() {
    for (let pass = 0; pass < 50; pass += 1) {
      let didWork = false
      for (const inst of [...instances]) {
        if (!inst.mounted || !inst.dirty) continue
        didWork = true
        inst.dirty = false
        activeInstance = inst
        stateIndex = 0
        refIndex = 0
        effectIndex = 0
        memoIndex = 0
        try {
          inst.tree = expandTree(inst.render())
        } finally {
          activeInstance = null
        }
      }

      const pendingEffects: Array<{ inst: ComponentInstance; slot: EffectSlot; prevCleanup?: () => void }> = []
      for (const inst of [...instances]) {
        if (!inst.mounted) continue
        for (const slot of inst.effects) {
          if (slot && slot.pending) {
            didWork = true
            slot.pending = false
            pendingEffects.push({ inst, slot, prevCleanup: slot.cleanup })
          }
        }
      }

      for (const item of pendingEffects) {
        if (!item.inst.mounted) continue
        item.prevCleanup?.()
        item.slot.cleanup = undefined
      }
      for (const item of pendingEffects) {
        if (!item.inst.mounted) continue
        const cleanup = item.slot.fn()
        item.slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
      }

      if (!didWork && !instances.some(inst => inst.mounted && inst.dirty)) {
        return
      }
    }
    throw new Error('reactHarness.flush exceeded 50 passes')
  }

  function act<T>(fn: () => T): T {
    batchDepth += 1
    try {
      return fn()
    } finally {
      batchDepth -= 1
      if (batchDepth === 0) flush()
    }
  }

  function mount(render: () => unknown): ComponentInstance {
    nextId += 1
    const inst: ComponentInstance = {
      id: `banner-${nextId}`,
      render,
      tree: undefined,
      states: [],
      refs: [],
      effects: [],
      memos: [],
      mounted: true,
      dirty: true,
    }
    instances.push(inst)
    act(() => {})
    return inst
  }

  function unmountAll() {
    for (const inst of [...instances]) {
      inst.mounted = false
      inst.dirty = false
      for (const slot of inst.effects) {
        slot?.cleanup?.()
        if (slot) slot.cleanup = undefined
      }
    }
    instances.length = 0
    nextId = 0
    batchDepth = 0
    activeInstance = null
  }

  return {
    act,
    mount,
    unmountAll,
    triggerRender(inst: ComponentInstance) {
      if (!inst.mounted) return
      inst.dirty = true
      if (batchDepth === 0) flush()
    },
    useId(): string {
      return requireInstance('useId').id
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const inst = requireInstance('useState')
      const idx = stateIndex++
      if (!(idx in inst.states)) {
        inst.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      const setState = (next: T | ((prev: T) => T)) => {
        if (!inst.mounted) return
        const prev = inst.states[idx] as T
        const value = typeof next === 'function' ? (next as (p: T) => T)(prev) : next
        if (Object.is(value, prev)) return
        inst.states[idx] = value
        inst.dirty = true
        if (batchDepth === 0) flush()
      }
      return [inst.states[idx] as T, setState]
    },
    useRef<T>(initial: T): { current: T } {
      const inst = requireInstance('useRef')
      const idx = refIndex++
      if (!(idx in inst.refs)) {
        inst.refs[idx] = { current: initial }
      }
      return inst.refs[idx] as { current: T }
    },
    useEffect(fn: () => void | (() => void), deps?: readonly unknown[]) {
      const inst = requireInstance('useEffect')
      const idx = effectIndex++
      const prev = inst.effects[idx]
      const changed = prev === undefined || depsChanged(prev.deps, deps)
      if (prev === undefined) {
        inst.effects[idx] = { fn, deps, pending: true }
      } else {
        prev.fn = fn
        prev.deps = deps
        if (changed) prev.pending = true
      }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: readonly unknown[]) {
      const inst = requireInstance('useLayoutEffect')
      const idx = effectIndex++
      const prev = inst.effects[idx]
      const changed = prev === undefined || depsChanged(prev.deps, deps)
      if (prev === undefined) {
        inst.effects[idx] = { fn, deps, pending: true }
      } else {
        prev.fn = fn
        prev.deps = deps
        if (changed) prev.pending = true
      }
    },
    useMemo<T>(fn: () => T, deps?: readonly unknown[]): T {
      const inst = requireInstance('useMemo')
      const idx = memoIndex++
      const prev = inst.memos[idx]
      if (prev === undefined || depsChanged(prev.deps, deps)) {
        const value = fn()
        inst.memos[idx] = { value, deps }
        return value
      }
      return prev.value as T
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T): T {
      return fn
    },
    useSyncExternalStore<T>(_subscribe: (cb: () => void) => () => void, getSnapshot: () => T): T {
      return getSnapshot()
    },
  }
})

const mocks = vi.hoisted(() => {
  const storeState: Record<string, unknown> = {
    language: 'zh-CN',
    config: { baseUrl: 'https://example.invalid', account: 'alice' },
    serverProfiles: [],
    activeServerProfileId: undefined,
    devices: [],
    selectedDevice: undefined,
    connection: { phase: 'offline', stats: { mode: 'Disconnected', connected: false } },
    sessions: [],
    currentWorkSessionIds: [],
    archivedSessionIds: [],
    archivedSessionsLoading: false,
    pinnedSessionIds: [],
    loadArchivedSessions: vi.fn(async () => undefined),
    workspaces: [],
    favoriteWorkspaces: [],
    sessionLifecycles: {},
    codexAvailable: false,
    cursorAvailable: false,
    antigravityAvailable: false,
    piAvailable: false,
    opencodeAvailable: false,
    claudeAvailable: false,
    hermesAvailable: false,
    kimiAvailable: false,
    copilotAvailable: false,
    customAcpBackends: [],
    workspaceCatalog: undefined,
    selectedSession: undefined,
    refreshing: false,
    busyAction: undefined,
    error: undefined,
    membershipLinkHiddenUntil: 0,
    memberShortcutScopes: [],
    account: 'alice',
    clearError: vi.fn(),
    refreshDevices: vi.fn(async () => undefined),
    reconnect: vi.fn(async () => true),
    createSession: vi.fn(async () => true),
    pinSession: vi.fn(async () => true),
    unpinSession: vi.fn(async () => true),
    renameSession: vi.fn(async () => true),
    forkSession: vi.fn(async () => undefined),
    archiveSession: vi.fn(async () => true),
    unarchiveSession: vi.fn(async () => true),
    toggleFavoriteWorkspace: vi.fn(async () => true),
    removeFavoriteWorkspace: vi.fn(async () => true),
    workspaceCreate: vi.fn(async () => undefined),
    workspaceRename: vi.fn(async () => true),
    workspaceMove: vi.fn(async () => true),
    workspaceDelete: vi.fn(async () => true),
  }

  const storage = Object.fromEntries([
    'adoptLegacyCredentialsToProfile', 'loadTrustedHosts', 'forgetHost', 'clearCodexPermissionPresets', 'clearDeviceCredentials', 'clearLegacyCredentials',
    'clearProfileCredentials', 'clearProfileStorage', 'clearServerConfig', 'loadServerProfileIndex', 'saveServerProfileIndex', 'setActiveProfileId',
    'loadOrCreateProfileIdentity', 'createProfileIdentity', 'saveProfileIdentity', 'generateDeviceIdentity', 'loadProfileCredentials',
    'loadProfileFavoriteWorkspaces', 'loadProfileRecentWorkspaces', 'loadProfileLastConnectedDeviceId', 'loadProfileTrustedHosts',
    'saveServerConfig', 'saveMemberShortcutScopes', 'clearLocalData', 'loadOrCreateIdentity', 'createDeviceIdentity',
    'saveLanguagePreference', 'saveCompactHistory', 'saveThemePreference', 'saveHighContrast', 'saveChatAppearance', 'loadChatAppearance',
    'loadHighContrast',
    'saveActivityDockMode', 'loadActivityDockMode', 'saveQuickPromptActionMode', 'loadQuickPromptActionMode',
    'saveBusySendMode', 'loadBusySendMode', 'saveStatusBarVisible', 'saveDefaultPermissionPreset',
    'saveFavoriteWorkspaces', 'saveRecentWorkspaces', 'loadCodexPermissionPresets', 'clearLastConnectedDeviceId',
    'loadHostSessionsDrawerGroups', 'loadHostSessionsDrawerPreferences', 'saveHostSessionsDrawerGroup',
    'saveHostSessionsDrawerPreferences', 'saveWorkspaceBackend',
  ].map(name => [name, vi.fn()]))

  return {
    storeState,
    storage,
    authenticate: vi.fn(),
    reconcile: vi.fn(),
    createContext: vi.fn(),
    signInWith: vi.fn(),
    completeRedirect: vi.fn(),
  }
})

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    memo: <T,>(component: T) => component,
    useCallback: reactHarness.useCallback,
    useContext: <T,>(context: { _currentValue?: T }) => context?._currentValue as T,
    useEffect: reactHarness.useEffect,
    useId: reactHarness.useId,
    useLayoutEffect: reactHarness.useLayoutEffect,
    useMemo: reactHarness.useMemo,
    useRef: reactHarness.useRef,
    useState: reactHarness.useState,
    useSyncExternalStore: reactHarness.useSyncExternalStore,
  }
})

vi.mock('react-native', () => {
  class MockAnimatedValue {
    value: number
    constructor(initial: number) {
      this.value = initial
    }
    setValue(next: number) {
      this.value = next
    }
    stopAnimation(cb?: (value: number) => void) {
      cb?.(this.value)
    }
    interpolate() {
      return 0
    }
  }
  const anim = () => ({
    start(cb?: (res: { finished: boolean }) => void) {
      cb?.({ finished: true })
    },
    stop() {},
  })
  return {
    ActivityIndicator: 'ActivityIndicator',
    Animated: {
      Value: MockAnimatedValue,
      View: 'Animated.View',
      timing: anim,
      spring: anim,
      parallel: anim,
    },
    Easing: {
      bezier: () => (t: number) => t,
      cubic: (t: number) => t,
      out: (fn: (t: number) => number) => fn,
    },
    Keyboard: { dismiss: vi.fn(), isVisible: () => false },
    KeyboardAvoidingView: 'KeyboardAvoidingView',
    Modal: 'Modal',
    PanResponder: { create: () => ({ panHandlers: {} }) },
    Platform: { OS: 'ios' },
    Pressable: 'Pressable',
    RefreshControl: 'RefreshControl',
    ScrollView: 'ScrollView',
    SectionList: 'SectionList',
    StyleSheet: {
      create: <T,>(styles: T) => styles,
      flatten: (style: unknown): Record<string, unknown> => {
        if (!Array.isArray(style)) return (style && typeof style === 'object' ? style : {}) as Record<string, unknown>
        return Object.assign({}, ...style.flat(Infinity).filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object'))
      },
      hairlineWidth: 0.5,
      absoluteFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
    },
    Text: 'Text',
    TextInput: 'TextInput',
    View: 'View',
    useWindowDimensions: () => ({ width: 390, height: 844 }),
  }
})

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 44, right: 0, bottom: 34, left: 0 }),
}))

vi.mock('lucide-react-native', () => ({
  AlertCircle: 'AlertCircle',
  ArrowLeft: 'ArrowLeft',
  Bot: 'Bot',
  Check: 'Check',
  ChevronDown: 'ChevronDown',
  ChevronLeft: 'ChevronLeft',
  ChevronRight: 'ChevronRight',
  ChevronsUpDown: 'ChevronsUpDown',
  CircleCheck: 'CircleCheck',
  Folder: 'Folder',
  FolderOpen: 'FolderOpen',
  FolderPlus: 'FolderPlus',
  Laptop: 'Laptop',
  LayoutGrid: 'LayoutGrid',
  Monitor: 'Monitor',
  MoreVertical: 'MoreVertical',
  Plus: 'Plus',
  RefreshCw: 'RefreshCw',
  Search: 'Search',
  Server: 'Server',
  Settings: 'Settings',
  Sliders: 'Sliders',
  SlidersHorizontal: 'SlidersHorizontal',
  Star: 'Star',
  WifiOff: 'WifiOff',
  X: 'X',
}))

vi.mock('expo-blur', () => ({
  BlurTargetView: 'BlurTargetView',
  BlurView: 'BlurView',
}))

vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium' },
  NotificationFeedbackType: { Success: 'success' },
}))

vi.mock('expo-clipboard', () => ({
  setStringAsync: vi.fn(async () => undefined),
}))

vi.mock('react-native-svg', () => ({
  default: 'Svg',
  Defs: 'Defs',
  G: 'G',
  LinearGradient: 'LinearGradient',
  Mask: 'Mask',
  Path: 'Path',
  Rect: 'Rect',
  Stop: 'Stop',
  Text: 'Text',
}))

vi.mock('../src/ui/alert', () => ({
  Alert: { alert: vi.fn() },
}))

vi.mock('../src/ui/use-reduce-motion', () => ({
  useReduceMotion: () => false,
}))

const mockColors: Record<string, string> = {
  background: '#F8F8F8',
  surface: '#FFFFFF',
  card: '#FFFFFF',
  cardOpaque: '#FFFFFF',
  surfaceStrong: '#ECEFF4',
  elevated: '#FFFFFF',
  ink: '#0F0F0F',
  muted: '#59606D',
  subtle: '#7C8492',
  primary: '#4D6BFE',
  primaryPressed: '#3A56E6',
  primarySoft: '#EBEFFF',
  accent: '#4D6BFE',
  accentSoft: '#EBEFFF',
  inverse: '#0F0F0F',
  onInverse: '#FFFFFF',
  success: '#1E8449',
  successSoft: '#E2F3E9',
  warning: '#95600A',
  warningSoft: '#FBEFD5',
  danger: '#C2362F',
  dangerSoft: '#FBE7E5',
  border: '#EDEDED',
  separator: '#EDEDED',
  disabled: '#B3B9C4',
  white: '#FFFFFF',
  scrim: 'rgba(15, 15, 15, 0.40)',
  modalBackdrop: 'rgba(15, 15, 15, 0.42)',
  menuDismiss: 'rgba(15, 15, 15, 0.14)',
  shadow: '#1A2638',
  onPrimary: '#FFFFFF',
}

const themeRef = vi.hoisted(() => ({ current: undefined as Record<string, string> | undefined, scheme: 'light' as 'light' | 'dark' }))

vi.mock('../src/ui/theme-context', () => ({
  useTheme: () => ({ colors: themeRef.current ?? mockColors, scheme: themeRef.scheme }),
}))

vi.mock('../src/ui/use-themed-styles', () => ({
  useThemedStyles: <T,>(factory: (colors: typeof mockColors) => T) => factory(themeRef.current ?? mockColors),
}))

vi.mock('../src/ui/sheet', () => ({
  SheetModal: ({ visible, children }: { visible: boolean; children: unknown }) => (visible ? children : null),
}))

vi.mock('../src/state/store', () => ({
  useAppStore: Object.assign(
    <T,>(selector: (state: typeof mocks.storeState) => T) => selector(mocks.storeState),
    {
      getState: () => mocks.storeState,
      subscribe: () => () => undefined,
    },
  ),
}))

vi.mock('../src/state/attention-store', () => ({
  useAttentionStore: Object.assign(
    <T,>(selector: (state: { items: unknown[] }) => T) => selector({ items: [] }),
    {
      getState: () => ({ items: [], reset: vi.fn(), evictHost: vi.fn() }),
      subscribe: () => () => undefined,
    },
  ),
}))

vi.mock('../src/state/bot-store', () => ({
  isKnownBotSessionId: () => false,
  useBotTeamStore: Object.assign(
    <T,>(selector: (state: Record<string, unknown>) => T) => selector({ state: undefined }),
    { getState: () => ({ setSelectedId: vi.fn() }) },
  ),
}))

vi.mock('../src/state/session-catalog-commands', () => ({
  dispatchSessionCatalogCommand: vi.fn(async () => undefined),
}))

vi.mock('../src/services/browse-memory', () => ({
  browseScope: () => 'scope-1',
  hostListScope: () => 'host-scope-1',
  isHostHidden: () => false,
  saveHostMode: vi.fn(),
  clearBrowseMemory: vi.fn(async () => undefined),
  clearBrowseMemoryForServer: vi.fn(async () => undefined),
  pruneHiddenOfflineHosts: vi.fn(),
  useBrowseMemory: Object.assign(
    <T,>(selector: (state: Record<string, unknown>) => T) => selector({
      hiddenHosts: {},
      handoffOrigins: {},
      hostModes: {},
    }),
    {
      getState: () => ({ hiddenHosts: {}, handoffOrigins: {}, hostModes: {} }),
      subscribe: () => () => undefined,
    },
  ),
}))

vi.mock('../src/services/storage', () => mocks.storage)
vi.mock('../src/services/server-session', () => ({ serverSession: { authenticate: mocks.authenticate, clearCredentials: (clear: () => Promise<void>) => clear(), invalidateSession: vi.fn(async () => undefined) } }))
vi.mock('../src/services/device-directory', () => ({ reconcileTrustedDevices: mocks.reconcile }))
vi.mock('../src/services/login', () => ({
  loginFlow: { createContext: mocks.createContext, signInWith: mocks.signInWith, completeRedirect: mocks.completeRedirect },
  passwordLoginChannel: { busyAction: 'login' },
  redirectLoginChannelFor: () => ({ completeBusyAction: 'server' }),
}))
vi.mock('../src/services/rpc-id', () => ({ createNativeRpcId: () => 'test-rpc' }))
vi.mock('../src/services/codex', () => ({ createCodexWorkspace: vi.fn(), loadCodexCatalog: vi.fn() }))
vi.mock('../src/services/acp-backends', () => ({
  loadAcpBackendCatalog: vi.fn(),
  mergeAcpBackendCatalog: vi.fn(),
  readAcpBackendHistory: vi.fn(),
}))

vi.mock('../src/screens/device-screens', () => ({
  ConnectionScreen: 'ConnectionScreen',
}))
vi.mock('../src/screens/attention-inbox-sheet', () => ({
  AttentionInboxPill: 'AttentionInboxPill',
  attentionStatusVisual: () => undefined,
}))
vi.mock('../src/screens/bot/popover-menu', () => ({
  isDrawerHostHidden: () => false,
}))
vi.mock('../src/screens/bot-sidebar-section', () => ({
  BotModalsGate: 'BotModalsGate',
  BotSidebarSection: 'BotSidebarSection',
  useBotTeamLoad: vi.fn(),
}))
vi.mock('../src/screens/setup-screens', () => ({
  HomeActionsMenu: 'HomeActionsMenu',
  openMembershipPlan: vi.fn(async () => undefined),
}))
vi.mock('../src/screens/session-context-menu-modal', () => ({
  SessionContextMenuModal: 'SessionContextMenuModal',
}))
vi.mock('../src/screens/workspace-modals', () => ({
  CreateWorkspaceModal: 'CreateWorkspaceModal',
  RenameWorkspaceModal: 'RenameWorkspaceModal',
  WorkspaceActionsModal: 'WorkspaceActionsModal',
}))
vi.mock('../src/screens/chat/handoff-badge', () => ({
  HandoffOriginBadge: 'HandoffOriginBadge',
}))

import { Button, ErrorBanner } from '../src/ui/components'
import { HostSessionsDrawer } from '../src/screens/host-sessions-drawer'
import { HostSwitcherSheet } from '../src/screens/host-switcher-sheet'
import { createAccountActions } from '../src/state/account-actions'
import { initialData, type AppState, type StoreAccess } from '../src/state/store-state'
import { strings as zhCN } from '../src/locales/i18n'
import { buildThemeFromPalette, spacing } from '../src/ui/theme'

type ElementNode = { type: unknown; props?: Record<string, unknown> }

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!Array.isArray(style)) return (style && typeof style === 'object' ? style : {}) as Record<string, unknown>
  return Object.assign({}, ...style.flat(Infinity).filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object'))
}

function findElements(node: unknown, predicate: (el: ElementNode) => boolean, out: ElementNode[] = []): ElementNode[] {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findElements(item, predicate, out)
    return out
  }
  const el = node as ElementNode
  if (predicate(el)) out.push(el)
  findElements(el.props?.children, predicate, out)
  return out
}

function textContent(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textContent).join('')
  if (node && typeof node === 'object') return textContent((node as ElementNode).props?.children)
  return ''
}

function resetStoreMocks() {
  mocks.storeState.devices = []
  mocks.storeState.selectedDevice = undefined
  mocks.storeState.connection = { phase: 'offline', stats: { mode: 'Disconnected', connected: false } }
  mocks.storeState.error = undefined
  mocks.storeState.clearError = vi.fn()
  mocks.storeState.refreshDevices = vi.fn(async () => undefined)
  mocks.storeState.reconnect = vi.fn(async () => true)
  mocks.storage.loadHostSessionsDrawerGroups!.mockResolvedValue({})
  mocks.storage.loadHostSessionsDrawerPreferences!.mockResolvedValue({
    groupBy: 'workspace',
    orderBy: 'updated',
    filterMode: 'hideArchived',
    manualOrders: {},
  })
}

afterEach(() => {
  reactHarness.unmountAll()
  vi.clearAllMocks()
  resetStoreMocks()
  themeRef.current = undefined
  themeRef.scheme = 'light'
})

describe('ErrorBanner layout, ownership, and offline recovery', () => {
  it('dispatches retry and dismiss to their respective handlers', () => {
    const onRetry = vi.fn()
    const onDismiss = vi.fn()
    const inst = reactHarness.mount(() => ErrorBanner({ message: 'offline', onRetry, onDismiss }))
    const buttons = findElements(inst.tree, el => el.props?.accessibilityRole === 'button')
    function press(label: string) {
      const button = buttons.find(el => el.props?.accessibilityLabel === label)
      expect(button).toBeDefined()
      ;(button!.props!.onPress as () => void)()
    }
    press(zhCN.common.retry)
    expect(onRetry).toHaveBeenCalledOnce()
    expect(onDismiss).not.toHaveBeenCalled()
    press(zhCN.common.close)
    expect(onDismiss).toHaveBeenCalledOnce()
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it('controls HostSessionsDrawer ErrorBanner visibility and routes retry between reconnect and refreshDevices', async () => {
    const baseProps = {
      onClose: vi.fn(),
      onSelect: vi.fn(async () => undefined),
    }

    await runScenarios([
      {
        name: 'hides ErrorBanner when errorBannerVisible is false (overlay active)',
        run: () => {
          resetStoreMocks()
          mocks.storeState.error = '主机离线'
          mocks.storeState.selectedDevice = { deviceId: 'host-1', name: 'Mac', platform: 'darwin' }
          mocks.storeState.connection = { phase: 'offline', stats: { mode: 'Disconnected', connected: false }, error: '主机离线' }
          const inst = reactHarness.mount(() => HostSessionsDrawer({
            ...baseProps,
            open: true,
            errorBannerVisible: false,
          }))
          expect(findElements(inst.tree, el => el.props?.accessibilityRole === 'alert')).toHaveLength(0)
        },
      },
      {
        name: 'calls reconnect when offline error matches connection.error for selectedDevice',
        run: () => {
          resetStoreMocks()
          mocks.storeState.error = '主机离线'
          mocks.storeState.selectedDevice = { deviceId: 'host-1', name: 'Mac', platform: 'darwin' }
          mocks.storeState.connection = { phase: 'offline', stats: { mode: 'Disconnected', connected: false }, error: '主机离线' }
          const inst = reactHarness.mount(() => HostSessionsDrawer({
            ...baseProps,
            open: true,
            errorBannerVisible: true,
          }))
          const alerts = findElements(inst.tree, el => el.props?.accessibilityRole === 'alert')
          expect(alerts).toHaveLength(1)
          expect(textContent(alerts[0])).toContain('主机离线')
          const retryBtn = findElements(alerts[0], el => el.type === 'Pressable' && el.props?.accessibilityLabel === zhCN.common.retry)[0]
          expect(retryBtn).toBeDefined()
          ;(retryBtn!.props!.onPress as () => void)()
          expect(mocks.storeState.reconnect).toHaveBeenCalledOnce()
          expect(mocks.storeState.refreshDevices).not.toHaveBeenCalled()
        },
      },
      {
        name: 'calls refreshDevices when offline error does not match connection.error',
        run: () => {
          resetStoreMocks()
          mocks.storeState.error = '目录拉取失败'
          mocks.storeState.selectedDevice = { deviceId: 'host-1', name: 'Mac', platform: 'darwin' }
          mocks.storeState.connection = { phase: 'offline', stats: { mode: 'Disconnected', connected: false }, error: '主机离线' }
          const inst = reactHarness.mount(() => HostSessionsDrawer({
            ...baseProps,
            open: true,
            errorBannerVisible: true,
          }))
          const alerts = findElements(inst.tree, el => el.props?.accessibilityRole === 'alert')
          expect(alerts).toHaveLength(1)
          const retryBtn = findElements(alerts[0], el => el.type === 'Pressable' && el.props?.accessibilityLabel === zhCN.common.retry)[0]
          expect(retryBtn).toBeDefined()
          ;(retryBtn!.props!.onPress as () => void)()
          expect(mocks.storeState.refreshDevices).toHaveBeenCalledOnce()
          expect(mocks.storeState.reconnect).not.toHaveBeenCalled()
        },
      },
      {
        name: 'shows connected store errors (e.g. conversationMissing) with dismiss only and no retry',
        run: () => {
          resetStoreMocks()
          mocks.storeState.error = '该对话在主机上已不存在'
          mocks.storeState.selectedDevice = { deviceId: 'host-1', name: 'Mac', platform: 'darwin' }
          mocks.storeState.connection = { phase: 'connected', stats: { mode: 'Relay', connected: true } }
          const inst = reactHarness.mount(() => HostSessionsDrawer({
            ...baseProps,
            inline: true,
            errorBannerVisible: true,
          }))
          const alerts = findElements(inst.tree, el => el.props?.accessibilityRole === 'alert')
          expect(alerts).toHaveLength(1)
          expect(textContent(alerts[0])).toContain('该对话在主机上已不存在')
          const buttons = findElements(alerts[0], el => el.type === 'Pressable' && el.props?.accessibilityRole === 'button')
          expect(buttons.map(btn => btn.props?.accessibilityLabel)).toEqual([zhCN.common.close])
        },
      },
    ])
  })

  it('shows HostSwitcherSheet ErrorBanner only when not actively connecting to a device', async () => {
    const sheetProps = {
      visible: true,
      onClose: vi.fn(),
      onSelectDevice: vi.fn(),
      onManageHosts: vi.fn(),
      onConnected: vi.fn(),
    }

    await runScenarios([
      {
        name: 'visible when not connecting',
        run: () => {
          resetStoreMocks()
          mocks.storeState.error = '主机离线'
          const inst = reactHarness.mount(() => HostSwitcherSheet(sheetProps))
          const alerts = findElements(inst.tree, el => el.props?.accessibilityRole === 'alert')
          expect(alerts).toHaveLength(1)
          expect(flattenStyle(alerts[0]!.props?.style).marginHorizontal).toBe(spacing.lg)
        },
      },
      {
        name: 'hidden while initialConnectingDevice is active',
        run: () => {
          resetStoreMocks()
          mocks.storeState.error = '主机离线'
          const inst = reactHarness.mount(() => HostSwitcherSheet({
            ...sheetProps,
            initialConnectingDevice: {
              deviceId: 'host-1',
              name: 'Mac',
              platform: 'darwin',
              identityKey: 'k',
              membershipId: 'm',
              online: true,
              trusted: true,
            },
          }))
          expect(findElements(inst.tree, el => el.props?.accessibilityRole === 'alert')).toHaveLength(0)
        },
      },
    ])
  })

  it('clears stale HOST_OFFLINE / DEVICE_OFFLINE error in refreshDevices when selectedDevice comes back online', async () => {
    const makeStore = (overrides: Partial<AppState>) => {
      let state = {
        ...initialData(),
        config: { baseUrl: 'https://example.invalid', account: 'alice' },
        identity: { deviceId: 'phone-1', name: 'Phone', platform: 'ios', publicKey: 'pub', privateKey: 'priv' },
        disconnect: vi.fn(async () => undefined),
        ...overrides,
      } as AppState
      const access: StoreAccess = {
        get: () => state,
        set: partial => { state = { ...state, ...(typeof partial === 'function' ? partial(state) : partial) } },
      }
      state = { ...state, ...createAccountActions(access) }
      return access
    }

    await runScenarios([
      {
        name: 'clears HOST_OFFLINE error when selectedDevice returns online',
        run: async () => {
          mocks.storage.loadTrustedHosts!.mockResolvedValue([])
          mocks.authenticate.mockResolvedValue({ api: {} })
          mocks.reconcile.mockResolvedValue({
            devices: [{ deviceId: 'host-1', name: 'Mac', platform: 'darwin', identityKey: 'k', membershipId: 'm', online: true, trusted: true }],
            missingTrustedDeviceIds: [],
          })
          const store = makeStore({
            selectedDevice: { deviceId: 'host-1', name: 'Mac', platform: 'darwin', identityKey: 'k', membershipId: 'm', online: false, trusted: true },
            connection: { phase: 'offline', stats: { mode: 'Disconnected', connected: false }, error: '主机离线', errorCode: 'HOST_OFFLINE' },
            error: '主机离线',
          })
          await store.get().refreshDevices()
          expect(store.get().error).toBeUndefined()
        },
      },
      {
        name: 'clears DEVICE_OFFLINE error when selectedDevice returns online',
        run: async () => {
          mocks.storage.loadTrustedHosts!.mockResolvedValue([])
          mocks.authenticate.mockResolvedValue({ api: {} })
          mocks.reconcile.mockResolvedValue({
            devices: [{ deviceId: 'host-1', name: 'Mac', platform: 'darwin', identityKey: 'k', membershipId: 'm', online: true, trusted: true }],
            missingTrustedDeviceIds: [],
          })
          const store = makeStore({
            selectedDevice: { deviceId: 'host-1', name: 'Mac', platform: 'darwin', identityKey: 'k', membershipId: 'm', online: false, trusted: true },
            connection: { phase: 'offline', stats: { mode: 'Disconnected', connected: false }, error: '设备离线', errorCode: 'DEVICE_OFFLINE' },
            error: '设备离线',
          })
          await store.get().refreshDevices()
          expect(store.get().error).toBeUndefined()
        },
      },
      {
        name: 'keeps HOST_OFFLINE error while selectedDevice remains offline',
        run: async () => {
          mocks.storage.loadTrustedHosts!.mockResolvedValue([])
          mocks.authenticate.mockResolvedValue({ api: {} })
          mocks.reconcile.mockResolvedValue({
            devices: [{ deviceId: 'host-1', name: 'Mac', platform: 'darwin', identityKey: 'k', membershipId: 'm', online: false, trusted: true }],
            missingTrustedDeviceIds: [],
          })
          const store = makeStore({
            selectedDevice: { deviceId: 'host-1', name: 'Mac', platform: 'darwin', identityKey: 'k', membershipId: 'm', online: false, trusted: true },
            connection: { phase: 'offline', stats: { mode: 'Disconnected', connected: false }, error: '主机离线', errorCode: 'HOST_OFFLINE' },
            error: '主机离线',
          })
          await store.get().refreshDevices()
          expect(store.get().error).toBe('主机离线')
        },
      },
      {
        name: 'preserves unrelated non-connection errors even when selectedDevice comes online',
        run: async () => {
          mocks.storage.loadTrustedHosts!.mockResolvedValue([])
          mocks.authenticate.mockResolvedValue({ api: {} })
          mocks.reconcile.mockResolvedValue({
            devices: [{ deviceId: 'host-1', name: 'Mac', platform: 'darwin', identityKey: 'k', membershipId: 'm', online: true, trusted: true }],
            missingTrustedDeviceIds: [],
          })
          const store = makeStore({
            selectedDevice: { deviceId: 'host-1', name: 'Mac', platform: 'darwin', identityKey: 'k', membershipId: 'm', online: false, trusted: true },
            connection: { phase: 'offline', stats: { mode: 'Disconnected', connected: false }, error: '主机离线', errorCode: 'HOST_OFFLINE' },
            error: '重命名失败',
          })
          await store.get().refreshDevices()
          expect(store.get().error).toBe('重命名失败')
        },
      },
    ])
  })

  it('visually distinguishes danger and primary buttons even under the Crimson theme in light and dark modes', async () => {
    await runScenarios((['light', 'dark'] as const).map(scheme => ({
      name: `crimson:${scheme}`,
      run: () => {
        const crimson = buildThemeFromPalette('crimson', scheme)
        themeRef.current = crimson as unknown as Record<string, string>
        themeRef.scheme = scheme

        const dangerInst = reactHarness.mount(() => Button({ label: 'Delete', variant: 'danger', onPress: vi.fn() }))
        const primaryInst = reactHarness.mount(() => Button({ label: 'Save', variant: 'primary', onPress: vi.fn() }))

        const resolveBtnStyle = (pressable: ElementNode) => {
          const styleFn = pressable.props?.style as (state: { pressed: boolean }) => unknown
          return flattenStyle(styleFn({ pressed: false }))
        }
        const dangerBtn = findElements(dangerInst.tree, el => el.type === 'Pressable')[0]!
        const primaryBtn = findElements(primaryInst.tree, el => el.type === 'Pressable')[0]!
        const dangerStyle = resolveBtnStyle(dangerBtn)
        const primaryStyle = resolveBtnStyle(primaryBtn)

        const dangerText = findElements(dangerInst.tree, el => el.type === 'Text')[0]!
        const primaryText = findElements(primaryInst.tree, el => el.type === 'Text')[0]!
        const dangerFg = flattenStyle(dangerText.props?.style).color
        const primaryFg = flattenStyle(primaryText.props?.style).color

        expect(dangerStyle.backgroundColor).toBe(crimson.dangerSoft)
        expect(dangerStyle.borderWidth).toBe(1)
        expect(dangerStyle.borderColor).toBe(crimson.dangerBorder)
        expect(dangerFg).toBe(crimson.danger)

        expect(primaryStyle.backgroundColor).toBe(crimson.primary)
        expect(primaryFg).toBe(crimson.onPrimary)

        expect(dangerStyle.backgroundColor).not.toBe(primaryStyle.backgroundColor)
        expect(dangerFg).not.toBe(primaryFg)
      },
    })))
  })
})
