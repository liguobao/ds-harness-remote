import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { createHookHarness } from './hook-harness'

const hookHarness = vi.hoisted(() => ({ current: undefined as ReturnType<typeof createHookHarness> | undefined }))

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  return {
    ...actual,
    memo: <T,>(component: T) => component,
    useRef: <T,>(initial: T) => hookHarness.current!.useRef(initial),
    useState: <T,>(initial: T | (() => T)) => hookHarness.current!.useState(initial),
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => hookHarness.current!.useCallback(fn, deps),
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => hookHarness.current!.useMemo(factory, deps),
  }
})

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    flatten: (style: unknown): Record<string, unknown> => {
      if (!Array.isArray(style)) return (style && typeof style === 'object' ? style : {}) as Record<string, unknown>
      return Object.assign({}, ...style.flat(Infinity).filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object'))
    },
    hairlineWidth: 0.5,
  },
  Text: 'Text',
  View: 'View',
}))

vi.mock('lucide-react-native', () => ({
  Archive: 'Archive',
  LoaderCircle: 'LoaderCircle',
}))

vi.mock('../src/ui/haptics', () => ({
  triggerLightHaptic: vi.fn(),
  triggerMediumHaptic: vi.fn(),
}))

vi.mock('../src/ui/theme-context', () => ({
  useTheme: () => ({ highContrast: false }),
}))

vi.mock('../src/ui/official-menu-icons', () => ({
  OfficialMenuIcons: { pinFill: 'PinFill', ellipsis: 'Ellipsis' },
}))

vi.mock('../src/screens/attention-inbox-sheet', () => ({
  attentionStatusVisual: () => undefined,
}))

vi.mock('../src/screens/chat/handoff-badge', () => ({
  HandoffOriginBadge: 'HandoffOriginBadge',
}))

import type { RemoteSession, WorkspaceView } from '../src/types'
import { buildThemeFromPalette } from '../src/ui/theme'
import { createStyles } from '../src/screens/host-sessions-drawer/styles'
import { SessionListRow } from '../src/screens/host-sessions-drawer/session-list-row'
import { useDrawerDragReorder } from '../src/screens/host-sessions-drawer/use-drawer-drag-reorder'
import type { DrawerSection } from '../src/screens/host-sessions-drawer/types'

function makeSession(sessionId: string, updatedAt: number): RemoteSession {
  return { sessionId, title: sessionId, updatedAt, running: false, blank: false, backend: 'harness' }
}

describe('useDrawerDragReorder and SessionListRow accessibility menu access', () => {
  const harness = createHookHarness()
  hookHarness.current = harness

  beforeEach(() => {
    harness.reset()
  })

  it('opens the session menu without sticking in drag state across synthetic long-press, touch release, drag reorder, cancel, and accessibility actions', async () => {
    const s1 = makeSession('s1', 300)
    const s2 = makeSession('s2', 200)
    const s3 = makeSession('s3', 100)
    const ws: WorkspaceView = {
      workspaceId: 'ws-1',
      title: 'WS 1',
      path: '/repo/ws-1',
      sessionIds: ['s1', 's2', 's3'],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      backend: 'harness',
    }
    const section: DrawerSection = {
      id: 'workspace:harness:ws-1',
      title: 'WS 1',
      total: 3,
      expanded: true,
      data: [s1, s2, s3],
      workspaceId: 'ws-1',
    }

    await runScenarios([
      {
        name: 'synthetic onLongPress without touch events opens menu immediately and never sticks in drag state',
        run: () => {
          harness.reset()
          const dragActiveRef = { current: false }
          const onOpenMenu = vi.fn()
          const updateManualOrders = vi.fn()
          const renderHook = () => useDrawerDragReorder({
            dragActiveRef,
            searchQuery: '',
            sections: [section],
            pinnedSet: new Set(),
            archivedSet: new Set(),
            sessions: [s1, s2, s3],
            backend: 'harness',
            groupBy: 'workspace',
            backendWorkspaces: [ws],
            orderBy: 'updated',
            manualOrders: {},
            updateManualOrders,
            onOpenMenu,
          })

          let hook = harness.flush(renderHook)
          // Screen readers / keyboard trigger onLongPress without onTouchStart/onTouchEnd.
          hook.handleRowLongPress(s1, section.id, section.id, 0, false)
          hook = harness.flush(renderHook)
          expect(onOpenMenu).toHaveBeenCalledTimes(1)
          expect(onOpenMenu).toHaveBeenCalledWith(s1)
          expect(dragActiveRef.current).toBe(false)
          expect(hook.dragState).toBeNull()
          expect(updateManualOrders).not.toHaveBeenCalled()
        },
      },
      {
        name: 'stationary touch long-press opens menu on touchEnd and clears touchActive for later synthetic long-press',
        run: () => {
          harness.reset()
          const dragActiveRef = { current: false }
          const onOpenMenu = vi.fn()
          const renderHook = () => useDrawerDragReorder({
            dragActiveRef,
            searchQuery: '',
            sections: [section],
            pinnedSet: new Set(),
            archivedSet: new Set(),
            sessions: [s1, s2, s3],
            backend: 'harness',
            groupBy: 'workspace',
            backendWorkspaces: [ws],
            orderBy: 'updated',
            manualOrders: {},
            updateManualOrders: vi.fn(),
            onOpenMenu,
          })

          let hook = harness.flush(renderHook)
          // Normal tap first to verify touchEnd resets touchActiveRef even when not dragging.
          hook.handleRowTouchStart(100)
          hook.handleRowTouchEnd(s1, section.id, false)

          // Stationary touch long-press enters drag state while held, then opens menu on release.
          hook.handleRowTouchStart(100)
          hook.handleRowLongPress(s2, section.id, section.id, 1, false)
          expect(dragActiveRef.current).toBe(true)
          hook = harness.flush(renderHook)
          expect(hook.dragState?.sessionId).toBe('s2')

          hook.handleRowTouchEnd(s2, section.id, false)
          hook = harness.flush(renderHook)
          expect(onOpenMenu).toHaveBeenCalledTimes(1)
          expect(onOpenMenu).toHaveBeenCalledWith(s2)
          expect(dragActiveRef.current).toBe(false)
          expect(hook.dragState).toBeNull()

          // Subsequent synthetic long-press still opens immediately without entering drag state.
          hook.handleRowLongPress(s3, section.id, section.id, 2, false)
          hook = harness.flush(renderHook)
          expect(onOpenMenu).toHaveBeenCalledTimes(2)
          expect(onOpenMenu).toHaveBeenLastCalledWith(s3)
          expect(dragActiveRef.current).toBe(false)
          expect(hook.dragState).toBeNull()
        },
      },
      {
        name: 'vertical touch drag reorder commits manual order without opening menu',
        run: () => {
          harness.reset()
          const dragActiveRef = { current: false }
          const onOpenMenu = vi.fn()
          const updateManualOrders = vi.fn()
          const renderHook = () => useDrawerDragReorder({
            dragActiveRef,
            searchQuery: '',
            sections: [section],
            pinnedSet: new Set(),
            archivedSet: new Set(),
            sessions: [s1, s2, s3],
            backend: 'harness',
            groupBy: 'workspace',
            backendWorkspaces: [ws],
            orderBy: 'updated',
            manualOrders: {},
            updateManualOrders,
            onOpenMenu,
          })

          let hook = harness.flush(renderHook)
          hook.handleRowTouchStart(100)
          hook.handleRowLongPress(s1, section.id, section.id, 0, false)
          hook.handleRowTouchMove(s1, section.id, 200)
          hook.handleRowTouchEnd(s1, section.id, false)
          hook = harness.flush(renderHook)
          expect(onOpenMenu).not.toHaveBeenCalled()
          expect(updateManualOrders).toHaveBeenCalledWith(section.id, ['s2', 's3', 's1'], true)
          expect(dragActiveRef.current).toBe(false)
          expect(hook.dragState).toBeNull()
        },
      },
      {
        name: 'touch cancel clears drag and touch state without opening menu',
        run: () => {
          harness.reset()
          const dragActiveRef = { current: false }
          const onOpenMenu = vi.fn()
          const renderHook = () => useDrawerDragReorder({
            dragActiveRef,
            searchQuery: '',
            sections: [section],
            pinnedSet: new Set(),
            archivedSet: new Set(),
            sessions: [s1, s2, s3],
            backend: 'harness',
            groupBy: 'workspace',
            backendWorkspaces: [ws],
            orderBy: 'updated',
            manualOrders: {},
            updateManualOrders: vi.fn(),
            onOpenMenu,
          })

          let hook = harness.flush(renderHook)
          hook.handleRowTouchStart(100)
          hook.handleRowLongPress(s1, section.id, section.id, 0, false)
          hook.handleRowTouchCancel()
          hook = harness.flush(renderHook)
          expect(onOpenMenu).not.toHaveBeenCalled()
          expect(dragActiveRef.current).toBe(false)
          expect(hook.dragState).toBeNull()
        },
      },
      {
        name: 'SessionListRow accessibilityActions invokes onOpenMenu and clears any active drag state',
        run: () => {
          harness.reset()
          const dragActiveRef = { current: false }
          const onOpenMenu = vi.fn()
          const renderHook = () => useDrawerDragReorder({
            dragActiveRef,
            searchQuery: '',
            sections: [section],
            pinnedSet: new Set(),
            archivedSet: new Set(),
            sessions: [s1, s2, s3],
            backend: 'harness',
            groupBy: 'workspace',
            backendWorkspaces: [ws],
            orderBy: 'updated',
            manualOrders: {},
            updateManualOrders: vi.fn(),
            onOpenMenu,
          })

          let hook = harness.flush(renderHook)
          const colors = buildThemeFromPalette('blue', 'light')
          const styles = createStyles(colors)
          const rowEl = SessionListRow({
            item: s1,
            displayTitle: 'Session 1',
            sectionId: section.id,
            accountKey: section.id,
            index: 0,
            isSelected: false,
            indented: true,
            animateRunning: false,
            scheme: 'light',
            isPinned: false,
            isArchived: false,
            depth: 0,
            isDragging: false,
            dropAbove: false,
            dropBelow: false,
            timeStr: '2m',
            language: 'zh-CN',
            styles,
            colors,
            onPress: vi.fn(),
            onLongPress: hook.handleRowLongPress,
            onOpenMenu: hook.handleRowOpenMenu,
            onTouchStart: hook.handleRowTouchStart,
            onTouchMove: hook.handleRowTouchMove,
            onTouchEnd: hook.handleRowTouchEnd,
            onTouchCancel: hook.handleRowTouchCancel,
          }) as unknown as {
            props: {
              accessibilityActions: Array<{ name: string; label: string }>
              onAccessibilityAction: (event: { nativeEvent: { actionName: string } }) => void
            }
          }

          expect(rowEl.props.accessibilityActions.map(a => a.name)).toContain('moreActions')
          expect(rowEl.props.accessibilityActions.map(a => a.name)).toContain('longpress')

          // Even if a touch drag is active, invoking an accessibility action clears it and opens menu.
          hook.handleRowTouchStart(100)
          hook.handleRowLongPress(s1, section.id, section.id, 0, false)
          expect(dragActiveRef.current).toBe(true)
          rowEl.props.onAccessibilityAction({ nativeEvent: { actionName: 'moreActions' } })
          hook = harness.flush(renderHook)
          expect(onOpenMenu).toHaveBeenCalledTimes(1)
          expect(onOpenMenu).toHaveBeenCalledWith(s1)
          expect(dragActiveRef.current).toBe(false)
          expect(hook.dragState).toBeNull()
        },
      },
    ])
  })
})
