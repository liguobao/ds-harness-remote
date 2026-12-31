import { describe, expect, it, vi } from 'vitest'
import { LocalPluginUpgrade, type PluginManagerUpdate } from '../src/plugin-self-update.js'
import type { PluginUpdateSnapshot } from '../src/update-check.js'

const CURRENT = '0.6.3'
const LATEST = '0.6.4'

function checker(latest = LATEST): { snapshot(): PluginUpdateSnapshot } {
  return { snapshot: () => ({ currentVersion: CURRENT, latestVersion: latest, checkedAt: 1 }) }
}

describe('local plugin online upgrade', () => {
  it('updates only an updatable registry install of the checked version', async () => {
    const failures: string[] = []
    const scenarios: Array<{ name: string; run(): Promise<void> }> = [
      ...[
        { name: 'RC.3 registry', fields: { update: 'registry' }, allowed: true },
        { name: 'RC.3 Git', fields: { update: 'git' }, allowed: false },
        { name: 'missing eligibility', fields: {}, allowed: false },
        { name: 'Git overrides legacy eligibility', fields: { update: 'git', updatable: true }, allowed: false },
        { name: 'unknown source overrides legacy eligibility', fields: { update: 'other', updatable: true }, allowed: false },
        { name: 'invalid source', fields: { update: null, updatable: true }, allowed: false },
        { name: 'legacy registry', fields: { updatable: true }, allowed: true },
      ].map(({ name, fields, allowed }) => ({
        name,
        async run() {
          const updateBundle = vi.fn(async () => ({ result: { application: 'applied' } }))
          const upgrade = new LocalPluginUpgrade(checker(), () => ({
            listBundles: async () => [
              { name: 'another-package', update: 'registry', updatable: true },
              { name: 'ds-harness-remote', ...fields },
            ],
            updateBundle,
          }), () => () => undefined)
          upgrade.snapshot()
          // Let the asynchronous eligibility probe settle before checking UI readiness.
          await Promise.resolve()
          await Promise.resolve()
          expect(upgrade.snapshot()?.upgrade).toBe(allowed ? 'ready' : undefined)
          expect(await upgrade.start(LATEST)).toEqual({ status: allowed ? 'started' : 'manual' })
          expect(updateBundle).toHaveBeenCalledTimes(allowed ? 1 : 0)
        },
      })),
      {
        name: 'registry bundle becomes ready after listBundles',
        async run() {
          const manager: PluginManagerUpdate = {
            listBundles: async () => [{ name: 'ds-harness-remote', updatable: true }],
            updateBundle: vi.fn(),
          }
          const upgrade = new LocalPluginUpgrade(checker(), () => manager, () => () => undefined)
          expect(upgrade.snapshot()?.upgrade).toBeUndefined()
          await vi.waitFor(() => expect(upgrade.snapshot()?.upgrade).toBe('ready'))
        },
      },
      {
        name: 'github install stays manual and is not replaced',
        async run() {
          const updateBundle = vi.fn()
          const manager: PluginManagerUpdate = {
            listBundles: async () => [{ name: 'ds-harness-remote', updatable: false }],
            updateBundle,
          }
          const upgrade = new LocalPluginUpgrade(checker(), () => manager, () => () => undefined)
          upgrade.snapshot()
          await vi.waitFor(() => expect(upgrade.snapshot()?.upgrade).toBeUndefined())
          expect(await upgrade.start(LATEST)).toEqual({ status: 'manual' })
          expect(updateBundle).not.toHaveBeenCalled()
        },
      },
      {
        name: 'a version other than the registry latest is rejected',
        async run() {
          const updateBundle = vi.fn()
          const upgrade = new LocalPluginUpgrade(checker(), () => ({
            listBundles: async () => [{ name: 'ds-harness-remote', updatable: true }],
            updateBundle,
          }), () => () => undefined)
          expect(await upgrade.start('9.9.9')).toEqual({ status: 'rejected' })
          expect(await upgrade.start(CURRENT)).toEqual({ status: 'rejected' })
          expect(updateBundle).not.toHaveBeenCalled()
        },
      },
      {
        name: 'a preflight refusal is returned before the bundle is removed',
        async run() {
          const updateBundle = vi.fn(async () => ({
            step: 'check',
            result: { application: 'failed', error: { code: 'incompatible-version', diagnostic: 'needs a newer Harness' } },
          }))
          const upgrade = new LocalPluginUpgrade(checker(), () => ({
            listBundles: async () => [{ name: 'ds-harness-remote', updatable: true }],
            updateBundle,
          }), () => () => undefined)
          expect(await upgrade.start(LATEST)).toEqual({
            status: 'failed',
            message: 'incompatible-version: needs a newer Harness',
          })
          expect(updateBundle).toHaveBeenCalledTimes(1)
        },
      },
      {
        name: 'removal announcement returns before the manager unloads this plugin',
        async run() {
          const listeners: Array<(event: { requestId?: unknown; step?: unknown }) => void> = []
          let release: (value: unknown) => void = () => undefined
          const pending = new Promise(resolve => { release = resolve })
          const updateBundle = vi.fn((_name: string, _version: string, options: { requestId: string }) => {
            for (const listener of listeners) listener({ requestId: options.requestId, step: 'removing' })
            return pending
          })
          const upgrade = new LocalPluginUpgrade(checker(), () => ({
            listBundles: async () => [{ name: 'ds-harness-remote', updatable: true }],
            updateBundle,
          }), listener => {
            listeners.push(listener)
            return () => { listeners.splice(listeners.indexOf(listener), 1) }
          })
          const first = upgrade.start(LATEST)
          const second = upgrade.start(LATEST)
          await expect(first).resolves.toEqual({ status: 'started' })
          await expect(second).resolves.toEqual({ status: 'started' })
          expect(updateBundle).toHaveBeenCalledTimes(1)
          expect(updateBundle.mock.calls[0]?.[0]).toBe('ds-harness-remote')
          expect(updateBundle.mock.calls[0]?.[1]).toBe(LATEST)
          expect(listeners).toEqual([])
          release({})
          await pending
        },
      },
      {
        name: 'a missing plugin manager stays on the manual path',
        async run() {
          const upgrade = new LocalPluginUpgrade(checker(), () => undefined, () => () => undefined)
          expect(await upgrade.start(LATEST)).toEqual({ status: 'manual' })
          expect(upgrade.snapshot()?.upgrade).toBeUndefined()
        },
      },
    ]
    for (const scenario of scenarios) {
      try {
        await scenario.run()
      } catch (error) {
        failures.push(`${scenario.name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    expect(failures).toEqual([])
  })
})

it('requires positive idle evidence and revalidates authorization after listBundles', async () => {
  let authorized = true
  const idle = { inactive: () => authorized, scheduleEmpty: async () => true }
  const updateBundle = vi.fn(async () => { throw new Error('lost reply') })
  const listBundles = vi.fn(async () => {
    authorized = false
    return [{ name: 'ds-harness-remote', update: 'registry' }]
  })
  const upgrade = new LocalPluginUpgrade(checker(), () => ({ listBundles, updateBundle }), () => () => undefined)
  await upgrade.whenIdle(LATEST, idle)
  expect(listBundles).toHaveBeenCalledTimes(1)
  expect(updateBundle).not.toHaveBeenCalled()
  authorized = true
  listBundles.mockImplementation(async () => [{ name: 'ds-harness-remote', update: 'registry' }])
  await upgrade.whenIdle(LATEST, { ...idle, scheduleEmpty: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false) })
  expect(updateBundle).not.toHaveBeenCalled()
  await upgrade.whenIdle(LATEST, idle)
  await upgrade.whenIdle(LATEST, idle)
  expect(updateBundle).toHaveBeenCalledTimes(1)
  expect(updateBundle).toHaveBeenCalledWith('ds-harness-remote', LATEST, expect.anything())
})

it('runs a manual upgrade instead of swallowing it when a guarded idle flight is refused', async () => {
  let idleActive = true
  let releaseListBundles!: () => void
  const firstList = new Promise<unknown>(resolve => {
    releaseListBundles = () => resolve([{ name: 'ds-harness-remote', update: 'registry' }])
  })
  const listBundles = vi.fn()
    .mockReturnValueOnce(firstList)
    .mockResolvedValue([{ name: 'ds-harness-remote', update: 'registry' }])
  const updateBundle = vi.fn(async () => ({ result: { application: 'applied' } }))
  const upgrade = new LocalPluginUpgrade(checker(), () => ({ listBundles, updateBundle }), () => () => undefined)
  const idleTask = upgrade.whenIdle(LATEST, {
    inactive: () => idleActive,
    scheduleEmpty: async () => true,
  })
  // Wait until the guarded flight is actually inside listBundles().
  await vi.waitFor(() => expect(listBundles).toHaveBeenCalledTimes(1))
  // Mirror PluginControlRuntime incrementing activeControls when the user clicks upgrade.
  idleActive = false
  const manualTask = upgrade.start(LATEST)
  releaseListBundles()
  await idleTask
  await expect(manualTask).resolves.toEqual({ status: 'started' })
  expect(listBundles).toHaveBeenCalledTimes(2)
  expect(updateBundle).toHaveBeenCalledTimes(1)
  expect(updateBundle).toHaveBeenCalledWith('ds-harness-remote', LATEST, { requestId: expect.any(String) })
})

it('clears submitted only on definitive failures without replacement progress and hides ready when latched', async () => {
  for (const failure of [
    { result: { application: 'failed', error: { code: 'install-failed' } } },
    { step: 'install', result: { application: 'failed', error: { code: 'install-failed' } } },
    { step: 'check', result: { application: 'failed', error: { code: 'incompatible-version' } } },
  ]) {
    const updateBundle = vi.fn()
      .mockResolvedValueOnce(failure)
      .mockResolvedValueOnce({ result: { application: 'applied' } })
    const upgrade = new LocalPluginUpgrade(checker(), () => ({
      listBundles: async () => [{ name: 'ds-harness-remote', update: 'registry' }],
      updateBundle,
    }), () => () => undefined)
    upgrade.snapshot()
    await vi.waitFor(() => expect(upgrade.snapshot()?.upgrade).toBe('ready'))
    expect(await upgrade.start(LATEST)).toEqual({
      status: 'failed',
      message: failure.result.error.code,
    })
    expect(upgrade.snapshot()?.upgrade).toBe('ready')
    expect(await upgrade.start(LATEST)).toEqual({ status: 'started' })
    expect(upgrade.snapshot()?.upgrade).toBeUndefined()
    expect(await upgrade.start(LATEST)).toEqual({ status: 'submitted' })
    expect(updateBundle).toHaveBeenCalledTimes(2)
  }

  // Malformed response leaves submission state unknown and latched.
  const malformedUpdate = vi.fn(async () => ({}))
  const malformedUpgrade = new LocalPluginUpgrade(checker(), () => ({
    listBundles: async () => [{ name: 'ds-harness-remote', update: 'registry' }],
    updateBundle: malformedUpdate,
  }), () => () => undefined)
  malformedUpgrade.snapshot()
  await vi.waitFor(() => expect(malformedUpgrade.snapshot()?.upgrade).toBe('ready'))
  expect(await malformedUpgrade.start(LATEST)).toEqual({ status: 'failed', message: 'update-failed' })
  expect(malformedUpgrade.snapshot()?.upgrade).toBeUndefined()
  expect(await malformedUpgrade.start(LATEST)).toEqual({ status: 'submitted' })
  expect(malformedUpdate).toHaveBeenCalledTimes(1)

  // A failure arriving after a removing/installing event must remain latched.
  const listeners: Array<(event: { requestId?: unknown; step?: unknown }) => void> = []
  let settleUpdate!: (value: unknown) => void
  const lateUpdate = vi.fn((_name: string, _version: string, options: { requestId: string }) => {
    for (const listener of listeners) listener({ requestId: options.requestId, step: 'removing' })
    return new Promise(resolve => { settleUpdate = resolve })
  })
  const lateUpgrade = new LocalPluginUpgrade(checker(), () => ({
    listBundles: async () => [{ name: 'ds-harness-remote', update: 'registry' }],
    updateBundle: lateUpdate,
  }), listener => {
    listeners.push(listener)
    return () => { listeners.splice(listeners.indexOf(listener), 1) }
  })
  await expect(lateUpgrade.start(LATEST)).resolves.toEqual({ status: 'started' })
  settleUpdate({ result: { application: 'failed', error: { code: 'late-fail' } } })
  await Promise.resolve()
  await Promise.resolve()
  expect(lateUpgrade.snapshot()?.upgrade).toBeUndefined()
  expect(await lateUpgrade.start(LATEST)).toEqual({ status: 'submitted' })
  expect(lateUpdate).toHaveBeenCalledTimes(1)
})
