import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { realpath, writeFile } from 'node:fs/promises'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import type { WorkspaceFileScopeResult } from '../src/workspace-file-scope.js'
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
  harnessVersion?: string
  scopeResponse?: unknown
  dispatch?: LocalTypertGateway['dispatch']
  open?: LocalTypertGateway['open']
  resolveWorkspaceRoot?: (sessionId: string, signal: AbortSignal) => Promise<string | undefined>
  attachmentHostPath?: (ref: { attachmentId: string; name: string; bytes: number }) => string | undefined
  workspaceReadTransport?: { mode?: () => string | undefined; member?: () => boolean; maxUploadBytes?: () => number | undefined }
  noScopeService?: boolean
} = {}) {
  const dispatch = options.dispatch ?? vi.fn(async () => ({ ok: true as const, value: {} }))
  const open = options.open ?? vi.fn(async () => (async function* () { return })())
  const scopeOf = vi.fn(async () => options.scopeFound === false
    ? undefined
    : (options.scopeResponse ?? {
        sessionId: 's1',
        roots: options.roots ?? [{ host: { kind: 'exec-host', id: EXEC_HOST }, rootDir: HOST_ROOT }],
      }) as WorkspaceFileScopeResult)
  const bridge = new HarnessRemoteBridge(
    gateway({ dispatch, open }),
    vi.fn(async () => undefined),
    undefined,
    options.harnessVersion ?? '0.4.0-rc.1',
    undefined,
    undefined,
    options.resolveWorkspaceRoot,
    undefined,
    undefined,
    options.attachmentHostPath,
    undefined,
    undefined,
    undefined,
    options.workspaceReadTransport,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    options.noScopeService === true ? undefined : () => ({ scopeOf }),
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

  it('uses the authorized local root for DSH 0.3 scopeOf responses and keeps legacy wire arguments', async () => {
    const root = await createWorkspaceFixture('.dsh-legacy-scope-')
    await writeFile(join(root, 'note.txt'), 'hello')
    const { bridge, dispatch, open } = bridgeWithScope({
      harnessVersion: '0.3.0-rc.5',
      scopeResponse: { sessionId: 's1', workspaceRoot: root },
      resolveWorkspaceRoot: async () => root,
    })
    for (const [endpoint, path] of [
      ['workspaceFiles/stat', 'note.txt'],
      ['workspaceFiles/list', '.'],
      ['workspaceFiles/read', 'note.txt'],
    ] as const) {
      await bridge.call({ endpoint, payload: { args: { workspaceFileScopeId: 's1', path } } })
      expect(dispatch).toHaveBeenLastCalledWith(
        endpoint, { args: { workspaceFileScopeId: 's1', path } }, expect.any(AbortSignal),
      )
    }
    const searchArgs = {
      workspaceFileScopeId: 's1',
      request: { query: 'note', excludedPaths: [], includeHidden: false, respectGitignore: true },
    }
    await bridge.call({ endpoint: 'workspaceFiles/search', payload: { args: searchArgs } })
    expect(dispatch).toHaveBeenLastCalledWith('workspaceFiles/search', { args: searchArgs }, expect.any(AbortSignal))
    await bridge.openStream({
      streamId: 'legacy-scope-watch',
      endpoint: 'workspaceFiles/changes',
      payload: { args: { workspaceFileScopeId: 's1', path: 'note.txt' } },
    })
    expect(open).toHaveBeenCalledWith(
      'workspaceFiles/changes', { args: { workspaceFileScopeId: 's1', path: 'note.txt' } }, expect.any(AbortSignal),
    )
    await bridge.closeAll()
  })

  it('does not trust the legacy workspaceRoot or a client execution-host claim', async () => {
    const root = await createWorkspaceFixture('.dsh-legacy-authority-')
    const outside = await createWorkspaceFixture('.dsh-legacy-outside-')
    await writeFile(join(outside, 'note.txt'), 'outside')
    const { bridge, dispatch } = bridgeWithScope({
      harnessVersion: '0.3.0-rc.5',
      scopeResponse: { sessionId: 's1', workspaceRoot: outside },
      resolveWorkspaceRoot: async () => root,
    })
    await expect(bridge.call({
      endpoint: 'workspaceFiles/list',
      payload: { args: { workspaceFileScopeId: 's1', path: outside } },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
    await expect(bridge.call({
      endpoint: 'workspaceFiles/stat',
      payload: { args: { workspaceFileScopeId: 's1', location: { hostId: EXEC_HOST, path: 'note.txt' } } },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('denies an old scope without local authority and a malformed new scope', async () => {
    const root = await createWorkspaceFixture('.dsh-legacy-denied-')
    const old = bridgeWithScope({
      harnessVersion: '0.3.0-rc.5',
      scopeResponse: { sessionId: 's1', workspaceRoot: root },
    })
    const call = { endpoint: 'workspaceFiles/stat', payload: { args: { workspaceFileScopeId: 's1', path: 'note.txt' } } }
    await expect(old.bridge.call(call)).rejects.toMatchObject({ code: 'WORKSPACE_UNAVAILABLE' })
    expect(old.dispatch).not.toHaveBeenCalled()
    for (const [harnessVersion, scopeResponse] of [
      ['0.4.0-rc.1', { sessionId: 's1', workspaceRoot: root }],
      ['0.3.0-rc.5', { sessionId: 'another-session', workspaceRoot: root }],
      ['0.3.0-rc.5', { sessionId: 's1', workspaceRoot: root, roots: null }],
      ['0.4.0-rc.1', { sessionId: 's1', workspaceRoot: root, roots: null }],
    ] as const) {
      const resolveWorkspaceRoot = vi.fn(async () => root)
      const modern = bridgeWithScope({ harnessVersion, scopeResponse, resolveWorkspaceRoot })
      await expect(modern.bridge.call(call)).rejects.toMatchObject({ code: 'WORKSPACE_UNAVAILABLE' })
      expect(resolveWorkspaceRoot).not.toHaveBeenCalled()
      expect(modern.dispatch).not.toHaveBeenCalled()
    }
  })

  it('rejects a client hostId on message attachment reads and changes watches', async () => {
    const root = await createWorkspaceFixture('.dsh-message-file-')
    const attachmentFile = join(root, 'note.txt')
    await writeFile(attachmentFile, 'hello')
    const canonicalAttachment = await realpath(attachmentFile)
    const attachmentId = 'sha256:' + 'a'.repeat(64)
    const messagePath = `.dsh-remote-message-file/${attachmentId}/note.txt`
    const events = {
      ok: true as const,
      value: {
        records: [{
          event: {
            type: 'user/message',
            data: {
              role: 'user',
              content: [{ type: 'file', attachment: { attachmentId, name: 'note.txt', bytes: 5 } }],
            },
          },
        }],
      },
    }
    const dispatch = vi.fn(async (endpoint: string) => {
      if (endpoint === 'session/events') return events
      if (endpoint === 'workspaceFiles/stat') {
        return { ok: true as const, value: { absolutePath: canonicalAttachment, version: 'v', bytes: 5 } }
      }
      return { ok: true as const, value: {} }
    })
    const open = vi.fn(async () => (async function* () { return })())
    const { bridge } = bridgeWithScope({
      dispatch: dispatch as LocalTypertGateway['dispatch'],
      open,
      attachmentHostPath: () => attachmentFile,
    })
    await bridge.call({
      endpoint: 'session/events',
      payload: { args: { request: { address: { kind: 'session', sessionId: 's1' } } } },
    })
    dispatch.mockClear()
    await expect(bridge.call({
      endpoint: 'workspaceFiles/stat',
      payload: { args: { workspaceFileScopeId: 's1', location: { hostId: 'other-host', path: messagePath } } },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
    expect(dispatch).not.toHaveBeenCalled()
    await expect(bridge.openStream({
      streamId: 'message-watch',
      endpoint: 'workspaceFiles/changes',
      payload: { args: { workspaceFileScopeId: 's1', location: { hostId: 'other-host', path: messagePath } } },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
    expect(open).not.toHaveBeenCalled()

    // Without a client hostId, message attachments still resolve to Host-local paths.
    await bridge.call({
      endpoint: 'workspaceFiles/stat',
      payload: { args: { workspaceFileScopeId: 's1', path: messagePath } },
    })
    expect(dispatch).toHaveBeenLastCalledWith(
      'workspaceFiles/stat',
      { args: { workspaceFileScopeId: 's1', location: { path: canonicalAttachment } } },
      expect.any(AbortSignal),
    )
    await bridge.openStream({
      streamId: 'message-watch-local',
      endpoint: 'workspaceFiles/changes',
      payload: { args: { workspaceFileScopeId: 's1', path: messagePath } },
    })
    expect(open).toHaveBeenCalledWith(
      'workspaceFiles/changes',
      { args: { workspaceFileScopeId: 's1', location: { path: canonicalAttachment } } },
      expect.any(AbortSignal),
    )
    await bridge.closeAll()
  })

  it('enforces readAll and complete readBytes size limits for exec-host files', async () => {
    let fileBytes = 5 * 1024 * 1024
    const dispatch = vi.fn(async (endpoint: string) => {
      if (endpoint === 'workspaceFiles/stat') {
        return { ok: true as const, value: { absolutePath: `${HOST_ROOT}/big.txt`, version: 'v', bytes: fileBytes } }
      }
      if (endpoint === 'workspaceFiles/readAll') {
        return { ok: true as const, value: { text: 'small', absolutePath: `${HOST_ROOT}/big.txt` } }
      }
      return { ok: true as const, value: {} }
    })
    const { bridge } = bridgeWithScope({
      dispatch: dispatch as LocalTypertGateway['dispatch'],
      workspaceReadTransport: { mode: () => 'Relay', member: () => false, maxUploadBytes: () => 1024 * 1024 },
    })
    await expect(bridge.call({
      endpoint: 'workspaceFiles/readAll',
      payload: { args: { workspaceFileScopeId: 's1', path: 'big.txt' } },
    })).rejects.toMatchObject({ code: 'WORKSPACE_TOO_LARGE' })
    expect(dispatch.mock.calls.map(([endpoint]) => endpoint)).toEqual(['workspaceFiles/stat'])

    dispatch.mockClear()
    fileBytes = 1024 * 1024 + 1
    await expect(bridge.call({
      endpoint: 'workspaceFiles/readBytes',
      payload: { args: { workspaceFileScopeId: 's1', path: 'big.txt' } },
    })).rejects.toMatchObject({ code: 'WORKSPACE_TOO_LARGE' })
    expect(dispatch.mock.calls.map(([endpoint]) => endpoint)).toEqual(['workspaceFiles/stat'])

    // A ranged read is still allowed and does not probe the complete-file size.
    dispatch.mockClear()
    await bridge.call({
      endpoint: 'workspaceFiles/readBytes',
      payload: { args: { workspaceFileScopeId: 's1', path: 'big.txt', options: { range: { offset: 0, length: 16 } } } },
    })
    expect(dispatch.mock.calls.map(([endpoint]) => endpoint)).toEqual(['workspaceFiles/readBytes'])
  })

  it('caps readAll responses even when the pre-dispatch stat probe is unavailable', async () => {
    const dispatch = vi.fn(async (endpoint: string) => {
      if (endpoint === 'workspaceFiles/stat') {
        return { ok: false as const, error: { code: 'WORKSPACE_UNAVAILABLE', message: 'x', details: {} } }
      }
      if (endpoint === 'workspaceFiles/readAll') {
        return { ok: true as const, value: { text: 'x'.repeat(2048), absolutePath: `${HOST_ROOT}/big.txt` } }
      }
      return { ok: true as const, value: {} }
    })
    const { bridge } = bridgeWithScope({
      dispatch: dispatch as LocalTypertGateway['dispatch'],
      workspaceReadTransport: { mode: () => 'Relay', member: () => false, maxUploadBytes: () => 1024 },
    })
    await expect(bridge.call({
      endpoint: 'workspaceFiles/readAll',
      payload: { args: { workspaceFileScopeId: 's1', path: 'big.txt' } },
    })).rejects.toMatchObject({ code: 'WORKSPACE_TOO_LARGE' })
  })

  it('rejects Windows exec-host path segments ending in spaces or dots', async () => {
    const { bridge, dispatch } = bridgeWithScope({
      roots: [{ host: { kind: 'exec-host', id: 'win-remote' }, rootDir: 'C:\\work\\project' }],
    })
    for (const path of [
      'C:\\work\\project\\.. \\secret\\a.txt',
      'C:\\work\\project\\...\\secret\\a.txt',
      'C:\\work\\project\\file. ',
    ]) {
      await expect(bridge.call({
        endpoint: 'workspaceFiles/stat',
        payload: { args: { workspaceFileScopeId: 's1', path } },
      })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
    }
    await expect(bridge.call({
      endpoint: 'workspaceFiles/readBytes',
      payload: { args: { workspaceFileScopeId: 's1', path: 'a.txt', options: { baseFile: 'C:\\work\\project\\.. \\x' } } },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('forwards exec-host Office previews as absolute host paths without claiming support', async () => {
    const error = {
      code: 'office-kit/unavailable',
      message: 'Remote execution-host Office rendering is not supported yet.',
      details: {},
    }
    const dispatch = vi.fn(async () => ({ ok: false as const, error }))
    const { bridge } = bridgeWithScope({ dispatch: dispatch as LocalTypertGateway['dispatch'] })
    const result = await bridge.call({
      endpoint: 'officeKit/render',
      payload: { args: { workspaceFileScopeId: 's1', path: 'docs/report.docx', priority: 'foreground' } },
    })
    expect(dispatch).toHaveBeenLastCalledWith(
      'officeKit/render',
      { args: { workspaceFileScopeId: 's1', path: `${HOST_ROOT}/docs/report.docx`, priority: 'foreground' } },
      expect.any(AbortSignal),
    )
    expect(result).toEqual({ ok: false, error })
  })

  it('validates client hostIds on unary workspaceFiles/changes calls', async () => {
    const { bridge, dispatch } = bridgeWithScope()
    await expect(bridge.call({
      endpoint: 'workspaceFiles/changes',
      payload: {
        args: {
          workspaceFileScopeId: 's1',
          location: { hostId: 'other-host', path: `${HOST_ROOT}/docs/note.txt` },
        },
      },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
    expect(dispatch).not.toHaveBeenCalled()

    await bridge.call({
      endpoint: 'workspaceFiles/changes',
      payload: {
        args: {
          workspaceFileScopeId: 's1',
          location: { hostId: EXEC_HOST, path: `${HOST_ROOT}/docs/note.txt` },
        },
      },
    })
    expect(dispatch).toHaveBeenLastCalledWith(
      'workspaceFiles/changes',
      {
        args: {
          workspaceFileScopeId: 's1',
          location: { hostId: EXEC_HOST, path: `${HOST_ROOT}/docs/note.txt` },
        },
      },
      expect.any(AbortSignal),
    )
    await bridge.closeAll()
  })

  it('rejects client hostIds when the Host has no workspace file authority', async () => {
    const { bridge, dispatch, open } = bridgeWithScope({
      scopeFound: false,
      noScopeService: true,
      resolveWorkspaceRoot: undefined,
    })
    await expect(bridge.call({
      endpoint: 'workspaceFiles/stat',
      payload: {
        args: {
          workspaceFileScopeId: 's1',
          location: { hostId: EXEC_HOST, path: `${HOST_ROOT}/docs/note.txt` },
        },
      },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
    expect(dispatch).not.toHaveBeenCalled()
    await expect(bridge.openStream({
      streamId: 'no-authority-changes',
      endpoint: 'workspaceFiles/changes',
      payload: {
        args: {
          workspaceFileScopeId: 's1',
          location: { hostId: EXEC_HOST, path: `${HOST_ROOT}/docs/note.txt` },
        },
      },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
    expect(open).not.toHaveBeenCalled()
    await bridge.closeAll()
  })
})
