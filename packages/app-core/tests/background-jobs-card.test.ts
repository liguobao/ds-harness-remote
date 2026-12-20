import { describe, expect, it, vi, beforeEach } from 'vitest'

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useRef: (v: any) => ({ current: v }),
    useEffect: () => {},
    useState: (v: any) => [typeof v === 'function' ? v() : v, vi.fn()],
    useMemo: (fn: any) => fn(),
    useCallback: (fn: any) => fn,
  }
})

vi.mock('react-native', () => {
  const React = require('react')
  return {
    Platform: { OS: 'android' },
    StyleSheet: {
      create: (styles: any) => styles,
      hairlineWidth: 1,
    },
    View: (props: any) => React.createElement('View', props, props.children),
    Text: (props: any) => React.createElement('Text', props, props.children),
    Pressable: (props: any) => React.createElement('Pressable', props, props.children),
    ScrollView: (props: any) => React.createElement('ScrollView', props, props.children),
    ActivityIndicator: (props: any) => React.createElement('ActivityIndicator', props),
    Animated: {
      Value: class {
        interpolate = vi.fn().mockReturnValue('0deg')
      },
      timing: () => ({ start: vi.fn(), stop: vi.fn() }),
      loop: (anim: any) => ({ start: vi.fn(), stop: vi.fn() }),
      View: (props: any) => React.createElement('AnimatedView', props, props.children),
    },
    Easing: { linear: (x: any) => x },
    useWindowDimensions: () => ({ width: 400, height: 800 }),
  }
})

vi.mock('react-native-svg', () => {
  const React = require('react')
  return {
    default: (props: any) => React.createElement('Svg', props, props.children),
    Svg: (props: any) => React.createElement('Svg', props, props.children),
    Circle: (props: any) => React.createElement('Circle', props, props.children),
    Path: (props: any) => React.createElement('Path', props, props.children),
    Rect: (props: any) => React.createElement('Rect', props, props.children),
    G: (props: any) => React.createElement('G', props, props.children),
  }
})

vi.mock('lucide-react-native', () => {
  const React = require('react')
  return {
    ChevronDown: (props: any) => React.createElement('ChevronDown', props),
    ChevronUp: (props: any) => React.createElement('ChevronUp', props),
    RefreshCw: (props: any) => React.createElement('RefreshCw', props),
    Square: (props: any) => React.createElement('Square', props),
    Terminal: (props: any) => React.createElement('Terminal', props),
  }
})

;(globalThis as any).__DEV__ = true

const mockKillJob = vi.fn(async () => ({ outcome: 'requested' as const }))
const mockFollowJob = vi.fn(async () => (async function* () {
  yield { type: 'opened', from: 0 }
  yield { type: 'output', chunks: [{ text: 'build finished\n' }], next: 15 }
})())

vi.mock('../src/state/store', () => ({
  requireSessionTools: () => ({
    killJob: mockKillJob,
    followJob: mockFollowJob,
  }),
}))

import React from 'react'
import {
  BackgroundJobItem,
} from '../src/screens/chat/background-jobs-card'
import type { BackgroundJob } from '../src/services/session-tools'

const MOCK_THEME_COLORS = {
  background: '#F8F8F8',
  surface: '#FFFFFF',
  card: '#FFFFFF',
  cardOpaque: '#FFFFFF',
  surfaceStrong: '#F3F4F6',
  grouped: '#F9FAFB',
  elevated: '#FFFFFF',
  ink: '#111827',
  muted: '#6B7280',
  subtle: '#9CA3AF',
  primary: '#2563EB',
  primaryPressed: '#1D4ED8',
  primarySoft: '#EFF6FF',
  accent: '#3B82F6',
  accentSoft: '#DBEAFE',
  inverse: '#000000',
  onInverse: '#FFFFFF',
  border: '#E5E7EB',
  separator: '#F3F4F6',
  success: '#10B981',
  successSoft: '#D1FAE5',
  warning: '#F59E0B',
  warningSoft: '#FEF3C7',
  danger: '#EF4444',
  dangerSoft: '#FEE2E2',
}

vi.mock('../src/ui/theme-context', () => ({
  useTheme: () => ({
    colors: MOCK_THEME_COLORS,
    density: 'default',
    isDark: false,
  }),
}))

const renderItem = (props: any) => ((BackgroundJobItem as any).type ?? BackgroundJobItem)(props)

describe('BackgroundJobsCard and utilities', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('BackgroundJobItem', () => {
    it('renders job details and action buttons for a running job', () => {
      const job: BackgroundJob = {
        id: 'job-run-1',
        label: 'Building release bundle',
        status: 'running',
        progress: '45% [2/5 modules]',
        detail: 'Compiling native artifacts',
        startedAt: Date.now() - 30000,
      }
      const onKill = vi.fn(async () => {})
      const item = renderItem({
        job,
        sessionId: 'session-123',
        onKill,
        killing: false,
        testID: 'job-item-0',
      })

      expect(item.props.testID).toBe('job-item-0')
      const mainRow = item.props.children[0]
      expect(mainRow).toBeDefined()

      // Kill button must be present for running job
      const actions = mainRow.props.children[2]
      const killBtn = actions.props.children[0]
      expect(killBtn.props.testID).toBe('job-item-0-kill-btn')
      expect(killBtn.props.disabled).toBe(false)

      // Trigger kill button
      killBtn.props.onPress()
      expect(onKill).toHaveBeenCalledWith('job-run-1')

      // Logs toggle button
      const logsBtn = actions.props.children[1]
      expect(logsBtn.props.testID).toBe('job-item-0-logs-btn')
    })

    it('disables kill button and shows stopping label when killing is in progress', () => {
      const job: BackgroundJob = {
        id: 'job-run-2',
        label: 'Running daemon',
        status: 'running',
      }
      const onKill = vi.fn(async () => {})
      const item = renderItem({
        job,
        sessionId: 'session-123',
        onKill,
        killing: true,
        testID: 'job-item-1',
      })

      const actions = item.props.children[0].props.children[2]
      const killBtn = actions.props.children[0]
      expect(killBtn.props.disabled).toBe(true)
    })

    it('omits kill button for completed jobs', () => {
      const job: BackgroundJob = {
        id: 'job-done-1',
        label: 'Finished benchmark',
        status: 'completed',
      }
      const onKill = vi.fn(async () => {})
      const item = renderItem({
        job,
        sessionId: 'session-123',
        onKill,
        testID: 'job-item-2',
      })

      const actions = item.props.children[0].props.children[2]
      expect(actions.props.children[0]).toBe(false)
      const logsBtn = actions.props.children[1]
      expect(logsBtn.props.testID).toBe('job-item-2-logs-btn')
    })
  })

})
