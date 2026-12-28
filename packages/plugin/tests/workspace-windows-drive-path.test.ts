import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, parse } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { CodexWorkspaceBridge } from '../src/codex-workspace-bridge.js'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'
import { ordinaryUserFile, userFileReadRoot } from '../src/workspace-file-policy.js'

const winOptions = {
  platform: 'win32' as const,
  homedir: () => 'C:\\Users\\alice',
  env: {
    SystemDrive: 'C:',
    SystemRoot: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\alice',
    HOMEDRIVE: 'C:',
  },
}

describe('Windows multi-drive userFileReadRoot and ordinaryUserFile policy', () => {
  it('returns the secondary data drive root on Windows while keeping system/home drives scoped to homedir', async () => {
    await runScenarios([
      {
        name: 'secondary drive with backslashes',
        run: () => {
          expect(userFileReadRoot('D:\\videos\\preview.png', 'D:\\dev\\project', 'D:\\dev\\project', winOptions))
            .toBe('D:\\')
        },
      },
      {
        name: 'secondary drive with forward slashes and lowercase letter',
        run: () => {
          expect(userFileReadRoot('d:/videos/preview.png', 'D:\\dev\\project', 'D:\\dev\\project', winOptions))
            .toBe('D:\\')
        },
      },
      {
        name: 'other non-system drive when workspace is on C:',
        run: () => {
          expect(userFileReadRoot('E:\\media\\frame.png', 'C:\\Users\\alice\\project', 'C:\\Users\\alice\\project', winOptions))
            .toBe('E:\\')
        },
      },
      {
        name: 'file inside home drive stays anchored at homedir',
        run: () => {
          expect(userFileReadRoot('C:\\Users\\alice\\Downloads\\a.png', 'D:\\dev\\project', 'D:\\dev\\project', winOptions))
            .toBe('C:\\Users\\alice')
          expect(userFileReadRoot('C:\\Windows\\win.ini', 'D:\\dev\\project', 'D:\\dev\\project', winOptions))
            .toBe('C:\\Users\\alice')
          expect(userFileReadRoot('C:\\Users\\bob\\secret.txt', 'D:\\dev\\project', 'D:\\dev\\project', winOptions))
            .toBe('C:\\Users\\alice')
        },
      },
      {
        name: 'custom USERPROFILE on D: keeps D: anchored at homedir while allowing E:',
        run: () => {
          const customHome = {
            platform: 'win32' as const,
            homedir: () => 'D:\\Users\\alice',
            env: { SystemDrive: 'C:', USERPROFILE: 'D:\\Users\\alice', HOMEDRIVE: 'D:' },
          }
          expect(userFileReadRoot('D:\\Users\\bob\\secret.txt', 'E:\\work', 'E:\\work', customHome))
            .toBe('D:\\Users\\alice')
          expect(userFileReadRoot('E:\\media\\shot.png', 'D:\\Users\\alice\\proj', 'D:\\Users\\alice\\proj', customHome))
            .toBe('E:\\')
        },
      },
      {
        name: 'in-workspace, UNC, ADS, and parent-traversal paths return undefined',
        run: () => {
          expect(userFileReadRoot('D:\\dev\\project\\a.png', 'D:\\dev\\project', 'D:\\dev\\project', winOptions))
            .toBeUndefined()
          expect(userFileReadRoot('\\\\server\\share\\a.png', 'D:\\dev\\project', 'D:\\dev\\project', winOptions))
            .toBeUndefined()
          expect(userFileReadRoot('D:\\videos\\a.png:secret', 'D:\\dev\\project', 'D:\\dev\\project', winOptions))
            .toBeUndefined()
          expect(userFileReadRoot('D:\\videos\\..\\secret.txt', 'D:\\dev\\project', 'D:\\dev\\project', winOptions))
            .toBeUndefined()
        },
      },
    ])
  })

  it('rejects Windows system, program, metadata, dotfile, credential, and forward-slash protected paths', async () => {
    const allowed = [
      'D:\\videos\\work\\cmp_grid.png',
      'D:/videos/work/cmp_grid.png',
      'C:\\Users\\alice\\Downloads\\photo.png',
      'C:/Users/alice/Downloads/photo.png',
      'D:\\dev\\app\\src\\Users\\avatar.png',
      'D:\\dev\\app\\routes\\$id\\preview.png',
    ]
    for (const file of allowed) {
      expect(ordinaryUserFile(file, winOptions), file).toBe(true)
    }

    const denied = [
      'D:\\Program Files\\DSH\\resources\\app.asar',
      'D:/Program Files/DSH/resources/app.asar',
      'D:\\Program Files.\\DSH\\app.asar',
      'D:\\Program Files (x86)\\tool\\config.ini',
      'D:\\ProgramData\\vendor\\secret.txt',
      'D:\\Windows\\System32\\drivers\\etc\\hosts',
      'D:\\Users\\bob\\secret.txt',
      'D:\\$RECYCLE.BIN\\deleted.png',
      'D:\\$WinREAgent\\scratch.log',
      'D:\\System Volume Information\\tracking.log',
      'D:\\WindowsApps\\app\\data.bin',
      'D:\\Recovery\\WindowsRE\\winre.wim',
      'D:\\PerfLogs\\trace.etl',
      'D:\\MSOCache\\file.cab',
      'D:\\Config.Msi\\a.rbf',
      'D:\\pagefile.sys',
      'D:\\hiberfil.sys',
      'D:\\swapfile.sys',
      'D:\\videos\\.env',
      'D:/videos/.git/config',
      'D:\\videos\\AppData\\token.txt',
      'D:/Users/alice/AppData/Local/Temp/x.png',
      'C:/Users/alice/.ssh/id_rsa',
      'D:\\certs\\server.pem',
      'D:\\certs\\server.pem.',
      'D:\\auth\\credentials.json',
    ]
    for (const file of denied) {
      expect(ordinaryUserFile(file, winOptions), file).toBe(false)
    }
  })

  it('preserves POSIX behavior unchanged', () => {
    const posixOptions = {
      platform: 'darwin' as const,
      homedir: () => '/Users/alice',
      env: {},
    }
    expect(userFileReadRoot('/Users/alice/Downloads/a.png', '/Users/alice/dev', '/Users/alice/dev', posixOptions))
      .toBe('/Users/alice')
    expect(userFileReadRoot('/mnt/data/chart.png', '/Users/alice/dev', '/Users/alice/dev', posixOptions))
      .toBe('/mnt/data')
    expect(userFileReadRoot('/Volumes/SSD/a.png', '/Users/alice/dev', '/Users/alice/dev', posixOptions))
      .toBe('/Users/alice')
  })
})

const cleanupDirs: string[] = []
afterEach(async () => {
  await Promise.all(cleanupDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function findSecondaryWindowsDrive(): string | undefined {
  if (process.platform !== 'win32') return undefined
  const cwdDrive = parse(process.cwd()).root.toUpperCase()
  const homeDrive = parse(homedir()).root.toUpperCase()
  const sysDrive = `${(process.env.SystemDrive ?? 'C:').trim().toUpperCase()}\\`
  if (/^[A-Z]:\\$/.test(cwdDrive) && cwdDrive !== homeDrive && cwdDrive !== sysDrive) {
    return cwdDrive
  }
  return undefined
}

describe('Windows secondary-drive end-to-end containment', () => {
  const secondaryDrive = findSecondaryWindowsDrive()

  it.skipIf(secondaryDrive === undefined)('allows single-file reads on a non-system data drive while keeping list, symlinks, and protected paths denied', async () => {
    const drive = secondaryDrive!
    const base = await mkdtemp(join(drive, 'dsh-remote-drive-test-'))
    cleanupDirs.push(base)
    const workspace = join(base, 'workspace')
    const externalDir = join(base, 'external')
    await mkdir(workspace, { recursive: true })
    await mkdir(externalDir, { recursive: true })
    const imageFile = join(externalDir, 'preview.png')
    const dotFile = join(externalDir, '.env')
    const keyFile = join(externalDir, 'secret.pem')
    const linkDir = join(base, 'link-dir')
    await writeFile(imageFile, 'png-bytes')
    await writeFile(dotFile, 'SECRET=1')
    await writeFile(keyFile, 'PRIVATE KEY')
    await symlink(externalDir, linkDir, 'junction')

    const dispatch = vi.fn<LocalTypertGateway['dispatch']>(async (endpoint, payload) => {
      const args = (payload as { args: { path?: string; location?: { path: string } } }).args
      const filePath = args.location?.path ?? args.path!
      const data = await readFile(filePath)
      const file = { absolutePath: filePath, version: '1', bytes: data.length }
      return {
        ok: true,
        value: endpoint === 'workspaceFiles/readBytes' ? { ...file, data, offset: 0, eof: true } : file,
      }
    })
    const host: LocalTypertGateway = {
      invoke: async () => undefined,
      dispatch,
      open: async () => (async function* () { return })(),
      failure: () => ({ code: 'internal', message: 'Request failed.', details: {} }),
      supportsCarrier: true,
    }
    const bridge = new HarnessRemoteBridge(
      host,
      vi.fn(async () => undefined),
      undefined,
      '0.4.0-rc.1',
      undefined,
      undefined,
      async id => (id === 's1' ? workspace : undefined),
    )
    const codex = new CodexWorkspaceBridge(async () => workspace, () => false, undefined, undefined, id => id === 'one')
    const signal = AbortSignal.timeout(5_000)

    const forwardSlashImage = imageFile.replaceAll('\\', '/')
    await expect(bridge.call({
      endpoint: 'workspaceFiles/readBytes',
      payload: { args: { workspaceFileScopeId: 's1', path: forwardSlashImage } },
    })).resolves.toMatchObject({ ok: true, value: { absolutePath: imageFile } })

    await expect(codex.call(
      'workspaceFiles/readBytes',
      { args: { workspaceFileScopeId: 'codex:one', path: forwardSlashImage } },
      signal,
    )).resolves.toMatchObject({ ok: true, value: { absolutePath: imageFile, bytes: 9 } })

    // Directory listing outside workspace remains denied.
    await expect(bridge.call({
      endpoint: 'workspaceFiles/list',
      payload: { args: { workspaceFileScopeId: 's1', path: externalDir } },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })

    // Protected files, symlinks, and system-drive paths outside homedir remain denied.
    await expect(bridge.call({
      endpoint: 'workspaceFiles/readBytes',
      payload: { args: { workspaceFileScopeId: 's1', path: dotFile } },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
    await expect(bridge.call({
      endpoint: 'workspaceFiles/readBytes',
      payload: { args: { workspaceFileScopeId: 's1', path: keyFile } },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
    await expect(bridge.call({
      endpoint: 'workspaceFiles/readBytes',
      payload: { args: { workspaceFileScopeId: 's1', path: join(linkDir, 'preview.png') } },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'symlink' } })
    await expect(bridge.call({
      endpoint: 'workspaceFiles/readBytes',
      payload: { args: { workspaceFileScopeId: 's1', path: 'C:\\Windows\\win.ini' } },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
    await expect(bridge.call({
      endpoint: 'workspaceFiles/readBytes',
      payload: { args: { workspaceFileScopeId: 's1', path: `${drive}Program Files\\missing.txt` } },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
  })
})
