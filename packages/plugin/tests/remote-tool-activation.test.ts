import type { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { ClientModeRuntime } from '../src/client-runtime.js'
import { formatRemoteHostMention } from '../src/host-mention-text.js'
import { installRemoteDiscoveryTools, type RemoteToolDefinition } from '../src/remote-tools.js'

function setup(mode: 'scoped' | 'conditional' | 'legacy') {
  type Registry = {
    get(name: string, agent?: object): RemoteToolDefinition | undefined
    getAll(agent?: object): RemoteToolDefinition[]
  }
  const registered = new Map<string, { tool: RemoteToolDefinition; when?: (ctx: { agent: object }) => boolean }>()
  let scoped: Registry | undefined
  const tools = {
    register(tool: RemoteToolDefinition, options?: { when: (ctx: { agent: object }) => boolean }) {
      registered.set(tool.name, { tool, when: options?.when })
      return () => registered.delete(tool.name)
    },
    include: mode === 'scoped' ? (registry: Registry) => { scoped = registry; return () => { scoped = undefined } } : undefined,
    resolve: mode === 'conditional' ? vi.fn() : undefined,
  }
  const on = vi.fn()
  const context = { get: () => tools, effect: (effect: () => unknown) => effect(), on }
  const devices = vi.fn<() => Promise<{ deviceId: string; online: boolean }[]>>()
  const runtime = { devices } as unknown as ClientModeRuntime
  installRemoteDiscoveryTools({
    inject: (_services: string[], install: (ctx: typeof context) => void) => install(context),
  } as unknown as Context, () => runtime)
  const names = (agent: object) => [
    ...Array.from(registered.values()).filter(({ when }) => !when || when({ agent })).map(({ tool }) => tool.name),
    ...(scoped?.getAll(agent) ?? []).map(tool => tool.name),
  ]
  return {
    names, devices, scoped, on,
    discover: (agent: object) => registered.get('remote_list_hosts')!.tool.execute({}, { agent, signal: new AbortController().signal }),
  }
}

it('admits operations only in the agent that found an online Host or sent a Host mention', async () => {
  await runScenarios((['scoped', 'conditional'] as const).map(mode => ({ name: mode, run: async () => {
    const { names, devices, scoped, on, discover } = setup(mode)
    const a = {}, b = {}, untouched = {}
    const initial = ['remote_list_hosts']
    expect(names(a)).toEqual(initial)
    expect(scoped?.get('remote_send_message', a)).toBeUndefined()
    devices.mockRejectedValueOnce(new Error('offline'))
    await expect(discover(a)).rejects.toThrow('REMOTE_DISCOVERY_FAILED')
    devices.mockResolvedValueOnce([{ deviceId: 'test', online: false }])
    await discover(a)
    expect(names(a)).toEqual(initial)
    devices.mockResolvedValueOnce([{ deviceId: 'test', online: true }])
    await discover(a)
    expect(names(a)).toHaveLength(15)
    expect(names(b)).toEqual(initial)
    if (scoped) expect(scoped.get('remote_send_message', a)?.name).toBe('remote_send_message')

    const [[event, claim]] = on.mock.calls
    expect(event).toBe('agent/inbox/claimed')
    const text = formatRemoteHostMention('Office Mac', 'host-2')
    const message = (kind: string, text: string) => ({ role: 'user', source: { kind }, content: [{ type: 'text', text }] })
    claim({ agent: b, message: message('plugin', text) })
    claim({ agent: b, message: message('user', '@Office Mac') })
    expect(names(b)).toEqual(initial)
    claim({ agent: b, message: message('user', text) })
    expect(names(b)).toEqual(names(a))
    expect(names(untouched)).toEqual(initial)
  } })))
})

it('keeps every tool available on Harness without per-agent tool registration', () => {
  const { names, on } = setup('legacy')
  expect(new Set(names({})).size).toBe(15)
  expect(on).not.toHaveBeenCalled()
})
