import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'
import { createWorkspaceFixture } from './workspace-fixture.js'

const EXEC_HOST = 'wsl-Ubuntu'
const HOST_ROOT = '/home/me/project'

interface ScopeRoot {
  readonly host: { readonly kind: 'local' } | { readonly kind: 'exec-host'; readonly id: string }
  readonly rootDir: string
}

function gateway(overrides: Partial<LocalTypertGateway> = {}): LocalTypertGateway {
  return {
    invoke: async () => undefined,
    dispatch: async () => ({ ok: true }),
    open: async () => (async function* () { return })(),
    failure: () => ({ code: 'internal', message: 'Request failed.', details: {} }),
    supportsCarrier: true,
    ...overrides,
  }
}

function bridgeWithScope(options: {
  roots?: readonly ScopeRoot[]
  scopeFound?: boolean
  dispatch?: LocalTypertGateway['dispatch']
  open?: LocalTypertGateway['open']
  resolveWorkspaceRoot?: (sessionId: string, signal: AbortSignal) => Promise<string | undefined>
} = {}) {
  const dispatch = options.dispatch ?? vi.fn(async () => ({ ok: true as const, value: {} }))
  const open = options.open ?? vi.fn(async () => (async function* () { return })())
  const scopeOf = vi.fn(async () => options.scopeFound === false
    ? undefined
    : {
        sessionId: 's1',
        roots: options.roots ?? [{ host: { kind: 'exec-host', id: EXEC_HOST }, rootDir: HOST_ROOT }],
      })
  const bridge = new HarnessRemoteBridge(
    gateway({ dispatch, open }),
    vi.fn(async () => undefined),
    undefined,
    '0.4.0-rc.1',
    undefined,
    undefined,
    options.resolveWorkspaceRoot,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => ({ scopeOf }),
  )
  return { bridge, dispatch, open, scopeOf }
}

describe('HarnessRemoteBridge exec-host workspace files', () => {
  it('accepts in-root exec-host paths and stamps the hostId from the verified scope', async () => {
    const placeholder = await createWorkspaceFixture('.dsh-exec-host-placeholder-')
    const { bridge, dispatch } = bridgeWithScope({ resolveWorkspaceRoot: async () => placeholder })

    await bridge.call({
      endpoint: 'workspaceFiles/stat',
      payload: { args: { workspaceFileScopeId: 's1', path: `${HOST_ROOT}/docs/note.txt` } },
    })
    expect(dispatch).toHaveBeenLastCalledWith(
      'workspaceFiles/stat',
      { args: { workspaceFileScopeId: 's1', location: { hostId: EXEC_HOST, path: `${HOST_ROOT}/docs/note.txt` } } },
      expect.any(AbortSignal),
    )

    await bridge.call({
      endpoint: 'workspaceFiles/read',
      payload: { args: { workspaceFileScopeId: 's1', path: `${HOST_ROOT}/docs/note.txt`, range: { offset: 1, limit: 200 } } },
    })
    expect(dispatch).toHaveBeenLastCalledWith(
      'workspaceFiles/read',
      {
        args: {
          workspaceFileScopeId: 's1',
          range: { offset: 1, limit: 200 },
          location: { hostId: EXEC_HOST, path: `${HOST_ROOT}/docs/note.txt` },
        },
      },
      expect.any(AbortSignal),
    )

    await bridge.call({
      endpoint: 'workspaceFiles/list',
      payload: { args: { workspaceFileScopeId: 's1', path: 'docs' } },
    })
    expect(dispatch).toHaveBeenLastCalledWith(
      'workspaceFiles/list',
      { args: { workspaceFileScopeId: 's1', location: { hostId: EXEC_HOST, path: `${HOST_ROOT}/docs` } } },
      expect.any(AbortSignal),
    )

    // A client that already speaks WorkspaceLocation with the matching hostId is accepted,
    // and the dispatched hostId still comes from the scope.
    await bridge.call({
      endpoint: 'workspaceFiles/stat',
      payload: {
        args: {
          workspaceFileScopeId: 's1',
          location: { hostId: EXEC_HOST, path: `${HOST_ROOT}/docs/note.txt` },
        },
      },
    })
    expect(dispatch).toHaveBeenLastCalledWith(
      'workspaceFiles/stat',
      { args: { workspaceFileScopeId: 's1', location: { hostId: EXEC_HOST, path: `${HOST_ROOT}/docs/note.txt` } } },
      expect.any(AbortSignal),
    )
  })

  it('keeps exec-host containment lexical and rejects outside roots and unauthorized hostIds', async () => {
    const placeholder = await createWorkspaceFixture('.dsh-exec-host-placeholder-')
    const { bridge, dispatch } = bridgeWithScope({ resolveWorkspaceRoot: async () => placeholder })
    const call = (path: string) => bridge.call({
      endpoint: 'workspaceFiles/stat',
      payload: { args: { workspaceFileScopeId: 's1', path } },
    })

    for (const path of [
      '/home/me/other/note.txt',
      `${HOST_ROOT}/../other/note.txt`,
      '/home/me/project-other/note.txt',
      '/etc/passwd',
    ]) {
      await expect(call(path)).rejects.toMatchObject({
        code: 'WORKSPACE_PATH_DENIED',
        details: { reason: 'outside-root' },
      })
    }
    await expect(bridge.call({
      endpoint: 'workspaceFiles/stat',
      payload: {
        args: {
          workspaceFileScopeId: 's1',
          location: { hostId: 'other-host', path: `${HOST_ROOT}/docs/note.txt` },
        },
      },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('resolves readBytes baseFile against the exec-host root with POSIX semantics', async () => {
    const { bridge, dispatch } = bridgeWithScope()
    await bridge.call({
      endpoint: 'workspaceFiles/readBytes',
      payload: {
        args: {
          workspaceFileScopeId: 's1',
          path: 'assets/pic.png',
          options: { baseFile: `${HOST_ROOT}/docs/note.md` },
        },
      },
    })
    expect(dispatch).toHaveBeenLastCalledWith(
      'workspaceFiles/readBytes',
      {
        args: {
          workspaceFileScopeId: 's1',
          options: {},
          location: { hostId: EXEC_HOST, path: `${HOST_ROOT}/docs/assets/pic.png` },
        },
      },
      expect.any(AbortSignal),
    )
  })

  it('applies the exec-host path syntax for a Windows execution host', async () => {
    const { bridge, dispatch } = bridgeWithScope({
      roots: [{ host: { kind: 'exec-host', id: 'win-remote' }, rootDir: 'C:\\work\\project' }],
    })
    await bridge.call({
      endpoint: 'workspaceFiles/stat',
      payload: { args: { workspaceFileScopeId: 's1', path: 'C:\\work\\project\\docs\\note.txt' } },
    })
    expect(dispatch).toHaveBeenLastCalledWith(
      'workspaceFiles/stat',
      {
        args: {
          workspaceFileScopeId: 's1',
          location: { hostId: 'win-remote', path: 'C:\\work\\project\\docs\\note.txt' },
        },
      },
      expect.any(AbortSignal),
    )
    await expect(bridge.call({
      endpoint: 'workspaceFiles/stat',
      payload: { args: { workspaceFileScopeId: 's1', path: 'C:\\work\\other\\note.txt' } },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
  })

  it('routes workspaceFiles/search and workspaceFiles/changes to the exec host', async () => {
    const { bridge, dispatch, open } = bridgeWithScope()
    await bridge.call({
      endpoint: 'workspaceFiles/search',
      payload: {
        args: {
          workspaceFileScopeId: 's1',
          location: { path: `${HOST_ROOT}/docs` },
          request: { query: 'needle', excludedPaths: [], includeHidden: false, respectGitignore: true },
        },
      },
    })
    expect(dispatch).toHaveBeenLastCalledWith(
      'workspaceFiles/search',
      {
        args: {
          workspaceFileScopeId: 's1',
          request: { query: 'needle', excludedPaths: [], includeHidden: false, respectGitignore: true },
          location: { hostId: EXEC_HOST, path: `${HOST_ROOT}/docs` },
        },
      },
      expect.any(AbortSignal),
    )

    await bridge.openStream({
      streamId: 'exec-host-changes',
      endpoint: 'workspaceFiles/changes',
      payload: { args: { workspaceFileScopeId: 's1', path: `${HOST_ROOT}/docs/note.txt` } },
    })
    expect(open).toHaveBeenCalledWith(
      'workspaceFiles/changes',
      { args: { workspaceFileScopeId: 's1', location: { hostId: EXEC_HOST, path: `${HOST_ROOT}/docs/note.txt` } } },
      expect.any(AbortSignal),
    )
  })

  it('keeps local-scope workspace files on the existing local path without a hostId', async () => {
    const root = await createWorkspaceFixture('.dsh-local-scope-')
    const note = join(root, 'note.txt')
    await writeFile(note, 'hello')
    const { bridge, dispatch } = bridgeWithScope({
      roots: [{ host: { kind: 'local' }, rootDir: root }],
      resolveWorkspaceRoot: async () => root,
    })
    await bridge.call({
      endpoint: 'workspaceFiles/stat',
      payload: { args: { workspaceFileScopeId: 's1', path: 'note.txt' } },
    })
    expect(dispatch).toHaveBeenLastCalledWith(
      'workspaceFiles/stat',
      { args: { workspaceFileScopeId: 's1', location: { path: note } } },
      expect.any(AbortSignal),
    )
    await expect(bridge.call({
      endpoint: 'workspaceFiles/stat',
      payload: {
        args: {
          workspaceFileScopeId: 's1',
          location: { hostId: EXEC_HOST, path: note },
        },
      },
    })).rejects.toThrow()
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  it('falls back to the existing local resolution when no scope service or scope is available', async () => {
    const root = await createWorkspaceFixture('.dsh-no-scope-')
    const note = join(root, 'note.txt')
    await writeFile(note, 'hello')
    const { bridge, dispatch } = bridgeWithScope({
      scopeFound: false,
      resolveWorkspaceRoot: async () => root,
    })
    await bridge.call({
      endpoint: 'workspaceFiles/stat',
      payload: { args: { workspaceFileScopeId: 's1', path: 'note.txt' } },
    })
    expect(dispatch).toHaveBeenLastCalledWith(
      'workspaceFiles/stat',
      { args: { workspaceFileScopeId: 's1', location: { path: note } } },
      expect.any(AbortSignal),
    )
  })
})
