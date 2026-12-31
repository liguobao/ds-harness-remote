import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { discoverCursorWorkspaces } from '../src/acp/cursor-workspaces.js'

describe('Cursor desktop workspace directory discovery', () => {
  it('discovers local folders and multi-root directories without importing chat state', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cursor-workspaces-'))
    const storage = join(root, 'workspaceStorage')
    const project = join(root, 'project with spaces')
    await mkdir(project)
    const fixture = async (id: string, value: unknown) => {
      await mkdir(join(storage, id), { recursive: true })
      await writeFile(join(storage, id, 'workspace.json'), JSON.stringify(value))
    }
    try {
      await fixture('folder', { folder: pathToFileURL(project).href })
      expect(await discoverCursorWorkspaces(storage)).toEqual([await realpath(project)])
      const config = join(root, 'project.code-workspace')
      await writeFile(config, JSON.stringify({ folders: [{ path: 'project with spaces' }] }))
      await fixture('multi', { workspace: pathToFileURL(config).href })
      const before = await discoverCursorWorkspaces(storage)
      expect(before).toHaveLength(1)
      await mkdir(join(root, 'oversized-only'))
      await runScenarios([
        { name: 'remote URI', value: { folder: 'vscode-remote://ssh-remote/server/project' } },
        { name: 'remote file host', value: { folder: 'file://untrusted/share/project' } },
        { name: 'missing directory', value: { folder: pathToFileURL(join(root, 'missing')).href } },
        { name: 'file as directory', value: { folder: pathToFileURL(config).href } },
        { name: 'oversized metadata', value: { folder: pathToFileURL(join(root, 'oversized-only')).href, extra: 'x'.repeat(65536) } },
      ].map(({ name, value }, i) => ({ name, run: async () => {
        await fixture(`invalid-${i}`, value)
        expect(await discoverCursorWorkspaces(storage)).toEqual(before)
      } })))
      const outside = join(root, 'outside')
      await mkdir(outside)
      await writeFile(join(outside, 'workspace.json'), JSON.stringify({ folder: pathToFileURL(root).href }))
      await symlink(outside, join(storage, 'linked'))
      await mkdir(join(storage, 'linked-file'))
      await symlink(join(outside, 'workspace.json'), join(storage, 'linked-file', 'workspace.json'))
      expect(await discoverCursorWorkspaces(storage)).toEqual(before)
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})
