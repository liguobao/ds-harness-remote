import { mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createHostChildDirectory } from '../src/remote-directory-browser.js'
import { DENIED_WORKSPACE_PATH_MESSAGE } from '../src/workspace-path-guard.js'

describe('Host child directory creation', () => {
  it('creates a child under a real parent and returns its canonical target', async () => {
    const root = await mkdtemp(join(tmpdir(), 'host-child-directory-'))
    try {
      const parent = join(root, 'parent')
      await mkdir(parent)
      const canonicalParent = await realpath(parent)
      const created = await createHostChildDirectory(parent, 'child')
      expect(created).toBe(join(canonicalParent, 'child'))
      expect((await stat(created)).isDirectory()).toBe(true)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('rejects a protected target before creating anything', async () => {
    const root = await mkdtemp(join(tmpdir(), 'host-child-protected-'))
    const protectedParent = join(root, 'protected-workspace')
    const previousDshHome = process.env.DSH_HOME
    await mkdir(protectedParent)
    process.env.DSH_HOME = protectedParent
    try {
      await expect(createHostChildDirectory(protectedParent, 'child'))
        .rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', message: DENIED_WORKSPACE_PATH_MESSAGE })
      await expect(stat(join(await realpath(protectedParent), 'child'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      if (previousDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousDshHome
      await rm(root, { recursive: true, force: true })
    }
  })
})
