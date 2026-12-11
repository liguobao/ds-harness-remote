import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { pipeTerminalSpawner, subprocessTerminalSpawner, type RemoteTerminalSpec } from '../src/remote-terminal-provider.js'

it('runs Git with incomplete inherited config through pipe and older Harness providers', async () => {
  await runScenarios(['pipe', 'subprocess'].map(kind => ({ name: kind, run: async () => {
    vi.stubEnv('GIT_CONFIG_COUNT', '1')
    vi.stubEnv('GIT_CONFIG_KEY_0', undefined)
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'unused')
    const spec: RemoteTerminalSpec = {
      argv: ['git', '-c', 'remoteProbe.result=ok', 'config', '--get', 'remoteProbe.result'],
      cwd: process.cwd(), cols: 80, rows: 24, terminalType: 'xterm-256color',
      env: { DSH_SESSION_ID: 'test-session' }, signal: new AbortController().signal,
    }
    const provider = subprocessTerminalSpawner({ spawnTerminal: async request => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/KEY|PASSWORD|SECRET|TOKEN/i.test(key)))
      const explicit = request.env as Record<string, string>
      expect(explicit.DSH_SESSION_ID).toBe('test-session')
      expect(Object.keys(explicit).some(key => /^GIT_CONFIG_(KEY|VALUE)_/.test(key))).toBe(false)
      const child = spawn(spec.argv[0]!, spec.argv.slice(1), { env: { ...env, ...explicit }, stdio: 'pipe' })
      const output = new PassThrough()
      child.stdout.pipe(output, { end: false }); child.stderr.pipe(output, { end: false })
      const done = new Promise<{ exitCode: number | null }>((resolve, reject) => {
        child.once('error', error => { output.destroy(); reject(error) })
        child.once('close', exitCode => { output.end(); resolve({ exitCode }) })
      })
      return { output, done, write: () => {}, resize: () => {}, terminate: () => { child.kill() } }
    } })
    try {
      const terminal = await (kind === 'pipe' ? pipeTerminalSpawner() : provider)(spec)
      try {
        let output = ''
        for await (const chunk of terminal.output) output += chunk
        expect(await terminal.completed).toEqual({ exitCode: 0 })
        expect(output.trim()).toBe('ok')
      } finally { await terminal.terminate() }
    } finally { vi.unstubAllEnvs() }
  } })))
})
