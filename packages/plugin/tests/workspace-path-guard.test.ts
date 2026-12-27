import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertAllowedWorkspacePath,
  DENIED_WORKSPACE_PATH_MESSAGE,
  inspectWorkspacePath,
  INVALID_WORKSPACE_PATH_MESSAGE,
  isDisallowedWorkspacePath,
} from '../src/workspace-path-guard.js'

describe('workspace-path-guard', () => {
  it('scopes a verified home exception to the exact path and keeps storage and system protections', async () => {
    const home = '/home/fixture'
    const options = { platform: 'linux' as const, homedir: () => home, existingUserHome: home,
      resolveRealpath: async (path: string) => path === '/alias' ? home : path }
    expect(await inspectWorkspacePath(home, { ...options, env: {} })).toEqual({ allowed: true })
    await runScenarios([
      { path: '/alias', env: {}, reason: 'home' },
      { path: '/home', env: {}, reason: 'home' },
      { path: home, env: { DSH_HOME: home }, reason: 'dsh-home' },
      { path: home, env: { DSH_REMOTE_STORAGE_HOME: home }, reason: 'dsh-home' },
      { path: home + '/.dsh', env: {}, reason: 'dsh-home' },
      { path: '/etc', env: {}, reason: 'system' },
    ].map(({ path, env, reason }) => ({ name: path + Object.keys(env).join(), run: async () => {
      expect(await inspectWorkspacePath(path, { ...options, env })).toMatchObject({ allowed: false, reason })
    } })))
  })

  it('enforces POSIX home, DSH_HOME, root, and system directory rules across linux and darwin', async () => {
    const posixHome = '/home/alice'
    const darwinHome = '/Users/alice'
    const posixEnv = { HOME: posixHome, DSH_HOME: '/srv/dsh-state/custom-dsh' }
    const darwinEnv = { HOME: darwinHome, DSH_HOME: '/Users/alice/Library/Application Support/dsh' }

    await runScenarios([
      // Invalid syntax / root paths
      ...['', '   ', 'relative/project', './repo', '/bad\0path', '/', '///'].map(path => ({
        name: `posix invalid: ${JSON.stringify(path)}`,
        run: async () => {
          await expect(assertAllowedWorkspacePath(path, {
            platform: 'linux',
            homedir: () => posixHome,
            env: posixEnv,
            resolveRealpath: async p => p,
          })).rejects.toMatchObject({ code: 'INVALID_MESSAGE', message: INVALID_WORKSPACE_PATH_MESSAGE })
        },
      })),
      // Disallowed POSIX home & home-parent & DSH_HOME & system directories
      ...[
        { label: 'linux homedir', path: posixHome, platform: 'linux' as const },
        { label: 'linux homedir trailing slash', path: `${posixHome}/`, platform: 'linux' as const },
        { label: 'linux /home parent', path: '/home', platform: 'linux' as const },
        { label: 'linux ~/.dsh', path: `${posixHome}/.dsh`, platform: 'linux' as const },
        { label: 'linux ~/.dsh/skills', path: `${posixHome}/.dsh/skills`, platform: 'linux' as const },
        { label: 'linux custom DSH_HOME', path: posixEnv.DSH_HOME, platform: 'linux' as const },
        { label: 'linux custom DSH_HOME child', path: `${posixEnv.DSH_HOME}/storages/workspace.json`, platform: 'linux' as const },
        { label: 'linux /etc', path: '/etc', platform: 'linux' as const },
        { label: 'linux /etc/nginx', path: '/etc/nginx', platform: 'linux' as const },
        { label: 'linux /usr/local', path: '/usr/local', platform: 'linux' as const },
        { label: 'linux /bin', path: '/bin', platform: 'linux' as const },
        { label: 'linux /sbin', path: '/sbin', platform: 'linux' as const },
        { label: 'linux /lib', path: '/lib', platform: 'linux' as const },
        { label: 'linux /lib64', path: '/lib64', platform: 'linux' as const },
        { label: 'linux /boot', path: '/boot', platform: 'linux' as const },
        { label: 'linux /dev', path: '/dev', platform: 'linux' as const },
        { label: 'linux /proc', path: '/proc', platform: 'linux' as const },
        { label: 'linux /sys', path: '/sys', platform: 'linux' as const },
        { label: 'linux /run', path: '/run', platform: 'linux' as const },
        { label: 'linux /var exact', path: '/var', platform: 'linux' as const },
        { label: 'linux /opt exact', path: '/opt', platform: 'linux' as const },
        { label: 'linux /srv exact', path: '/srv', platform: 'linux' as const },
        { label: 'linux /root exact', path: '/root', platform: 'linux' as const },
        { label: 'linux /mnt exact', path: '/mnt', platform: 'linux' as const },
        { label: 'linux /media exact', path: '/media', platform: 'linux' as const },
        { label: 'darwin homedir case-insensitive', path: '/users/ALICE/', platform: 'darwin' as const },
        { label: 'darwin /Users parent', path: '/Users', platform: 'darwin' as const },
        { label: 'darwin /private/etc', path: '/private/etc', platform: 'darwin' as const },
        { label: 'darwin /System', path: '/System', platform: 'darwin' as const },
        { label: 'darwin /System/Library', path: '/System/Library', platform: 'darwin' as const },
        { label: 'darwin /Library', path: '/Library', platform: 'darwin' as const },
        { label: 'darwin /Library/Preferences', path: '/Library/Preferences', platform: 'darwin' as const },
        { label: 'darwin /private exact', path: '/private', platform: 'darwin' as const },
        { label: 'darwin /private/var exact', path: '/private/var', platform: 'darwin' as const },
        { label: 'darwin /Volumes exact', path: '/Volumes', platform: 'darwin' as const },
        { label: 'darwin /Applications exact', path: '/Applications', platform: 'darwin' as const },
      ].map(({ label, path, platform }) => ({
        name: `posix denied: ${label}`,
        run: async () => {
          const home = platform === 'darwin' ? darwinHome : posixHome
          const env = platform === 'darwin' ? darwinEnv : posixEnv
          await expect(assertAllowedWorkspacePath(path, {
            platform,
            homedir: () => home,
            env,
            resolveRealpath: async p => p,
          })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', message: DENIED_WORKSPACE_PATH_MESSAGE })
          expect(await isDisallowedWorkspacePath(path, {
            platform,
            homedir: () => home,
            env,
            resolveRealpath: async p => p,
          })).toBe(true)
        },
      })),
      // Allowed POSIX project, container, and temp paths
      ...[
        { label: 'project under $HOME', path: `${posixHome}/projects/repo`, platform: 'linux' as const },
        { label: 'container dsh workspace', path: '/var/lib/dsh/workspace/ds-harness-remote', platform: 'linux' as const },
        { label: 'container srv workspace', path: '/srv/dsh-workspace', platform: 'linux' as const },
        { label: 'container local workspace', path: '/var/lib/dsh/local', platform: 'linux' as const },
        { label: 'opt app subdir', path: '/opt/my-app', platform: 'linux' as const },
        { label: 'darwin /var/folders temp', path: '/var/folders/xx/yy/T/dsh-test', platform: 'darwin' as const },
        { label: 'darwin /private/var/folders temp', path: '/private/var/folders/xx/yy/T/dsh-test', platform: 'darwin' as const },
        { label: 'preserved trailing space', path: `${posixHome}/projects/admin `, platform: 'linux' as const },
      ].map(({ label, path, platform }) => ({
        name: `posix allowed: ${label}`,
        run: async () => {
          const home = platform === 'darwin' ? darwinHome : posixHome
          const env = platform === 'darwin' ? darwinEnv : posixEnv
          await expect(assertAllowedWorkspacePath(path, {
            platform,
            homedir: () => home,
            env,
            resolveRealpath: async p => p,
          })).resolves.toBe(path)
        },
      })),
    ])
  })

  it('enforces Windows drive, UNC, %USERPROFILE%, DSH_HOME, and system directory rules', async () => {
    const winHome = 'C:\\Users\\Alice'
    const winEnv = {
      USERPROFILE: winHome,
      HOMEDRIVE: 'C:',
      HOMEPATH: '\\Users\\Alice',
      SystemDrive: 'C:',
      SystemRoot: 'C:\\Windows',
      WINDIR: 'C:\\Windows',
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      ProgramW6432: 'C:\\Program Files',
      ProgramData: 'C:\\ProgramData',
      APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      DSH_HOME: 'D:\\dsh-state\\custom',
    }
    const opts = { platform: 'win32' as const, homedir: () => winHome, env: winEnv }

    await runScenarios([
      ...['', '  ', 'C:', '\\Windows', 'relative\\repo', '\\\\server', '\\\\server\\', 'C:\\bad\0path',
        'C:\\', 'C:/', '\\\\server\\share', '\\\\server\\share\\', '\\\\?\\C:\\', '\\\\?\\UNC\\server\\share'].map(path => ({
        name: `win32 invalid: ${JSON.stringify(path)}`,
        run: async () => {
          await expect(assertAllowedWorkspacePath(path, opts))
            .rejects.toMatchObject({ code: 'INVALID_MESSAGE', message: INVALID_WORKSPACE_PATH_MESSAGE })
        },
      })),
      ...[
        { label: '%USERPROFILE%', path: winHome },
        { label: 'lowercase + forward slash home', path: 'c:/users/alice/' },
        { label: 'extended prefix home', path: '\\\\?\\C:\\Users\\Alice' },
        { label: 'C:\\Users parent', path: 'C:\\Users' },
        { label: 'default .dsh', path: 'C:\\Users\\Alice\\.dsh' },
        { label: 'default .dsh\\skills', path: 'C:\\Users\\Alice\\.dsh\\skills' },
        { label: 'custom DSH_HOME', path: 'D:\\dsh-state\\custom' },
        { label: 'custom DSH_HOME child', path: 'd:/dsh-state/custom/storages' },
        { label: 'C:\\Windows', path: 'C:\\Windows' },
        { label: 'C:\\Windows\\System32', path: 'c:\\windows\\system32' },
        { label: 'C:\\Program Files', path: 'C:\\Program Files' },
        { label: 'C:\\Program Files (x86)\\Foo', path: 'C:\\Program Files (x86)\\Foo' },
        { label: 'C:\\ProgramData\\Bar', path: 'C:\\ProgramData\\Bar' },
        { label: '%APPDATA% exact', path: 'C:\\Users\\Alice\\AppData\\Roaming' },
        { label: '%LOCALAPPDATA% exact', path: 'C:\\Users\\Alice\\AppData\\Local' },
        {
          label: 'symlink resolving to %USERPROFILE%',
          path: 'D:\\links\\home-link',
          resolveRealpath: async (p: string) => p.toLowerCase() === 'd:\\links\\home-link' ? winHome : p,
        },
        {
          label: 'non-existent child under symlink to DSH_HOME',
          path: 'D:\\links\\dsh-link\\new-sub',
          resolveRealpath: async (p: string) => {
            if (p.toLowerCase() === 'd:\\links\\dsh-link') return winEnv.DSH_HOME
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
          },
        },
      ].map(({ label, path, resolveRealpath }) => ({
        name: `win32 denied: ${label}`,
        run: async () => {
          await expect(assertAllowedWorkspacePath(path, { ...opts, ...(resolveRealpath ? { resolveRealpath } : {}) }))
            .rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', message: DENIED_WORKSPACE_PATH_MESSAGE })
        },
      })),
      ...[
        'C:\\Users\\Alice\\projects\\repo',
        'C:\\Users\\Alice\\AppData\\Local\\Temp\\dsh-test',
        'D:\\work\\repo',
        '\\\\server\\share\\projects\\repo',
      ].map(path => ({
        name: `win32 allowed: ${path}`,
        run: async () => {
          await expect(assertAllowedWorkspacePath(path, opts)).resolves.toBe(path)
        },
      })),
    ])
  })

  it('resolves real filesystem symlinks and temp paths without leaking Host paths in errors', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-ws-guard-'))
    const realHome = await realpath(homedir())
    const customDsh = join(root, 'dsh-home')
    const remoteStorage = join(root, 'remote-storage')
    const projectDir = join(root, 'project')
    const homeLink = join(root, 'home-link')
    const dshLink = join(root, 'dsh-link')
    const remoteStorageLink = join(root, 'remote-storage-link')
    const projectLink = join(root, 'project-link')
    await mkdir(customDsh, { recursive: true })
    await mkdir(remoteStorage, { recursive: true })
    await mkdir(projectDir, { recursive: true })
    await symlink(realHome, homeLink, 'dir')
    await symlink(customDsh, dshLink, 'dir')
    await symlink(remoteStorage, remoteStorageLink, 'dir')
    await symlink(projectDir, projectLink, 'dir')

    const env = { ...process.env, DSH_HOME: customDsh, DSH_REMOTE_STORAGE_HOME: remoteStorage }
    try {
      await expect(assertAllowedWorkspacePath(projectDir, { env })).resolves.toBe(projectDir)
      await expect(assertAllowedWorkspacePath(projectLink, { env })).resolves.toBe(projectLink)
      await expect(inspectWorkspacePath(homeLink, { env })).resolves.toEqual({
        allowed: false,
        kind: 'disallowed',
        reason: 'home',
      })
      await expect(inspectWorkspacePath(dshLink, { env })).resolves.toEqual({
        allowed: false,
        kind: 'disallowed',
        reason: 'dsh-home',
      })
      await expect(inspectWorkspacePath(join(dshLink, 'missing', 'nested'), { env })).resolves.toEqual({
        allowed: false,
        kind: 'disallowed',
        reason: 'dsh-home',
      })
      await expect(inspectWorkspacePath(join(remoteStorageLink, 'ds-harness-remote'), { env })).resolves.toEqual({
        allowed: false,
        kind: 'disallowed',
        reason: 'dsh-home',
      })
      try {
        await assertAllowedWorkspacePath(homeLink, { env })
        throw new Error('Expected homeLink rejection')
      } catch (error) {
        const message = (error as Error).message
        expect(message).toBe(DENIED_WORKSPACE_PATH_MESSAGE)
        expect(message).not.toContain(realHome)
        expect(message).not.toContain(root)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('denies uncreated DSH_HOME and ~/.dsh under symlinked ancestors via both symlink and canonical paths', async () => {
    const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    const mockedResolveRealpath = async (p: string): Promise<string> => {
      if (p === '/home') return '/mnt/home'
      if (p === '/home/alice') return '/mnt/home/alice'
      if (p === '/var') return '/private/var'
      if (p === '/var/dsh-state') return '/private/var/dsh-state'
      if (p.startsWith('/home/alice/.dsh') || p.startsWith('/var/dsh-state/custom')
        || p.startsWith('/mnt/home/alice/.dsh') || p.startsWith('/private/var/dsh-state/custom')) {
        throw enoent()
      }
      return p
    }
    const mockedOptions = {
      platform: 'linux' as const,
      homedir: () => '/home/alice',
      env: { HOME: '/home/alice', DSH_HOME: '/var/dsh-state/custom' },
      resolveRealpath: mockedResolveRealpath,
    }
    await runScenarios([
      '/home/alice/.dsh',
      '/home/alice/.dsh/skills',
      '/mnt/home/alice/.dsh',
      '/mnt/home/alice/.dsh/skills',
      '/var/dsh-state/custom',
      '/var/dsh-state/custom/sub',
      '/private/var/dsh-state/custom',
      '/private/var/dsh-state/custom/sub',
    ].map(candidate => ({
      name: `mocked symlinked ancestor denied: ${candidate}`,
      run: async () => {
        await expect(assertAllowedWorkspacePath(candidate, mockedOptions))
          .rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', message: DENIED_WORKSPACE_PATH_MESSAGE })
      },
    })))

    const root = await mkdtemp(join(tmpdir(), 'dsh-ws-uncreated-'))
    try {
      const realParent = join(root, 'real-base')
      await mkdir(realParent, { recursive: true })
      const realBase = await realpath(realParent)
      const aliasBase = join(root, 'alias-base')
      await symlink(realBase, aliasBase, 'dir')
      await mkdir(join(realBase, 'alice'), { recursive: true })

      const aliasHome = join(aliasBase, 'alice')
      const uncreatedDshHome = join(aliasBase, 'uncreated-dsh')
      const fsOptions = {
        homedir: () => aliasHome,
        env: { ...process.env, HOME: aliasHome, DSH_HOME: uncreatedDshHome },
      }

      for (const candidate of [
        uncreatedDshHome,
        join(uncreatedDshHome, 'child'),
        join(aliasHome, '.dsh'),
        join(aliasHome, '.dsh', 'skills'),
        join(realBase, 'uncreated-dsh'),
        join(realBase, 'uncreated-dsh', 'child'),
        join(realBase, 'alice', '.dsh'),
        join(realBase, 'alice', '.dsh', 'skills'),
      ]) {
        await expect(inspectWorkspacePath(candidate, fsOptions)).resolves.toEqual({
          allowed: false,
          kind: 'disallowed',
          reason: 'dsh-home',
        })
        await expect(assertAllowedWorkspacePath(candidate, fsOptions))
          .rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', message: DENIED_WORKSPACE_PATH_MESSAGE })
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
