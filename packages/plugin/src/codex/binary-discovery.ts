import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { access, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { execFileCommand } from '../acp/windows-spawn.js'
import { isRecord } from './sanitizers.js'

/**
 * Prefer Codex bundled with the current ChatGPT desktop app on macOS when the
 * user kept the default command. Explicit binary configuration is never
 * rewritten or supplemented.
 */
export function codexBinaryCandidates(
  configured: string,
  hostPlatform: NodeJS.Platform = process.platform,
  userHome: string = homedir(),
): string[] {
  if (configured !== 'codex') return [configured]

  if (hostPlatform === 'darwin') return macOSCodexBinaryCandidates(userHome)

  // The Codex desktop app on Windows ships its own codex CLI under
  // %LOCALAPPDATA%\OpenAI\Codex\bin\<build-hash>\codex.exe. Prefer the newest
  // build so the app's current version is used; fall back to the configured
  // `codex` when the app is absent or unreadable.
  if (hostPlatform === 'win32') {
    return [...new Set([...windowsBundledCodexCandidates(userHome), configured])]
  }

  return [configured]
}

/**
 * Asynchronous counterpart of `codexBinaryCandidates` that avoids synchronous
 * filesystem scans on the Host startup event loop.
 */
export async function codexBinaryCandidatesAsync(
  configured: string,
  hostPlatform: NodeJS.Platform = process.platform,
  userHome: string = homedir(),
): Promise<string[]> {
  if (configured !== 'codex') return [configured]

  if (hostPlatform === 'darwin') return macOSCodexBinaryCandidatesAsync(userHome)

  if (hostPlatform === 'win32') {
    const bundled = await windowsBundledCodexCandidatesAsync(userHome)
    const storeBinary = bundled.length === 0 ? await windowsStoreCodexBinary() : undefined
    return [...new Set([...bundled, ...(storeBinary ? [storeBinary] : []), configured])]
  }

  return [configured]
}

function macOSCodexBinaryCandidates(userHome: string): string[] {
  const bundledCandidates = [
    '/Applications/ChatGPT.app',
    join(userHome, 'Applications', 'ChatGPT.app'),
  ].flatMap(chatGptApp => {
    const codexCli = join(chatGptApp, 'Contents', 'Resources', 'codex-cli')
    try {
      const manifest = JSON.parse(readFileSync(join(codexCli, 'codex-package.json'), 'utf8')) as unknown
      if (!isRecord(manifest) || typeof manifest.entrypoint !== 'string' || manifest.entrypoint.length === 0) {
        return []
      }
      const candidate = join(codexCli, manifest.entrypoint)
      if (!existsSync(candidate)) return []
      accessSync(candidate, constants.X_OK)
      return [candidate]
    } catch {
      return []
    }
  })

  return [...new Set([
    ...bundledCandidates,
    '/Applications/ChatGPT.app/Contents/Resources/codex',
    join(userHome, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex'),
    'codex',
  ])]
}

async function macOSCodexBinaryCandidatesAsync(userHome: string): Promise<string[]> {
  const bundledCandidates = (await Promise.all([
    '/Applications/ChatGPT.app',
    join(userHome, 'Applications', 'ChatGPT.app'),
  ].map(async chatGptApp => {
    const codexCli = join(chatGptApp, 'Contents', 'Resources', 'codex-cli')
    try {
      const manifest = JSON.parse(await readFile(join(codexCli, 'codex-package.json'), 'utf8')) as unknown
      if (!isRecord(manifest) || typeof manifest.entrypoint !== 'string' || manifest.entrypoint.length === 0) {
        return []
      }
      const candidate = join(codexCli, manifest.entrypoint)
      await access(candidate, constants.X_OK)
      return [candidate]
    } catch {
      return []
    }
  }))).flat()

  return [...new Set([
    ...bundledCandidates,
    '/Applications/ChatGPT.app/Contents/Resources/codex',
    join(userHome, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex'),
    'codex',
  ])]
}

/**
 * Codex desktop (ChatGPT/Codex for Windows) bundled CLI candidates, newest
 * build first. Reads `%LOCALAPPDATA%\OpenAI\Codex\bin`; returns an empty list
 * when the app is not installed. Never throws.
 */
function windowsBundledCodexCandidates(userHome: string): string[] {
  const localAppData = process.env.LOCALAPPDATA ?? join(userHome, 'AppData', 'Local')
  const binRoot = join(localAppData, 'OpenAI', 'Codex', 'bin')
  try {
    return readdirSync(binRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => join(binRoot, entry.name, 'codex.exe'))
      .filter(candidate => existsSync(candidate))
      .map(candidate => {
        try { return { candidate, mtime: statSync(candidate).mtimeMs } }
        catch { return { candidate, mtime: 0 } }
      })
      .sort((left, right) => right.mtime - left.mtime)
      .map(entry => entry.candidate)
  } catch {
    return []
  }
}

const WINDOWS_STORE_PROBE_CACHE_MS = 30_000
let windowsStoreCodexBinaryFlight: { key: string; promise: Promise<string | undefined> } | undefined
let windowsStoreCodexRootCache: { key: string; root: string; expiresAt: number } | undefined

async function windowsStoreCodexBinaryAt(root: string | undefined): Promise<string | undefined> {
  if (root === undefined) return undefined
  const binary = join(root, 'app', 'resources', 'codex.exe')
  try {
    return (await stat(binary)).isFile() ? binary : undefined
  } catch {
    return undefined
  }
}

async function windowsStoreCodexBinary(): Promise<string | undefined> {
  const key = `${process.env.SystemRoot ?? ''}\u0000${process.env.LOCALAPPDATA ?? ''}`
  if (windowsStoreCodexBinaryFlight?.key === key) return windowsStoreCodexBinaryFlight.promise
  const cached = windowsStoreCodexRootCache
  if (cached !== undefined && cached.key === key && cached.expiresAt > Date.now()) {
    return windowsStoreCodexBinaryAt(cached.root)
  }
  const flight = probeWindowsStoreCodexRoot().then(async root => {
    const binary = await windowsStoreCodexBinaryAt(root)
    if (root !== undefined && binary !== undefined && windowsStoreCodexBinaryFlight?.promise === flight) {
      windowsStoreCodexRootCache = { key, root, expiresAt: Date.now() + WINDOWS_STORE_PROBE_CACHE_MS }
    }
    return binary
  })
  windowsStoreCodexBinaryFlight = { key, promise: flight }
  const settle = (): void => {
    if (windowsStoreCodexBinaryFlight?.promise === flight) windowsStoreCodexBinaryFlight = undefined
  }
  void flight.then(settle, settle)
  return flight
}

// Query the current user's registered package, including installs on other
// volumes where WindowsApps cannot be enumerated.
async function probeWindowsStoreCodexRoot(): Promise<string | undefined> {
  const systemRoot = process.env.SystemRoot
  if (!systemRoot || !isAbsolute(systemRoot)) return undefined
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    const { stdout } = await execFileCommand(powershell, [
      '-NoProfile', '-NonInteractive', '-Command',
      "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); (Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation",
    ], { windowsHide: true, timeout: 4000, maxBuffer: 16384 })
    const root = stdout.trim()
    return isAbsolute(root) ? root : undefined
  } catch {
    return undefined
  }
}

async function windowsBundledCodexCandidatesAsync(userHome: string): Promise<string[]> {
  const localAppData = process.env.LOCALAPPDATA ?? join(userHome, 'AppData', 'Local')
  const binRoot = join(localAppData, 'OpenAI', 'Codex', 'bin')
  try {
    const entries = await readdir(binRoot, { withFileTypes: true })
    const candidates = await Promise.all(
      entries
        .filter(entry => entry.isDirectory())
        .map(async entry => {
          const candidate = join(binRoot, entry.name, 'codex.exe')
          try {
            const info = await stat(candidate)
            return info.isFile() ? { candidate, mtime: info.mtimeMs } : undefined
          } catch {
            return undefined
          }
        }),
    )
    return candidates
      .filter((entry): entry is { candidate: string; mtime: number } => entry !== undefined)
      .sort((left, right) => right.mtime - left.mtime)
      .map(entry => entry.candidate)
  } catch {
    return []
  }
}
