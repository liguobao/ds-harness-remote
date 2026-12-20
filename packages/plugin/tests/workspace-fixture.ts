import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { onTestFinished } from 'vitest'

/** Containment fixtures must not inherit the separately authorized /tmp read scope. */
export async function createWorkspaceFixture(prefix: string): Promise<string> {
  const home = await realpath(homedir())
  if (process.platform !== 'win32') {
    for (const temporaryRoot of ['/tmp', '/private/tmp']) {
      const path = relative(temporaryRoot, home)
      if (path !== '..' && !path.startsWith('../') && !isAbsolute(path)) {
        throw new Error('Workspace containment tests require a home directory outside the temporary read roots.')
      }
    }
  }
  const directory = await mkdtemp(join(home, prefix))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  return directory
}
