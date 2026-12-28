import * as fsp from 'node:fs/promises'
import * as nodePath from 'node:path'
import { spawn } from 'node:child_process'
import vm from 'node:vm'
import type { ExecHostRegistryLike, ExecHostRunnerEnv, ExecHostRunnerCall, ExecHostRunnerHandle } from '../src/exec-host-workspace.js'

function createExec(argv: readonly string[], options?: { readonly cwd?: string }): Promise<{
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

/** Evaluates runner source in an isolated VM context, like the real daemon. */
export function createFakeExecHostRegistry(
  platform: NodeJS.Platform = process.platform,
  hooks: {
    readonly onOpen?: (path: string, flags: number) => void
    readonly statfs?: (path: string) => Promise<{ bavail: number; bsize: number }>
    readonly onCall?: (runner: string, args: Record<string, unknown>) => void
    readonly exec?: ExecHostRunnerEnv['exec']
    readonly transformHandle?: (handle: ExecHostRunnerHandle, path: string) => ExecHostRunnerHandle
  } = {},
): ExecHostRegistryLike {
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
        if (hooks.onOpen !== undefined || hooks.transformHandle !== undefined) {
          const record = hooks.onOpen
          const transform = hooks.transformHandle
          ;(fs as { open: (path: string, flags: number, mode?: number) => Promise<unknown> }).open =
            async (path: string, flags: number, mode?: number) => {
              record?.(path, flags)
              const handle = await fsp.open(path, flags, mode)
              return transform === undefined ? handle : transform(handle as unknown as ExecHostRunnerHandle, path)
            }
        }
        if (hooks.statfs !== undefined) {
          ;(fs as { statfs: (path: string) => Promise<{ bavail: number; bsize: number }> }).statfs = hooks.statfs
        }
        const env: ExecHostRunnerEnv = {
          fs,
          path: platform === 'win32' ? nodePath.win32 : nodePath.posix,
          exec: hooks.exec ?? createExec,
          platform,
          signal: call.signal,
        }
        const value = await compiled(args, env)
        return options.result.parse(value)
      }
    },
  }
}
