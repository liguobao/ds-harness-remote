import { execFile, spawn } from 'node:child_process'
import { link, mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ServerCredentialStore, assertRefreshQueueIdle, atomicWritePrivate, defaultCredentialCoordination } from '../src/server-credentials.js'

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, link: vi.fn(actual.link), open: vi.fn(actual.open) }
})

const directories: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'dsh-refresh-lock-'))
  directories.push(path)
  return path
}

const marker = 'DSH_REFRESH_LOCK_V2\n'
const lockPath = (directory: string) => join(directory, 'server-credentials.json.refresh-lock')
const holderPath = (directory: string, pid: number, suffix: string) => `${lockPath(directory)}.holder-${pid}-${suffix}`

describe('credential refresh process lock', () => {
  it('keeps the previous credential generation if flushing the replacement fails', async () => {
    const dir = await directory()
    const path = join(dir, 'generation.json')
    await atomicWritePrivate(path, 'previous')
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const file = await actual.open(...args)
      vi.spyOn(file, 'sync').mockRejectedValueOnce(new Error('flush failed'))
      return file
    })
    await expect(atomicWritePrivate(path, 'next')).rejects.toThrow('flush failed')
    expect(await readFile(path, 'utf8')).toBe('previous')
    expect(await readdir(dir)).toEqual(['generation.json'])
  })

  it('preserves a previous generation across storage migration without adding files to v1 role directories', async () => {
    const home = await directory()
    const scope = '0123456789abcdef01234567'
    const hostDir = join(home, 'remote', 'servers', scope, 'host')
    await mkdir(hostDir, { recursive: true })
    const oldPath = join(hostDir, 'authorization-generation.json')
    await writeFile(oldPath, JSON.stringify('previous-generation'), { mode: 0o600 })
    const store = new ServerCredentialStore(hostDir)
    expect(await store.authorizationGeneration()).toBe('previous-generation')
    await store.clear()
    const generation = await store.authorizationGeneration()
    expect(generation).toEqual(expect.any(String))
    expect(generation).not.toBe('previous-generation')
    expect(await readdir(hostDir)).toEqual(['server-credentials.json.refresh-lock'])
    const renamed = join(home, 'ds-harness-remote', 'servers', scope)
    expect(await new ServerCredentialStore(join(renamed, 'host')).authorizationGeneration()).toBe(generation)
    expect(await new ServerCredentialStore(join(renamed, 'client')).authorizationGeneration()).toBeUndefined()
  })

  it('allows only one process to consume the same expired credential', async () => {
    const path = await directory()
    const entry = join(path, 'store.mjs')
    await build({
      entryPoints: [fileURLToPath(new URL('../src/server-credentials.ts', import.meta.url))],
      outfile: entry, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent',
    })
    const store = new ServerCredentialStore(path)
    await store.save({
      serverUrl: 'https://example.com', deviceId: 'test-host', authorizationMethod: 'owned_device',
      accessToken: 'expired-test-access-value', accessTokenExpiresAt: 1,
      refreshToken: 'initial-test-refresh-value', refreshTokenExpiresAt: Date.now() + 60_000,
    })
    const worker = join(path, 'worker.mjs')
    await writeFile(worker, `
      import { ServerCredentialStore } from ${JSON.stringify(pathToFileURL(entry).href)};
      const store = new ServerCredentialStore(process.argv[2]);
      await store.withRefreshLock(async () => {
        const stored = await store.load('https://example.com', 'test-host');
        if (stored.accessTokenExpiresAt > Date.now()) { process.stdout.write('cached'); return; }
        await new Promise(resolve => setTimeout(resolve, 150));
        await store.save({ ...stored, accessToken: 'rotated-test-access-value',
          refreshToken: 'rotated-test-refresh-value', accessTokenExpiresAt: Date.now() + 60_000 });
        process.stdout.write('refreshed');
      });
    `)
    const run = promisify(execFile)
    const results = await Promise.all([run(process.execPath, [worker, path]), run(process.execPath, [worker, path])])
    expect(results.map(result => result.stdout).sort()).toEqual(['cached', 'refreshed'])
    expect(await readFile(lockPath(path), 'utf8')).toBe(marker)
    expect((await readdir(path)).filter(name => name.includes('.refresh-lock.holder-'))).toEqual([])
  })

  it('waits for a legacy file lock without taking it over', async () => {
    const path = await directory()
    const lock = lockPath(path)
    const legacy = '123 00000000-0000-7000-8000-000000000000\n'
    await writeFile(lock, legacy)
    vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(16_000)
    const operation = vi.fn()
    await expect(new ServerCredentialStore(path).withRefreshLock(operation)).rejects.toMatchObject({ code: 'SERVER_CREDENTIALS_BUSY' })
    expect(operation).not.toHaveBeenCalled()
    await expect(readFile(lock, 'utf8')).resolves.toBe(legacy)
  })

  it.each(['EEXIST', 'EPERM', 'EACCES'])('reports a directory lock when link returns %s', async code => {
    const path = await directory()
    const lock = lockPath(path)
    await mkdir(lock)
    await writeFile(join(lock, 'legacy-owner'), 'keep')
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error('occupied lock'), { code }))
    const operation = vi.fn()
    const expected = { code: 'SERVER_CREDENTIALS_LOCK_DIRECTORY', message: expect.stringContaining('Stop all Harness instances') }
    await expect(new ServerCredentialStore(path).withRefreshLock(operation)).rejects.toMatchObject(expected)
    await expect(assertRefreshQueueIdle(path)).rejects.toMatchObject(expected)
    expect(operation).not.toHaveBeenCalled()
    await expect(readdir(lock)).resolves.toEqual(['legacy-owner'])
  })

  it.each(['EPERM', 'EACCES'])('treats %s on existing queue markers as contention instead of unsupported hard links', async code => {
    const root = await directory()
    const home = join(root, 'home')
    const hostDir = join(home, 'ds-harness-remote', 'servers', '0123456789abcdef01234567', 'host')
    const gate = join(home, '.ds-harness-remote-migration', 'credential-refresh-gate')
    await mkdir(hostDir, { recursive: true })
    await mkdir(join(home, '.ds-harness-remote-migration'), { recursive: true })
    await writeFile(gate, marker)
    await writeFile(lockPath(hostDir), marker)

    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(link).mockImplementation(async (existingPath, newPath) => {
      const target = String(newPath)
      if (target === gate || target === lockPath(hostDir)) {
        throw Object.assign(new Error('existing marker target denied'), { code })
      }
      return actual.link(existingPath, newPath)
    })

    const operation = vi.fn(async () => 'refreshed')
    await expect(new ServerCredentialStore(hostDir).withRefreshLock(operation)).resolves.toBe('refreshed')
    expect(operation).toHaveBeenCalledOnce()
  })

  it.each(['EPERM', 'EACCES'])('reports unsupported hard links when %s occurs on a missing lock target', async code => {
    const path = await directory()
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error('hard links blocked'), { code }))
    const operation = vi.fn()
    await expect(new ServerCredentialStore(path).withRefreshLock(operation)).rejects.toMatchObject({
      code: 'SERVER_CREDENTIALS_LOCK_UNSUPPORTED',
      message: expect.stringContaining('hard link'),
    })
    expect(operation).not.toHaveBeenCalled()
  })

  it.each(['EPERM', 'EACCES'])('serializes Android refreshes when every hard link fails with %s', async code => {
    const path = await directory()
    vi.spyOn(process, 'platform', 'get').mockReturnValue('android')
    vi.mocked(link).mockRejectedValue(Object.assign(new Error('link denied'), { code }))
    let active = 0
    let peak = 0
    try {
      await Promise.all(Array.from({ length: 8 }, () => new ServerCredentialStore(path).withRefreshLock(async () => {
        peak = Math.max(peak, ++active)
        await new Promise(resolve => setTimeout(resolve, 5))
        active--
      })))
      expect(peak).toBe(1)
      expect(await readdir(path)).toEqual(['server-credentials.json.refresh-lock'])
      expect(await readFile(lockPath(path), 'utf8')).toBe(marker)
      if (process.getuid) expect((await stat(lockPath(path))).mode & 0o777).toBe(0o600)
    } finally {
      vi.mocked(link).mockImplementation((await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).link)
    }
  })

  it('waits for an Android holder still publishing its intent', async () => {
    const path = await directory()
    vi.spyOn(process, 'platform', 'get').mockReturnValue('android')
    await writeFile(lockPath(path), marker)
    const holder = holderPath(path, process.pid, '00000000-0000-7000-8000-000000000000')
    await writeFile(holder, '')
    const release = setTimeout(() => void rm(holder), 100)
    try {
      await new ServerCredentialStore(path).withRefreshLock(async () => {
        await expect(stat(holder)).rejects.toMatchObject({ code: 'ENOENT' })
      })
    } finally {
      clearTimeout(release)
    }
  })

  it('recovers a lock after its owner process exits during refresh', async () => {
    const path = await directory()
    const entry = join(path, 'store.mjs')
    await build({
      entryPoints: [fileURLToPath(new URL('../src/server-credentials.ts', import.meta.url))],
      outfile: entry, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent',
    })
    const worker = join(path, 'crash-worker.mjs')
    await writeFile(worker, `
      import { ServerCredentialStore } from ${JSON.stringify(pathToFileURL(entry).href)};
      await new ServerCredentialStore(process.argv[2]).withRefreshLock(async () => {
        process.stdout.write('locked');
        await new Promise(() => setInterval(() => {}, 1000));
      });
    `)
    const child = spawn(process.execPath, [worker, path], { stdio: ['ignore', 'pipe', 'pipe'] })
    try {
      await once(child.stdout!, 'data')
      const lock = lockPath(path)
      expect(await readFile(lock, 'utf8')).toBe(marker)
      expect((await readdir(path)).filter(name => name.includes('.refresh-lock.holder-'))).toHaveLength(1)
      const exited = once(child, 'exit')
      child.kill('SIGKILL')
      await exited
      await expect(new ServerCredentialStore(path).withRefreshLock(async () => 'recovered')).resolves.toBe('recovered')
      expect(await readFile(lock, 'utf8')).toBe(marker)
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
    }
  })

  it.each(['choosing', '1'] as const)('does not pass a live %s owner or invalid record', async state => {
    const path = await directory()
    await writeFile(lockPath(path), marker)
    const holder = holderPath(path, process.pid, '00000000-0000-7000-8000-000000000000')
    await writeFile(holder, `${process.pid}-00000000-0000-7000-8000-000000000000 ${state}\n`)
    vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(16_000)
    await expect(new ServerCredentialStore(path).withRefreshLock(async () => 'stolen')).rejects.toMatchObject({ code: 'SERVER_CREDENTIALS_BUSY' })
    await writeFile(holder, 'invalid')
    vi.mocked(Date.now).mockReturnValueOnce(0)
    await expect(new ServerCredentialStore(path).withRefreshLock(async () => 'stolen')).rejects.toMatchObject({ code: 'SERVER_CREDENTIALS_BUSY' })
  })

  it('ignores a dead process that exits before it publishes a ticket', async () => {
    const path = await directory()
    await writeFile(lockPath(path), marker)
    const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const ownerPid = owner.pid!
    owner.kill('SIGKILL')
    await once(owner, 'exit')
    const holder = holderPath(path, ownerPid, '00000000-0000-7000-8000-000000000001')
    await writeFile(holder, `${ownerPid}-00000000-0000-7000-8000-000000000001 choosing\n`)
    await expect(new ServerCredentialStore(path).withRefreshLock(async () => 'recovered')).resolves.toBe('recovered')
    await expect(stat(holder)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('serializes two processes despite the same dead holder and takeover claim', async () => {
    const path = await directory()
    const entry = join(path, 'store.mjs')
    await build({
      entryPoints: [fileURLToPath(new URL('../src/server-credentials.ts', import.meta.url))],
      outfile: entry, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent',
    })
    const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const ownerPid = owner.pid!
    owner.kill('SIGKILL')
    await once(owner, 'exit')
    await writeFile(lockPath(path), marker)
    const holder = holderPath(path, ownerPid, '00000000-0000-7000-8000-000000000003')
    await writeFile(holder, `${ownerPid}-00000000-0000-7000-8000-000000000003 1\n`)
    const oldClaim = `${lockPath(path)}.takeover-dead`
    await writeFile(oldClaim, `${ownerPid}\n`)
    const worker = join(path, 'recover-worker.mjs')
    await writeFile(worker, `
      import { appendFile } from 'node:fs/promises';
      import { ServerCredentialStore } from ${JSON.stringify(pathToFileURL(entry).href)};
      await new ServerCredentialStore(process.argv[2]).withRefreshLock(async () => {
        await appendFile(process.argv[3], 'start\\n');
        await new Promise(resolve => setTimeout(resolve, 100));
        await appendFile(process.argv[3], 'done\\n');
      });
    `)
    const events = join(path, 'events')
    const run = promisify(execFile)
    await Promise.all([run(process.execPath, [worker, path, events]), run(process.execPath, [worker, path, events])])
    expect(await readFile(events, 'utf8')).toBe('start\ndone\nstart\ndone\n')
    await expect(stat(holder)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(oldClaim, 'utf8')).toBe(`${ownerPid}\n`)
  })

  it('ignores a complete but unpublished lock record after its writer dies', async () => {
    const path = await directory()
    const lock = join(path, 'server-credentials.json.refresh-lock')
    const unpublished = `${lock}.holder-123-00000000-0000-7000-8000-000000000002.123.00000000-0000-7000-8000-000000000002.tmp`
    await writeFile(unpublished, '123-00000000-0000-7000-8000-000000000002 choosing\n')
    await expect(new ServerCredentialStore(path).withRefreshLock(async () => 'acquired')).resolves.toBe('acquired')
    expect(await readFile(lock, 'utf8')).toBe(marker)
  })

  it('reports a file system without hard links before it enters the refresh operation', async () => {
    const path = await directory()
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error('hard links unavailable'), { code: 'EOPNOTSUPP' }))
    const operation = vi.fn()
    await expect(new ServerCredentialStore(path).withRefreshLock(operation)).rejects.toMatchObject({
      code: 'SERVER_CREDENTIALS_LOCK_UNSUPPORTED',
      message: expect.stringContaining('hard link'),
    })
    expect(operation).not.toHaveBeenCalled()
  })

  it('releases its lock when the operation rejects', async () => {
    const path = await directory()
    const store = new ServerCredentialStore(path)
    await expect(store.withRefreshLock(async () => { throw new Error('failed') })).rejects.toThrow('failed')
    await expect(new ServerCredentialStore(path).withRefreshLock(async () => 'recovered')).resolves.toBe('recovered')
  })

  it.runIf(process.platform === 'win32')('anchors Windows credential coordination at the drive root and normalizes separators', async () => {
    const scope = '0123456789abcdef01234567'
    const expected = {
      gate: 'C:\\.ds-harness-remote-migration\\credential-refresh-gate',
      generation: 'C:\\.ds-harness-remote-migration\\authorization\\servers\\' + scope + '\\host\\generation.json',
    }
    expect(defaultCredentialCoordination('C:/remote/servers/' + scope + '/host')).toEqual(expected)
    expect(defaultCredentialCoordination('C:/remote/servers/' + scope + '/host/')).toEqual(expected)
    expect(defaultCredentialCoordination('C:\\remote\\servers\\' + scope + '\\host')).toEqual(expected)

    const home = await directory()
    const slashDirectory = join(home, 'remote', 'servers', scope, 'host').replaceAll('\\', '/')
    await mkdir(slashDirectory, { recursive: true })
    const store = new ServerCredentialStore(slashDirectory)
    await store.clear()
    const generation = await store.authorizationGeneration()
    expect(generation).toEqual(expect.any(String))
    expect(await readFile(join(home, '.ds-harness-remote-migration', 'authorization', 'servers', scope, 'host', 'generation.json'), 'utf8'))
      .toContain(generation)
    expect(await new ServerCredentialStore(join(home, 'ds-harness-remote', 'servers', scope, 'host')).authorizationGeneration())
      .toBe(generation)
  })
})
