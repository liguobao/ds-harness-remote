import { copyFile, mkdir, mkdtemp, readFile, rmdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { createRemoteServer } from '../../apps/server/src/server.js'

const ACCOUNT = 'e2e-matrix@example.test'
const PASSWORD = 'e2e-matrix-password-123'
const root = process.cwd()
function requiredWorktree(name: string): string {
  const value = process.env[name]?.trim()
  if (value === undefined || value === '') throw new Error(`${name} must point to a built v0.6.x worktree`)
  return resolve(value)
}
const v068 = requiredWorktree('DSH_COMPAT_V068')
const v069 = requiredWorktree('DSH_COMPAT_V069')
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

type Row = { host: string; hostRoot: string; hostVersion: string; client: string; clientRoot: string; clientVersion: string }
const rows: Row[] = [
  { host: 'current', hostRoot: root, hostVersion: '0.6.10', client: 'current', clientRoot: root, clientVersion: '0.6.10' },
  { host: 'current', hostRoot: root, hostVersion: '0.6.10', client: 'v0.6.9', clientRoot: v069, clientVersion: '0.6.9' },
  { host: 'v0.6.9', hostRoot: v069, hostVersion: '0.6.9', client: 'current', clientRoot: root, clientVersion: '0.6.10' },
  { host: 'v0.6.9', hostRoot: v069, hostVersion: '0.6.9', client: 'v0.6.9', clientRoot: v069, clientVersion: '0.6.9' },
  { host: 'current', hostRoot: root, hostVersion: '0.6.10', client: 'v0.6.8', clientRoot: v068, clientVersion: '0.6.8' },
  { host: 'v0.6.8', hostRoot: v068, hostVersion: '0.6.8', client: 'current', clientRoot: root, clientVersion: '0.6.10' },
  { host: 'v0.6.8', hostRoot: v068, hostVersion: '0.6.8', client: 'v0.6.8', clientRoot: v068, clientVersion: '0.6.8' },
]

async function freePort(): Promise<number> {
  const probe = createNetServer()
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  if (address === null || typeof address === 'string') throw new Error('no free port')
  const port = address.port
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
  return port
}

async function readOptional(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8') } catch { return undefined }
}

async function waitForFile(path: string, timeoutMs: number, child: ChildProcess): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await readOptional(path)
    if (value !== undefined) return value
    if (child.exitCode !== null) throw new Error(`peer exited before writing ${path}`)
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${path}`)
}

const copiedPeerScripts = new Set<string>()
const createdPeerDirs = new Set<string>()

async function peerScriptFor(worktree: string): Promise<string> {
  const source = join(root, 'scripts', 'e2e', 'compat-peer.ts')
  const target = join(worktree, 'scripts', 'e2e', 'compat-peer.ts')
  if (target !== source) {
    if (await readOptional(target) !== undefined) throw new Error(`refusing to overwrite ${target}`)
    for (const dir of [join(worktree, 'scripts'), dirname(target)]) {
      if (existsSync(dir)) continue
      await mkdir(dir)
      createdPeerDirs.add(dir)
    }
    await copyFile(source, target)
    copiedPeerScripts.add(target)
  }
  return target
}

async function cleanupPeerScripts(): Promise<void> {
  for (const target of copiedPeerScripts) await rm(target, { force: true })
  for (const dir of [...createdPeerDirs].reverse()) await rmdir(dir).catch(() => undefined)
  copiedPeerScripts.clear()
  createdPeerDirs.clear()
}

function spawnPeer(worktree: string, script: string, env: NodeJS.ProcessEnv): ChildProcess {
  const tsx = join(worktree, 'node_modules', 'tsx', 'dist', 'cli.mjs')
  const child = spawn(process.execPath, [tsx, script], { cwd: worktree, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  child.stdout?.on('data', chunk => process.stdout.write(`[${env.E2E_VERSION}] ${String(chunk)}`))
  child.stderr?.on('data', chunk => process.stderr.write(`[${env.E2E_VERSION}] ${String(chunk)}`))
  return child
}

async function stop(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  for (let i = 0; i < 20 && child.exitCode === null && child.signalCode === null; i += 1) await sleep(100)
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

async function main(): Promise<void> {
  const results: Array<Record<string, unknown>> = []
  try {
    for (const row of rows) {
      const rowRoot = await mkdtemp(join(tmpdir(), 'dsh-compat-row-'))
      const controlDir = join(rowRoot, 'control')
      const hostState = join(rowRoot, 'host-state')
      const clientState = join(rowRoot, 'client-state')
      const serverRoot = join(rowRoot, 'server')
      await mkdir(controlDir, { recursive: true })
      await mkdir(hostState, { recursive: true })
      await mkdir(clientState, { recursive: true })
      await mkdir(serverRoot, { recursive: true })
      const port = await freePort()
      const baseUrl = `http://127.0.0.1:${port}`
      const server = createRemoteServer({ account: ACCOUNT, password: PASSWORD, dataFile: join(serverRoot, 'state.json'), publicUrl: baseUrl, logLevel: 'error' })
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => { reject(error) }
        server.server.once('error', onError)
        server.server.listen(port, '127.0.0.1', () => {
          server.server.off('error', onError)
          resolve()
        })
      })
      const hostScript = await peerScriptFor(row.hostRoot)
      const clientScript = await peerScriptFor(row.clientRoot)
      const common = { E2E_SERVER_URL: baseUrl, E2E_ACCOUNT: ACCOUNT, E2E_PASSWORD: PASSWORD, E2E_CONTROL_DIR: controlDir }
      const host = spawnPeer(row.hostRoot, hostScript, { ...common, E2E_ROLE: 'host', E2E_STATE_DIR: hostState, E2E_HOST_NAME: `host-${row.hostVersion}`, E2E_VERSION: `host-${row.hostVersion}` })
      let client: ChildProcess | undefined
      try {
        await waitForFile(join(controlDir, 'host-ready.json'), 30_000, host)
        const hostInfo = JSON.parse(await readFile(join(controlDir, 'host.json'), 'utf8')) as { deviceId: string }
        client = spawnPeer(row.clientRoot, clientScript, { ...common, E2E_ROLE: 'client', E2E_STATE_DIR: clientState, E2E_HOST_ID: hostInfo.deviceId, E2E_CLIENT_NAME: `client-${row.clientVersion}`, E2E_VERSION: `client-${row.clientVersion}` })
        const result = JSON.parse(await waitForFile(join(controlDir, 'client-result.json'), 40_000, client)) as Record<string, unknown>
        const passed = result.ok === true && (result.value as { ok?: boolean; value?: { marker?: string } } | undefined)?.ok === true && (result.value as { value?: { marker?: string } }).value?.marker === 'e2e-session-list-marker'
        results.push({ host: row.hostVersion, client: row.clientVersion, passed, error: result.error, code: result.code })
        process.stdout.write(`${passed ? 'PASS' : 'FAIL'} Host ${row.hostVersion} <- HostC ${row.clientVersion}\n`)
      } catch (error) {
        results.push({ host: row.hostVersion, client: row.clientVersion, passed: false, error: error instanceof Error ? error.message : String(error) })
        process.stdout.write(`FAIL Host ${row.hostVersion} <- HostC ${row.clientVersion}: ${error instanceof Error ? error.message : String(error)}\n`)
      } finally {
        await stop(client)
        await stop(host)
        await server.close()
      }
    }
  } finally {
    await cleanupPeerScripts()
  }
  await writeFile(join(tmpdir(), `dsh-compat-matrix-${Date.now()}.json`), JSON.stringify(results, null, 2))
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`)
  if (results.some(result => result.passed !== true)) process.exitCode = 1
}

await main()
