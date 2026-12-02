import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceWorktreeListItem } from '@dsh-remote/protocol'
import type { RemoteSession, WorkspaceView } from '../src/types'

const { files, keys, proxy, transport, storage, authenticate, acp, codex, rpcMock } = vi.hoisted(() => ({
  files: new Map<string, string>(),
  keys: new Map<string, string>(),
  proxy: {
    sessionHistory: vi.fn(),
    sessionReadOnlyHistory: vi.fn(),
    messageFeedbackList: vi.fn(),
    sessionModels: vi.fn(),
    sessionList: vi.fn(),
    sessionCreate: vi.fn(),
    hostDescribe: vi.fn(),
    workspaceList: vi.fn(),
    workspaceCreate: vi.fn(),
    workspaceArchiveSession: vi.fn(),
    sessionSelectPermission: vi.fn(),
    sessionPrompt: vi.fn(),
    sessionUpdateQueue: vi.fn(),
  },
  transport: {
    connect: vi.fn(),
    close: vi.fn(),
    checkHealth: vi.fn(),
    refreshBackends: vi.fn(),
    hasWorkspaceWorktree: vi.fn(),
    hasCodex: vi.fn(),
    hasCursor: vi.fn(),
    hasAntigravity: vi.fn(),
    hasPi: vi.fn(),
    hasOpencode: vi.fn(),
    hasClaude: vi.fn(),
    hasHermes: vi.fn(),
    hasKimi: vi.fn(),
    hasAcpBackend: vi.fn(),
    customAcpBackends: vi.fn(),
    requireClaude: vi.fn(),
    requireHermes: vi.fn(),
    requireKimi: vi.fn(),
  },
  acp: {
    call: vi.fn(),
    transferCall: vi.fn(),
    openStream: vi.fn(),
    prompt: vi.fn(),
    sessionModels: vi.fn(),
    sessionModes: vi.fn(),
    selectModel: vi.fn(),
    selectPermission: vi.fn(),
    archiveSession: vi.fn(),
    createSession: vi.fn(),
  },
  storage: {
    saveRecentWorkspaces: vi.fn(),
    saveFavoriteWorkspaces: vi.fn(),
    loadHostGateway: vi.fn(async () => null),
    saveHostGateway: vi.fn(async () => undefined),
    saveLastConnectedDeviceId: vi.fn(),
    loadCodexPermissionPresets: vi.fn(),
    saveCodexPermissionPreset: vi.fn(),
  },
  codex: { request: vi.fn(), subscribe: vi.fn() },
  authenticate: vi.fn(),
  rpcMock: vi.fn(),
}))

vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///app/',
  getInfoAsync: async (p: string) => ({ exists: files.has(p) }),
  readAsStringAsync: async (p: string) => files.get(p),
  writeAsStringAsync: async (p: string, value: string) => { files.set(p, value) },
  moveAsync: async ({ from, to }: { from: string; to: string }) => {
    files.set(to, files.get(from)!)
    files.delete(from)
  },
}))
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  getItemAsync: async (key: string) => keys.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => { keys.set(key, value) },
}))
vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
}))
vi.mock('expo-haptics', () => ({
  impactAsync: async () => undefined,
  notificationAsync: async () => undefined,
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium' },
  NotificationFeedbackType: { Success: 'success' },
}))
vi.mock('../src/services/network-route', () => ({ resolveAutomaticPreferredTransports: async () => ['relay'] }))
vi.mock('../src/services/connection', () => ({
  AndroidRemoteConnection: class {
    async configureHistory() {}
    rpc(method: string, params: unknown, signal?: AbortSignal) { return rpcMock(method, params, signal) }
    requireProxy() { return proxy }
    connect = transport.connect
    close = transport.close
    checkHealth = transport.checkHealth
    refreshBackends = transport.refreshBackends
    hasWorkspaceWorktree = transport.hasWorkspaceWorktree
    hasCodex = transport.hasCodex
    requireCodex() { return codex }
    hasCursor = transport.hasCursor
    hasPi = transport.hasPi
    hasAntigravity = transport.hasAntigravity
    hasOpencode = transport.hasOpencode
    hasClaude = transport.hasClaude
    hasHermes = transport.hasHermes
    hasKimi = transport.hasKimi
    hasAcpBackend = transport.hasAcpBackend
    customAcpBackends = transport.customAcpBackends
    requireCursor() { return acp }
    requireAntigravity() { return acp }
    requirePi() { return acp }
    requireOpencode() { return acp }
    requireClaude() { transport.requireClaude(); return acp }
    requireHermes() { transport.requireHermes(); return acp }
    requireKimi() { transport.requireKimi(); return acp }
    requireAcpBackend() { return acp }
    hasSessionEvents() { return false }
    hasWorkspaceGit() { return false }
    hasWorkspaceGitTurns() { return false }
    supportsDshWeb() { return false }
    supportsBinaryUpload() { return false }
    supportsDshWebTunnel() { return false }
    supportsPushWake() { return false }
    hasAttentionInbox() { return false }
    getDescriptor() { return undefined }
    getNetworkDetails() { return Promise.resolve(undefined) }
    getStats() { return { mode: 'Relay', connected: true } }
  },
}))
vi.mock('../src/services/storage', () => storage)
vi.mock('../src/services/login', () => ({}))
vi.mock('../src/services/server-session', () => ({ serverSession: { authenticate } }))

import { strings as zhCN } from '../src/locales/i18n'
import { parseHandoffMessage } from '../src/lib/handoff-context'
import { browseScope, getHandoffOrigin, useBrowseMemory } from '../src/services/browse-memory'
import { resolveSessionWorktreeInfo, worktreeReasonMessage, worktreeTargetKey } from '../src/services/workspace-worktree'
import { useAppStore } from '../src/state/store'

describe('workspace worktree store flows', () => {
  const defaultDevice = {
    deviceId: 'host-1',
    membershipId: 'member-1',
    name: 'Dev Mac',
    platform: 'darwin',
    online: true,
    trusted: true,
    identityKey: 'host-key-1',
    hostId: 'host-1',
    publicKey: 'host-key-1',
    lastSeen: 1000,
  } as const

  const mainWorkspace: WorkspaceView = {
    workspaceId: 'ws-main',
    backend: 'harness',
    path: '/repo/main',
    title: 'main',
    sessionIds: ['s-idle'],
    createdAt: '',
    updatedAt: '',
  }

  const idleSession: RemoteSession = {
    sessionId: 's-idle',
    backend: 'harness',
    cwd: '/repo/main',
    updatedAt: 50,
    running: false,
    blank: true,
  }

  beforeEach(async () => {
    vi.resetAllMocks()
    files.clear()
    keys.clear()
    transport.connect.mockResolvedValue({ mode: 'Relay', connected: true })
    transport.close.mockResolvedValue(undefined)
    transport.checkHealth.mockResolvedValue(true)
    transport.hasWorkspaceWorktree.mockReturnValue(true)
    transport.hasCodex.mockReturnValue(true)
    transport.hasClaude.mockReturnValue(true)
    transport.hasAcpBackend.mockReturnValue(false)
    transport.customAcpBackends.mockReturnValue([])
    acp.openStream.mockImplementation(async () => ({ streamId: 'acp-1', close: async () => undefined }))
    acp.call.mockResolvedValue([])
    acp.transferCall.mockResolvedValue({ events: [] })
    acp.prompt.mockResolvedValue({ accepted: true, stopReason: 'in_progress' })
    proxy.sessionHistory.mockResolvedValue({ events: [], throughSeq: 0, hasMore: false })
    proxy.sessionReadOnlyHistory.mockResolvedValue({ events: [], throughSeq: 0, hasMore: false })
    proxy.messageFeedbackList.mockResolvedValue([])
    proxy.sessionModels.mockResolvedValue(undefined)
    proxy.sessionList.mockResolvedValue([])
    proxy.workspaceList.mockResolvedValue({ items: [], archivedSessionIds: [] })
    proxy.hostDescribe.mockResolvedValue({})
    proxy.sessionPrompt.mockResolvedValue({})
    storage.loadCodexPermissionPresets.mockResolvedValue({})
    storage.saveCodexPermissionPreset.mockResolvedValue(undefined)
    storage.saveRecentWorkspaces.mockResolvedValue(undefined)
    storage.saveFavoriteWorkspaces.mockResolvedValue(undefined)
    storage.saveLastConnectedDeviceId.mockResolvedValue(undefined)
    storage.loadHostGateway.mockResolvedValue(null)
    storage.saveHostGateway.mockResolvedValue(undefined)
    authenticate.mockResolvedValue({ api: { discoverHostGateway: vi.fn() }, credentials: { accessToken: 'tok' } })

    useBrowseMemory.setState({
      entries: {},
      catalogs: {},
      deletedWorkspaces: {},
      hostModes: {},
      handoffOrigins: {},
      resume: false,
      notifications: true,
      autoConnectHost: true,
      ready: true,
    })

    useAppStore.setState({
      ...useAppStore.getInitialState(),
      busyAction: undefined,
      error: undefined,
      config: { baseUrl: 'https://example.invalid', account: 'alice' },
      identity: { deviceId: 'phone-1', name: 'Phone', platform: 'android', publicKey: 'pub', privateKey: 'priv' },
      devices: [defaultDevice],
      selectedDevice: defaultDevice,
    })
    await useAppStore.getState().connectDevice(defaultDevice)
    useAppStore.setState({
      hostWorkspaceWorktree: true,
      workspaces: [mainWorkspace],
      sessions: [idleSession],
      claudeAvailable: true,
      codexAvailable: true,
    })
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.clearAllTimers()
  })

  it('fails closed when Host lacks worktree capability or rejects creation without falling back to main directory', async () => {
    useAppStore.setState({ hostWorkspaceWorktree: false })

    const blockedFork = await useAppStore.getState().forkSessionToWorktree({ sessionId: 's-idle' })
    expect(blockedFork.ok).toBe(false)
    expect(blockedFork.error).toBe(zhCN.errors.FEATURE_NOT_SUPPORTED)

    const blockedCreate = await useAppStore.getState().createSession('ws-main', 'harness', {
      worktree: { mode: 'create', branch: 'feat/x', baseBranch: 'main' },
    })
    expect(blockedCreate).toBe(false)
    expect(proxy.sessionCreate).not.toHaveBeenCalled()
    expect(rpcMock).not.toHaveBeenCalled()

    useAppStore.setState({ hostWorkspaceWorktree: true })
    rpcMock.mockRejectedValueOnce(Object.assign(new Error('Not a git repository'), { code: 'WORKTREE_NOT_GIT_REPO' }))

    const nonGitCreate = await useAppStore.getState().createSession('ws-main', 'harness', {
      worktree: { mode: 'auto' },
    })
    expect(nonGitCreate).toBe(false)
    expect(proxy.sessionCreate).not.toHaveBeenCalled()
  })

  it('creates an isolated Harness session inside .dsh/gitworktree without reusing blank sessions in main repo', async () => {
    rpcMock.mockResolvedValueOnce({
      backend: 'harness',
      mainRepoPath: '/repo/main',
      worktreePath: '/repo/main/.dsh/gitworktree/feat-iso',
      worktreeName: 'feat-iso',
      branch: 'feat/iso',
      baseBranch: 'main',
      headShortSha: '0123456',
      created: true,
      workspaceId: 'ws-wt-1',
    })
    proxy.sessionCreate.mockResolvedValueOnce({ sessionId: 's-wt-1' })
    const createdSession: RemoteSession = {
      sessionId: 's-wt-1',
      backend: 'harness',
      cwd: '/repo/main/.dsh/gitworktree/feat-iso',
      updatedAt: 200,
      running: false,
      blank: true,
    }
    const wtWorkspace: WorkspaceView = {
      workspaceId: 'ws-wt-1',
      backend: 'harness',
      path: '/repo/main/.dsh/gitworktree/feat-iso',
      title: 'feat-iso',
      sessionIds: ['s-wt-1'],
      createdAt: '',
      updatedAt: '',
    }
    proxy.sessionList.mockResolvedValueOnce([idleSession, createdSession])
    proxy.workspaceList.mockResolvedValueOnce({ items: [mainWorkspace, wtWorkspace], archivedSessionIds: [] })

    const ok = await useAppStore.getState().createSession('ws-main', 'harness', {
      worktree: { mode: 'create', branch: 'feat/iso', baseBranch: 'main' },
    })

    expect(useAppStore.getState().error).toBeUndefined()
    expect(ok).toBe(true)
    expect(rpcMock).toHaveBeenCalledWith(
      'workspace.worktree.create',
      {
        target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
        branchSpec: { mode: 'create', branch: 'feat/iso', baseBranch: 'main' },
        registerWorkspace: true,
      },
      undefined,
    )
    expect(proxy.sessionCreate).toHaveBeenCalledWith('ws-wt-1')
    const info = resolveSessionWorktreeInfo(
      createdSession,
      useAppStore.getState().workspaces,
      useAppStore.getState().workspaceWorktrees,
      useAppStore.getState().sessionWorktrees,
    )
    expect(info?.branch).toBe('feat/iso')
    expect(info?.worktreePath).toBe('/repo/main/.dsh/gitworktree/feat-iso')
  })

  it('creates an isolated ACP session and forks sessions with bounded handoff context', async () => {
    const claudeWs: WorkspaceView = {
      workspaceId: 'claude:cwd:%2Frepo%2Fmain',
      backend: 'claude',
      path: '/repo/main',
      title: 'main',
      sessionIds: ['claude:src-1'],
      createdAt: '',
      updatedAt: '',
    }
    const claudeSrc: RemoteSession = {
      sessionId: 'claude:src-1',
      nativeId: 'src-1',
      backend: 'claude',
      cwd: '/repo/main',
      title: 'Original session',
      updatedAt: 100,
      running: false,
      blank: false,
    }
    useAppStore.setState({ workspaces: [claudeWs], sessions: [claudeSrc] })
    const scope = browseScope({ config: useAppStore.getState().config, selectedDevice: useAppStore.getState().selectedDevice })
    acp.transferCall.mockResolvedValueOnce({
      events: [
        { event: { type: 'user/message', seq: 1, time: 1001, data: { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Refactor auth check' }] } } } },
        { event: { type: 'assistant/message', seq: 2, time: 1002, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Updated verifyToken' }] } } } },
      ],
    })

    rpcMock.mockResolvedValueOnce({
      backend: 'claude',
      mainRepoPath: '/repo/main',
      worktreePath: '/repo/main/.dsh/gitworktree/wt-fork-1',
      worktreeName: 'wt-fork-1',
      branch: 'dsh/fork-1',
      baseBranch: 'main',
      headShortSha: 'abcdef0',
      created: true,
      workspaceId: 'claude:cwd:%2Frepo%2Fmain%2F.dsh%2Fgitworktree%2Fwt-fork-1',
    })
    acp.createSession.mockResolvedValueOnce({ sessionId: 'fork-acp-1', title: 'wt-fork-1', updatedAt: 300 })

    const forkRes = await useAppStore.getState().forkSessionToWorktree({
      sessionId: 'claude:src-1',
      branchSpec: { mode: 'auto' },
      instruction: 'Continue isolated refactor',
    })

    expect(forkRes.error).toBeUndefined()
    expect(forkRes.ok).toBe(true)
    expect(forkRes.delivered).toBe('sent')
    expect(forkRes.worktreeBranch).toBe('dsh/fork-1')
    expect(acp.createSession).toHaveBeenCalledWith(
      '/repo/main/.dsh/gitworktree/wt-fork-1',
      'agent',
      'claude',
    )
    expect(acp.prompt).toHaveBeenCalledOnce()
    const sentPrompt = String(acp.prompt.mock.calls[0]?.[1] ?? '')
    const parsed = parseHandoffMessage(sentPrompt)
    expect(parsed?.meta.sourceSessionId).toBe('claude:src-1')
    expect(parsed?.contextBody).toContain('Refactor auth check')
    expect(getHandoffOrigin(scope, 'claude:fork-acp-1')?.sourceSessionId).toBe('claude:src-1')
    expect(useAppStore.getState().sessionWorktrees['claude:fork-acp-1']?.branch).toBe('dsh/fork-1')
  })

  it('requires force=true when cleaning a dirty worktree and prunes store entries afterwards', async () => {
    const wtItem: WorkspaceWorktreeListItem = {
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-wt-2' },
      isGitRepo: true,
      isWorktree: true,
      isManagedWorktree: true,
      mainRepoPath: '/repo/main',
      worktreePath: '/repo/main/.dsh/gitworktree/wt-2',
      branch: 'feat/dirty-wt',
      dirty: true,
      changedFilesCount: 2,
    }
    const wtWs: WorkspaceView = {
      workspaceId: 'ws-wt-2',
      backend: 'harness',
      path: '/repo/main/.dsh/gitworktree/wt-2',
      title: 'wt-2',
      sessionIds: ['s-wt-2'],
      createdAt: '',
      updatedAt: '',
    }
    const key = worktreeTargetKey('harness', 'ws-wt-2')
    useAppStore.setState({
      workspaces: [mainWorkspace, wtWs],
      workspaceWorktrees: { [key]: wtItem },
      sessionWorktrees: { 's-wt-2': wtItem },
    })

    rpcMock.mockRejectedValueOnce(Object.assign(new Error('Worktree has uncommitted changes'), { code: 'WORKTREE_DIRTY' }))
    await expect(useAppStore.getState().removeWorktree(wtItem.target, { deleteBranch: true }))
      .rejects.toMatchObject({ code: 'WORKTREE_DIRTY' })
    expect(useAppStore.getState().workspaceWorktrees[key]).toBeDefined()

    rpcMock.mockResolvedValueOnce({
      removed: true,
      worktreePath: '/repo/main/.dsh/gitworktree/wt-2',
      branchDeleted: true,
      workspaceUnregistered: true,
      branch: 'feat/dirty-wt',
    })
    const removed = await useAppStore.getState().removeWorktree(wtItem.target, { force: true, deleteBranch: true })
    expect(removed?.removed).toBe(true)
    expect(useAppStore.getState().workspaceWorktrees[key]).toBeUndefined()
    expect(useAppStore.getState().sessionWorktrees['s-wt-2']).toBeUndefined()
    expect(useAppStore.getState().workspaces.some(ws => ws.workspaceId === 'ws-wt-2')).toBe(false)
  })

  it('defaults removeWorktree deleteBranch to false', async () => {
    const wtItem: WorkspaceWorktreeListItem = {
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-wt-default' },
      isGitRepo: true,
      isWorktree: true,
      isManagedWorktree: true,
      mainRepoPath: '/repo/main',
      worktreePath: '/repo/main/.dsh/gitworktree/wt-default',
      branch: 'wt/keep-branch',
    }
    useAppStore.setState({
      workspaceWorktrees: { [worktreeTargetKey('harness', 'ws-wt-default')]: wtItem },
    })
    rpcMock.mockResolvedValueOnce({
      removed: true,
      worktreePath: '/repo/main/.dsh/gitworktree/wt-default',
      branchDeleted: false,
      workspaceUnregistered: true,
      branch: 'wt/keep-branch',
    })

    const removed = await useAppStore.getState().removeWorktree(wtItem.target)
    expect(removed?.branchDeleted).toBe(false)
    expect(rpcMock).toHaveBeenCalledWith(
      'workspace.worktree.remove',
      {
        target: wtItem.target,
        deleteBranch: false,
        unregisterWorkspace: true,
      },
      undefined,
    )
  })

  it('maps hyphenated protocol reasons and WORKTREE_UNSUPPORTED_REPO in worktreeReasonMessage', () => {
    expect(worktreeReasonMessage('not-git-repo')).toBe(zhCN.worktree.notGitRepo)
    expect(worktreeReasonMessage('bare-repo')).toBe(zhCN.worktree.bareRepo)
    expect(worktreeReasonMessage('unsafe-repo')).toBe(zhCN.worktree.unsafeRepo)
    expect(worktreeReasonMessage('git-unavailable')).toBe(zhCN.worktree.gitUnavailable)
    expect(worktreeReasonMessage({ code: 'WORKTREE_UNSUPPORTED_REPO' })).toBe(zhCN.worktree.bareRepo)
  })

  it('preserves managed session worktree metadata when parent workspace refreshes as unmanaged', async () => {
    const codexParentWs: WorkspaceView = {
      workspaceId: 'codex-workspace:project:p1',
      backend: 'codex',
      path: '/repo/main',
      title: 'main',
      sessionIds: ['codex:wt-thread-1', 'codex:main-thread-1'],
      createdAt: '',
      updatedAt: '',
    }
    const wtSessionItem: WorkspaceWorktreeListItem = {
      target: { kind: 'workspace', backend: 'codex', workspaceId: 'codex-workspace:project:p1' },
      isGitRepo: true,
      isWorktree: true,
      isManagedWorktree: true,
      mainRepoPath: '/repo/main',
      worktreePath: '/repo/main/.dsh/gitworktree/codex-wt-1',
      branch: 'wt/codex-1',
    }
    const staleMainItem: WorkspaceWorktreeListItem = {
      target: { kind: 'workspace', backend: 'codex', workspaceId: 'codex-workspace:project:p1' },
      isGitRepo: true,
      isWorktree: false,
      isManagedWorktree: false,
      mainRepoPath: '/repo/main',
      worktreePath: '/repo/main',
      branch: 'main',
    }
    useAppStore.setState({
      workspaces: [codexParentWs],
      sessionWorktrees: {
        'codex:wt-thread-1': wtSessionItem,
        'codex:main-thread-1': staleMainItem,
      },
    })
    rpcMock.mockResolvedValueOnce({
      items: [{
        target: { kind: 'workspace', backend: 'codex', workspaceId: 'codex-workspace:project:p1' },
        isGitRepo: true,
        isWorktree: false,
        isManagedWorktree: false,
        mainRepoPath: '/repo/main',
        worktreePath: '/repo/main',
        branch: 'main',
      }],
    })

    await useAppStore.getState().refreshWorktrees()

    expect(useAppStore.getState().sessionWorktrees['codex:wt-thread-1']).toEqual(wtSessionItem)
    expect(useAppStore.getState().sessionWorktrees['codex:main-thread-1']).toBeUndefined()
  })
})
