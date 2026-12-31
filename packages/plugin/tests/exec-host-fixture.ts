import * as fsp from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import * as nodePath from 'node:path'
import { spawn } from 'node:child_process'
import vm from 'node:vm'
import type { ExecHostRegistryLike, ExecHostRunnerEnv, ExecHostRunnerCall, ExecHostRunnerHandle } from '../src/exec-host-workspace.js'

/** Runs a process directly, like the daemon's un-sandboxed `env.exec`. */
export function createExec(argv: readonly string[], options?: { readonly cwd?: string }): Promise<{
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: options?.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      resolve({ exitCode: code, signal, stdout, stderr, stdoutTruncated: false, stderrTruncated: false })
    })
  })
}

export interface FakeExecHostRootMap {
  /** Absolute path as seen inside the execution host. */
  readonly virtual: string
  /** Absolute local directory backing the virtual root. */
  readonly real: string
}

/**
 * Recovers the git arguments from the platform wrapper that
 * `execHostGitRunner` passes to `env.exec`.
 */
export function gitArgvOfExec(argv: readonly string[]): readonly string[] {
  const encodedIndex = argv.indexOf('-EncodedCommand')
  if (encodedIndex >= 0) {
    // win32: outer PowerShell -EncodedCommand (UTF-16LE base64) wraps the git
    // argv as JSON, itself base64-encoded inside FromBase64String('...').
    try {
      const script = Buffer.from(argv[encodedIndex + 1] ?? '', 'base64').toString('utf16le')
      const payload = /FromBase64String\('([^']+)'\)/.exec(script)?.[1]
      if (payload === undefined) return []
      const parsed = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as unknown
      return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : []
    } catch {
      return []
    }
  }
  // POSIX: ['/bin/sh', '-c', cleanEnv, 'sh', ...gitArgs].
  const shIndex = argv.indexOf('sh')
  return shIndex >= 0 ? argv.slice(shIndex + 1) : argv
}

/** Evaluates runner source in an isolated VM context, like the real daemon. */
export function createFakeExecHostRegistry(
  platform: NodeJS.Platform = process.platform,
  hooks: {
    readonly onOpen?: (path: string, flags: number) => void
    readonly statfs?: (path: string) => Promise<{ bavail: number; bsize: number }>
    readonly onCall?: (runner: string, args: Record<string, unknown>) => void
    readonly exec?: ExecHostRunnerEnv['exec']
    readonly transformHandle?: (handle: ExecHostRunnerHandle, path: string) => ExecHostRunnerHandle
    readonly onLink?: (existingPath: string, newPath: string) => void | Promise<void>
    /**
     * Exposes a local directory only under an execution-host path. The Remote
     * host's own fs cannot see `virtual`, so any local fallback stays blind.
     */
    readonly rootMap?: FakeExecHostRootMap
  } = {},
): ExecHostRegistryLike {
  const map = hooks.rootMap
  // Resolve the backing directory and compare separator-agnostically: tmpdir
  // may be a symlink (macOS `/var` -> `/private/var`) and win32 paths mix `/`
  // and `\` between Node and the git output.
  const normalize = (path: string): string => path.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
  const fold = (path: string): string => platform === 'win32' ? path.toLowerCase() : path
  const realRoot = map === undefined ? undefined : normalize(realpathSync(map.real))
  const virtualRoot = map === undefined ? undefined : normalize(map.virtual)
  const under = (path: string, root: string): boolean => {
    const foldedPath = fold(path)
    const foldedRoot = fold(root)
    return foldedPath === foldedRoot || foldedPath.startsWith(`${foldedRoot}/`)
  }
  const toReal = (path: string): string => {
    if (realRoot === undefined || virtualRoot === undefined) return path
    const normalized = normalize(path)
    return under(normalized, virtualRoot) ? `${realRoot}${normalized.slice(virtualRoot.length)}` : path
  }
  const toVirtual = (path: string): string => {
    if (realRoot === undefined || virtualRoot === undefined) return path
    const normalized = normalize(path)
    return under(normalized, realRoot) ? `${virtualRoot}${normalized.slice(realRoot.length)}` : path
  }
  const rewritesHostPaths = (argv: readonly string[]): boolean =>
    gitArgvOfExec(argv).some(arg => arg === '--show-toplevel' || arg === '--absolute-git-dir')

  const execWithMap: ExecHostRunnerEnv['exec'] = async (argv, options) => {
    const cwd = options?.cwd === undefined ? undefined : toReal(options.cwd)
    const result = await createExec(argv, cwd === undefined ? undefined : { ...options, cwd })
    if (realRoot === undefined || virtualRoot === undefined || !rewritesHostPaths(argv)) {
      return result
    }
    // Git reports host-side absolute paths; present them in the mapped namespace.
    const normalized = normalize(result.stdout)
    const stdout = platform === 'win32'
      ? normalized.replace(new RegExp(realRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), virtualRoot)
      : normalized.split(realRoot).join(virtualRoot)
    return { ...result, stdout }
  }

  const linkWithHook = async (existingPath: string, newPath: string) => {
    await hooks.onLink?.(toReal(existingPath), toReal(newPath))
    return fsp.link(toReal(existingPath), toReal(newPath))
  }

  return {
    define(fn, options) {
      const source = fn.toString()
      const compiled = vm.runInNewContext(`(${source})`, {
        Buffer,
        Uint8Array,
        TextEncoder,
        TextDecoder,
        URL,
        setTimeout,
        clearTimeout,
        console,
      }, { filename: 'exec-host-runner.js' }) as (args: unknown, env: ExecHostRunnerEnv) => unknown
      return async (handle: string, args: unknown, call: ExecHostRunnerCall) => {
        void handle
        hooks.onCall?.(fn.name, args as Record<string, unknown>)
        const fs = Object.create(fsp) as ExecHostRunnerEnv['fs']
        const record = hooks.onOpen
        const transform = hooks.transformHandle
        const open = async (path: string, flags: number, mode?: number) => {
          record?.(path, flags)
          const opened = await fsp.open(toReal(path), flags, mode)
          return transform === undefined ? opened : transform(opened as unknown as ExecHostRunnerHandle, path)
        }
        if (map !== undefined) {
          Object.assign(fs, {
            stat: (path: string) => fsp.stat(toReal(path)),
            lstat: (path: string) => fsp.lstat(toReal(path)),
            realpath: async (path: string) => toVirtual(await fsp.realpath(toReal(path))),
            open,
            link: linkWithHook,
            unlink: (path: string) => fsp.unlink(toReal(path)),
            statfs: (path: string) => fsp.statfs(toReal(path)),
          })
        } else if (record !== undefined || transform !== undefined || hooks.onLink !== undefined) {
          Object.assign(fs, { open, ...(hooks.onLink === undefined ? {} : { link: linkWithHook }) })
        }
        if (hooks.statfs !== undefined) {
          Object.assign(fs, { statfs: hooks.statfs })
        }
        const env: ExecHostRunnerEnv = {
          fs,
          path: platform === 'win32' ? nodePath.win32 : nodePath.posix,
          exec: hooks.exec ?? execWithMap,
          platform,
          signal: call.signal,
        }
        const value = await compiled(args, env)
        return options.result.parse(value)
      }
    },
  }
}
