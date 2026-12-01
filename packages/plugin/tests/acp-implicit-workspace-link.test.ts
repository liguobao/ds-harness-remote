import { mkdirSync, rmdirSync } from 'node:fs'
import { mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpRemoteGateway } from '../src/acp/gateway.js'
import type { CursorAcpLike } from '../src/acp/adapters/cursor-process.js'
import type { SafeLogger } from '../src/logging.js'

// A Host whose implicit cwd resolves into the user's home directory through a
// second lexical path (a symlinked/junctioned home, or a cwd linked into it)
// must not be offered as a workspace either. Both candidate branches compare the
// raw cwd and its realpath; this file pins the shared, non-native-catalog
// branch, which previously compared only the raw value.

function silentLogger(): SafeLogger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as SafeLogger
}

// No `history` member: the pre-native-catalog adapter shape, which is the only
// way into the shared candidate branch for a configured backend.
function legacyAntigravityAcp(): CursorAcpLike {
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

async function workspacePaths(cwd: string): Promise<string[]> {
  vi.spyOn(process, 'cwd').mockReturnValue(cwd)
  const gateway = new AcpRemoteGateway({
    enabled: true,
    backends: [{ id: 'antigravity', enabled: true, command: 'agent', args: [] }],
  }, silentLogger(), () => legacyAntigravityAcp())
  await gateway.start()
  try {
    const result = await gateway.call('owner', { method: 'dsh/workspaceList', params: { backend: 'antigravity' } }) as { path: string }[]
    return result.map(entry => entry.path)
  } finally { await gateway.close() }
}

// Removes a directory link itself without ever resolving into its target.
function dropLink(link: string): void {
  try { rmdirSync(link) } catch {
    try { rmdirSync(link, { recursive: true } as never) } catch { /* ignore */ }
  }
}

let scratch = ''

afterEach(async () => {
  vi.restoreAllMocks()
  if (scratch) {
    await rm(scratch, { recursive: true, force: true })
    scratch = ''
  }
})

describe('ACP implicit workspace candidates behind links', () => {
  it('does not offer the home directory reached through a linked cwd', async () => {
    scratch = await realpath(await mkdtemp(join(tmpdir(), 'dsh-implicit-link-')))
    const link = join(scratch, 'home-link')
    await symlink(homedir(), link, 'junction')
    try {
      const paths = await workspacePaths(link)
      expect(paths).not.toContain(link)
      expect(paths).not.toContain(await realpath(homedir()))
    } finally { dropLink(link) }
  })

  // Recall guard: a linked cwd that points at a real project directory is still
  // a usable default — it just has to be returned in canonical form.
  it('keeps the cwd fallback for a linked directory outside home', async () => {
    scratch = await realpath(await mkdtemp(join(tmpdir(), 'dsh-implicit-link-')))
    const project = join(scratch, 'project')
    mkdirSync(project, { recursive: true })
    const link = join(scratch, 'project-link')
    await symlink(project, link, 'junction')
    try {
      const paths = await workspacePaths(link)
      expect(paths).toContain(await realpath(project))
      expect(paths).not.toContain(link)
    } finally { dropLink(link) }
  })
})
