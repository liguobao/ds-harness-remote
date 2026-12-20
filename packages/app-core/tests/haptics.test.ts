import { expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { bindHaptics, triggerSelectionHaptic } from '../src/ui/haptics'
import { playNativeHaptic } from '../src/ui/native-haptics'
import { copyText } from '../src/ui/copy-text'
import { clearLocalData, loadHapticsEnabled, saveHapticsEnabled } from '../src/services/storage'

const mocks = vi.hoisted(() => ({
  platform: { OS: 'android' },
  app: { currentState: 'active' },
  android: vi.fn(async (_kind: string) => {}),
  selection: vi.fn(async () => {}),
  impact: vi.fn(async () => {}),
  notification: vi.fn(async () => {}),
  copy: vi.fn(async () => true),
  storage: new Map<string, string>(),
}))

vi.mock('react-native', () => ({ Platform: mocks.platform, AppState: mocks.app }))
vi.mock('expo-haptics', () => ({
  AndroidHaptics: { Clock_Tick: 'tick', Context_Click: 'click', Long_Press: 'long', Confirm: 'confirm', Reject: 'reject' },
  performAndroidHapticsAsync: mocks.android,
  selectionAsync: mocks.selection,
  impactAsync: mocks.impact,
  notificationAsync: mocks.notification,
}))
vi.mock('expo-clipboard', () => ({ setStringAsync: mocks.copy }))
vi.mock('expo-application', () => ({}))
vi.mock('expo-device', () => ({}))
vi.mock('expo-crypto', () => ({}))
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  getItemAsync: async (key: string) => mocks.storage.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => { mocks.storage.set(key, value) },
  deleteItemAsync: async (key: string) => { mocks.storage.delete(key) },
}))

it('defaults to enabled, persists an opt-out and resets with local data', async () => {
  expect(await loadHapticsEnabled()).toBe(true)
  await saveHapticsEnabled(false)
  expect(await loadHapticsEnabled()).toBe(false)
  await clearLocalData()
  expect(await loadHapticsEnabled()).toBe(true)
})

it('uses only system feedback on Android and checks live state on completion', async () => {
  let enabled = true
  bindHaptics(kind => playNativeHaptic(kind, enabled))
  await runScenarios([
    {
      name: 'unsupported effects never fall back to vibrator waveforms',
      run: () => {
        mocks.android.mockRejectedValueOnce(new Error('unsupported'))
        for (const kind of ['selection', 'light', 'medium', 'success', 'error'] as const) playNativeHaptic(kind, true)
        expect(mocks.android.mock.calls.flat()).toEqual(['tick', 'click', 'long', 'confirm', 'reject'])
        expect(mocks.impact).not.toHaveBeenCalled()
        expect(mocks.notification).not.toHaveBeenCalled()
        expect(mocks.selection).not.toHaveBeenCalled()
      },
    },
    {
      name: 'background and late clipboard completions stay silent after opt-out',
      run: async () => {
        mocks.app.currentState = 'background'
        triggerSelectionHaptic()
        mocks.app.currentState = 'active'
        const pending = copyText('test')
        enabled = false
        await pending
        enabled = true
        mocks.copy.mockResolvedValueOnce(false)
        await copyText('test')
        expect(mocks.android).not.toHaveBeenCalled()
        await copyText('test')
        expect(mocks.android).toHaveBeenCalledTimes(1)
      },
    },
    {
      name: 'iOS uses native selection only while enabled',
      run: () => {
        mocks.platform.OS = 'ios'
        playNativeHaptic('selection', false)
        playNativeHaptic('selection', true)
        expect(mocks.selection).toHaveBeenCalledTimes(1)
        expect(mocks.android).not.toHaveBeenCalled()
      },
    },
  ], () => {
    vi.clearAllMocks()
    mocks.platform.OS = 'android'
    mocks.app.currentState = 'active'
    enabled = true
  })
})
