import { describe, expect, it, vi } from 'vitest'

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useEffect: () => {},
    useState: (initial: unknown) => [initial, vi.fn()],
    useMemo: <T,>(fn: () => T) => fn(),
  }
})

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  View: 'View',
  Text: 'Text',
  Pressable: 'Pressable',
  ActivityIndicator: 'ActivityIndicator',
}))

vi.mock('react-native-svg', () => ({ default: 'Svg' }))
vi.mock('lucide-react-native', () => ({ Square: 'Square' }))
vi.mock('../src/state/store', () => ({ requireSessionTools: vi.fn() }))
vi.mock('../src/ui/theme-context', () => ({
  useTheme: () => ({
    colors: buildThemeFromPalette('blue', 'light'),
    density: 'default',
    isDark: false,
  }),
}))

import { BackgroundJobItem } from '../src/screens/chat/background-jobs-card'
import type { BackgroundJob } from '../src/services/session-tools'
import { buildThemeFromPalette } from '../src/ui/theme'
import { findNodes } from './rendered-node'

function jobActions(job: BackgroundJob, killing = false) {
  const onKill = vi.fn(async () => {})
  const render = (BackgroundJobItem as unknown as { type: typeof BackgroundJobItem }).type
  const item = render({ job, sessionId: 'session-123', onKill, killing, testID: 'job' })
  const buttons = findNodes(item, 'Pressable')
  const action = (id: string) => buttons.find(button => button.props?.testID === id)?.props
  return { buttons, onKill, kill: action('job-kill-btn'), logs: action('job-logs-btn') }
}

describe('BackgroundJobItem', () => {
  const running = {
    id: 'job-run-1',
    label: 'Building release bundle',
    status: 'running',
    progress: '45% [2/5 modules]',
    detail: 'Compiling native artifacts',
    startedAt: Date.now() - 30000,
  } satisfies BackgroundJob

  it('stops the selected running job and offers its logs', () => {
    const { kill, onKill, logs } = jobActions(running)
    expect(kill?.disabled).toBe(false)
    ;(kill!.onPress as () => void)()
    expect(onKill.mock.calls).toEqual([[running.id]])
    expect(logs?.onPress).toBeTypeOf('function')
  })

  it('disables the stop action while a stop is pending', () => {
    const { kill } = jobActions({ id: 'job-run-2', label: 'Running daemon', status: 'running' }, true)
    expect(kill?.disabled).toBe(true)
    expect(jobActions({ ...running, status: 'stopping' }).kill?.disabled).toBe(true)
  })

  it('keeps logs available without a stop action for completed jobs', () => {
    const { buttons, kill, logs } = jobActions({ id: 'job-done-1', label: 'Finished benchmark', status: 'completed' })
    expect(buttons).toHaveLength(1)
    expect(kill).toBeUndefined()
    expect(logs?.onPress).toBeTypeOf('function')
  })
})
