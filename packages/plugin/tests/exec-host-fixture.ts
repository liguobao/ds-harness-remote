import * as fsp from 'node:fs/promises'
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

/** Evaluates runner source in an isolated VM context, like the real daemon. */
export function createFakeExecHostRegistry(
  platform: NodeJS.Platform = process.platform,
  hooks: {
    readonly onOpen?: (path: string, flags: number) => void
    readonly statfs?: (path: string) => Promise<{ bavail: number; bsize: number }>
    readonly onCall?: (runner: string, args: Record<string, unknown>) => void
    readonly exec?: ExecHostRunnerEnv['exec']
    readonly transformHandle?: (handle: ExecHostRunnerHandle, path: string) => ExecHostRunnerHandle
    /**
     * Exposes a local directory only under an execution-host path. The Remote
     * host's own fs cannot see `virtual`, so any local fallback stays blind.
     */
    readonly rootMap?: FakeExecHostRootMap
  } = {},
): ExecHostRegistryLike {
  const map = hooks.rootMap
  const under = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`)
  const toReal = (path: string): string => map !== undefined && under(path, map.virtual)
    ? `${map.real}${path.slice(map.virtual.length)}`
    : path
  const toVirtual = (path: string): string => map !== undefined && under(path, map.real)
    ? `${map.virtual}${path.slice(map.real.length)}`
    : path

  const execWithMap: ExecHostRunnerEnv['exec'] = async (argv, options) => {
    const cwd = options?.cwd === undefined ? undefined : toReal(options.cwd)
    const result = await createExec(argv, cwd === undefined ? undefined : { ...options, cwd })
    if (map === undefined || !argv.some(arg => arg === '--show-toplevel' || arg === '--absolute-git-dir')) {
      return result
    }
    // Git reports host-side absolute paths; present them in the mapped namespace.
    return { ...result, stdout: result.stdout.split(map.real).join(map.virtual) }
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
            link: (existingPath: string, newPath: string) => fsp.link(toReal(existingPath), toReal(newPath)),
            unlink: (path: string) => fsp.unlink(toReal(path)),
            statfs: (path: string) => fsp.statfs(toReal(path)),
          })
        } else if (record !== undefined || transform !== undefined) {
          Object.assign(fs, { open })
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
