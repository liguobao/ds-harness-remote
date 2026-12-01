import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpRemoteGateway, isUnsafeImplicitWorkspaceRoot } from '../src/acp/gateway.js'
import type { CursorAcpLike } from '../src/acp/adapters/cursor-process.js'
import type { SafeLogger } from '../src/logging.js'

function silentLogger(): SafeLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as SafeLogger
}

function readyAcp(): CursorAcpLike {
  return {
    start: vi.fn(async () => undefined),
    isReady: () => true,
    call: vi.fn(async () => ({ sessions: [] })),
    respond: vi.fn(async () => undefined),
    respondError: vi.fn(async () => undefined),
    onInbound: () => () => undefined,
    onUnavailable: () => () => undefined,
    close: vi.fn(async () => undefined),
  }
}

function gatewayWith(acp: CursorAcpLike): AcpRemoteGateway {
  return new AcpRemoteGateway({
    enabled: true,
    backends: [{ id: 'cursor', enabled: true, command: 'agent', args: [] }],
  }, silentLogger(), () => acp)
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ACP implicit workspace candidates', () => {
  it('treats home, DSH_HOME, and filesystem roots as unusable defaults', () => {
    expect(isUnsafeImplicitWorkspaceRoot(homedir())).toBe(true)
    expect(isUnsafeImplicitWorkspaceRoot(homedir(), { DSH_HOME: join(homedir(), 'elsewhere') })).toBe(true)
    expect(isUnsafeImplicitWorkspaceRoot(join(homedir(), '.dsh'))).toBe(true)
    expect(isUnsafeImplicitWorkspaceRoot(join(homedir(), 'elsewhere'), { DSH_HOME: join(homedir(), 'elsewhere') })).toBe(true)
    expect(isUnsafeImplicitWorkspaceRoot(homedir(), { DSH_HOME: '/srv/dsh-home' })).toBe(true)
    expect(isUnsafeImplicitWorkspaceRoot('/')).toBe(true)
    expect(isUnsafeImplicitWorkspaceRoot(join(homedir(), 'code', 'app'))).toBe(false)
    expect(isUnsafeImplicitWorkspaceRoot(tmpdir())).toBe(false)
  })

  // A desktop Host launched from a shortcut runs with cwd = the user's home
  // directory. Offering that as an implicit workspace turns $HOME into a
  // project root: the client persists it, the Harness registers it, and its
  // project skills directory then collides with $DSH_HOME/skills. Issue #730.
  it('does not offer the home directory when nothing is registered', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(homedir())
    const gateway = gatewayWith(readyAcp())
    await gateway.start()
    try {
      await expect(gateway.call('owner', { method: 'dsh/workspaceList', params: { backend: 'cursor' } })).resolves.toEqual([])
    } finally { await gateway.close() }
  })

  it('keeps the cwd fallback for a dedicated workspace directory', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-implicit-ws-')))
    vi.spyOn(process, 'cwd').mockReturnValue(dir)
    const gateway = gatewayWith(readyAcp())
    await gateway.start()
    try {
      await expect(gateway.call('owner', { method: 'dsh/workspaceList', params: { backend: 'cursor' } }))
        .resolves.toEqual([{ path: dir, title: expect.any(String) }])
    } finally {
      await gateway.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
