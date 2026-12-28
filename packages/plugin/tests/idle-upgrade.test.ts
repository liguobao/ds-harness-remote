import { expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { resolveConfig, type Config } from '../src/config.js'
import { harnessIdleGuard, harnessOnly } from '../src/idle-upgrade.js'
import { LocalPluginUpgrade } from '../src/plugin-self-update.js'

it('requires empty live registries, an empty schedule and an unchanged activity source', async () => {
  const emptyPage = { items: [], total: 0, shown: 0, offset: 0, limit: 1 }
  const schedule = { list: async () => emptyPage }
  const empty = { list: () => [] }
  const sources: Record<string, unknown> = { agents: empty, sessions: empty, jobs: empty, schedule }
  const failures: Array<[string, Record<string, unknown>]> = [
    ...Object.keys(sources).map((key): [string, Record<string, unknown>] => [key + ' absent', { [key]: undefined }]),
    ['idle session', { sessions: { list: () => [{ running: false }] } }],
    ['possible terminal owner', { agents: { list: () => [{}] } }],
    ['unowned job', { jobs: { list: () => [{}] } }],
    ['malformed list', { agents: { list: () => ({ length: 0 }) } }],
    ['failed query', { sessions: { list: () => { throw new Error() } } }],
    ['scheduled task', { schedule: { list: async () => ({ ...emptyPage, total: 1 }) } }],
    ['partial schedule', { schedule: { list: async () => ({ items: [] }) } }],
    ['rejected schedule', { schedule: { list: async () => { throw new Error() } } }],
    ['replaced schedule', { get schedule() { return { list: schedule.list } } }],
  ]
  await runScenarios(failures.map(([name, overrides]) => ({
    name,
    async run() {
      const guard = harnessIdleGuard(key => key in overrides ? overrides[key] : sources[key], () => true)
      const updateBundle = vi.fn()
      const upgrade = new LocalPluginUpgrade({
        snapshot: () => ({ currentVersion: '1.0.0', latestVersion: '2.0.0', checkedAt: 1 }),
      }, () => ({
        listBundles: async () => [{ name: 'ds-harness-remote', update: 'registry' }], updateBundle,
      }), () => () => undefined)
      if (guard) await upgrade.whenIdle('2.0.0', guard)
      expect(updateBundle).not.toHaveBeenCalled()
    },
  })))
})

it('excludes configured non-Harness backends and Hive', async () => {
  expect(harnessOnly(resolveConfig({}, {}))).toBe(true)
  const configs: Config[] = [
    { codex: { enabled: true } }, { cursor: { enabled: true } }, { hive: { enabled: true } },
    { acp: { enabled: true, backends: [{ id: 'custom', enabled: true, command: 'custom' }] } },
  ]
  await runScenarios(configs.map(config => ({
    name: Object.keys(config).join(),
    async run() { expect(harnessOnly(resolveConfig(config, {}))).toBe(false) },
  })))
})
