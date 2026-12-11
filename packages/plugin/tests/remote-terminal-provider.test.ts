import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { pipeTerminalSpawner, subprocessTerminalSpawner, type RemoteTerminalSpec } from '../src/remote-terminal-provider.js'

it('preserves complete Git config and disables only incomplete numbered config after provider filtering', async () => {
  const complete = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'remoteProbe.result', GIT_CONFIG_VALUE_0: 'inherited' }
  const scenarios: {
    name: string
    inherited: Record<string, string>
    explicit?: Record<string, string>
    preserved?: string
    pipeCount?: string
    providerCount?: string
    invalid?: boolean
  }[] = [
    { name: 'absent', inherited: {} },
    { name: 'zero', inherited: { GIT_CONFIG_COUNT: '0' } },
    { name: 'complete inherited', inherited: complete, preserved: 'inherited', providerCount: '0' },
    { name: 'missing inherited key', inherited: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_VALUE_0: 'unused' }, pipeCount: '0', providerCount: '0' },
    { name: 'missing inherited value', inherited: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'remoteProbe.result' }, pipeCount: '0', providerCount: '0' },
    { name: 'explicit complete', inherited: {}, explicit: complete, preserved: 'inherited' },
    { name: 'explicit override', inherited: complete, explicit: { ...complete, GIT_CONFIG_VALUE_0: 'explicit' }, preserved: 'explicit' },
    { name: 'explicit key with inherited value', inherited: complete, explicit: { GIT_CONFIG_KEY_0: 'remoteProbe.result' }, preserved: 'inherited' },
    { name: 'empty value', inherited: {}, explicit: { ...complete, GIT_CONFIG_VALUE_0: '' }, preserved: '' },
    { name: 'missing later entry', inherited: {}, explicit: { ...complete, GIT_CONFIG_COUNT: '2' }, pipeCount: '0', providerCount: '0' },
    { name: 'explicit zero', inherited: complete, explicit: { GIT_CONFIG_COUNT: '0' } },
    { name: 'large incomplete count', inherited: { GIT_CONFIG_COUNT: '2147483647' }, pipeCount: '0', providerCount: '0' },
    { name: 'invalid count', inherited: { GIT_CONFIG_COUNT: 'invalid' }, invalid: true },
    { name: 'negative count', inherited: { GIT_CONFIG_COUNT: '-1' }, invalid: true },
  ]
  await runScenarios(scenarios.flatMap(scenario => ['pipe', 'subprocess'].map(kind => ({
    name: `${kind}: ${scenario.name}`,
    run: async () => {
      // Isolate numbered config from the test runner's own Git environment.
      for (const key of Object.keys(process.env)) {
        if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) vi.stubEnv(key, undefined)
      }
      for (const [key, value] of Object.entries(scenario.inherited)) vi.stubEnv(key, value)
      const disabled = (kind === 'pipe' ? scenario.pipeCount : scenario.providerCount) === '0'
      const preserved = disabled ? undefined : scenario.preserved
      const spec: RemoteTerminalSpec = {
        argv: ['git', '-c', 'remoteProbe.fallback=ok', 'config', '--get', preserved === undefined ? 'remoteProbe.fallback' : 'remoteProbe.result'],
        cwd: process.cwd(), cols: 80, rows: 24, terminalType: 'xterm-256color',
        env: { DSH_SESSION_ID: 'test-session', ...scenario.explicit }, signal: new AbortController().signal,
      }
      const provider = subprocessTerminalSpawner({ spawnTerminal: async request => {
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/KEY|PASSWORD|SECRET|TOKEN/i.test(key)))
        const explicit = request.env as Record<string, string>
        expect(explicit).toEqual({ ...spec.env, ...(scenario.providerCount === undefined ? {} : { GIT_CONFIG_COUNT: scenario.providerCount }) })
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
          const outcome = await terminal.completed
          if (scenario.invalid) expect(outcome.exitCode).not.toBe(0)
          else {
            expect(outcome).toEqual({ exitCode: 0 })
            expect(output.trim()).toBe(preserved ?? 'ok')
          }
        } finally { await terminal.terminate() }
      } finally { vi.unstubAllEnvs() }
    },
  }))))
})
