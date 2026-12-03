import { describe, expect, it, vi, beforeEach } from 'vitest'

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  const hookOrder: string[] = []
  ;(globalThis as any).__dshChecklistHookOrder = hookOrder
  return {
    ...actual,
    useRef: (v: any) => { hookOrder.push('useRef'); return { current: v } },
    useEffect: () => { hookOrder.push('useEffect') },
    useState: (v: any) => { hookOrder.push('useState'); return [typeof v === 'function' ? v() : v, vi.fn()] },
    useMemo: (fn: any) => { hookOrder.push('useMemo'); return fn() },
    useCallback: (fn: any) => { hookOrder.push('useCallback'); return fn },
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
    G: (props: any) => React.createElement('G', props, props.children),
  }
})

vi.mock('lucide-react-native', () => {
  const React = require('react')
  return {
    ChevronDown: (props: any) => React.createElement('ChevronDown', props),
    ChevronUp: (props: any) => React.createElement('ChevronUp', props),
  }
})

import React from 'react'
import {
  TaskProgressChecklist,
  formatTaskProgress,
  taskStatusGlyphKind,
  type TodoItem,
} from '../src/screens/chat/task-progress-checklist'
import { processDetail } from '../src/screens/chat-process'
import type { ToolActivity } from '../src/types'

function collectElementText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectElementText).join(' ')
  if (!node || typeof node !== 'object') return ''
  const children = (node as { props?: { children?: unknown } }).props?.children
  return collectElementText(children)
}

const renderChecklist = (props: any) => ((TaskProgressChecklist as any).type ?? TaskProgressChecklist)(props)

const MOCK_THEME_COLORS = {
  card: '#FFFFFF',
  border: '#E5E7EB',
  separator: '#F3F4F6',
  surfaceStrong: '#F9FAFB',
  ink: '#111827',
  muted: '#6B7280',
  primary: '#1677FF',
  success: '#10B981',
} as const

vi.mock('../src/ui/theme-context', () => ({
  useTheme: () => ({
    colors: MOCK_THEME_COLORS,
    isDark: false,
  }),
}))

const THREE_STEPS_PLAN: TodoItem[] = [
  { content: '分析需求并检查代码结构', status: 'pending' },
  { content: '实现 Task Progress Checklist 组件与样式', status: 'pending' },
  { content: '运行单元测试与端到端实测验证', status: 'pending' },
]

describe('Task Progress Checklist (任务进度清单)', () => {
  describe('Pure derivation helpers', () => {
    it('maps task statuses to glyph kinds', () => {
      expect(taskStatusGlyphKind('pending')).toBe('hollow-circle')
      expect(taskStatusGlyphKind('in_progress')).toBe('blue-circle')
      expect(taskStatusGlyphKind('completed')).toBe('checkmark')
    })

    it('derives 0/n progress when no tasks are completed', () => {
      const result = formatTaskProgress(THREE_STEPS_PLAN)
      expect(result.done).toBe(0)
      expect(result.total).toBe(3)
      expect(result.progressText).toBe('0/3')
      expect(result.activeItem).toBeNull()
    })

    it('derives active item and updated progress text when steps advance', () => {
      const intermediate: TodoItem[] = [
        { content: 'Step 1', status: 'completed' },
        { content: 'Step 2', status: 'in_progress' },
        { content: 'Step 3', status: 'pending' },
      ]
      const result = formatTaskProgress(intermediate)
      expect(result.done).toBe(1)
      expect(result.total).toBe(3)
      expect(result.progressText).toBe('1/3')
      expect(result.activeItem?.content).toBe('Step 2')
    })
  })

  describe('TaskProgressChecklist 组件生命周期与结构', () => {
    it('returns null when todos list is empty', () => {
      const hookOrder = (globalThis as any).__dshChecklistHookOrder as string[]
      hookOrder.length = 0
      const element = renderChecklist({ todos: [] })
      const emptyHooks = [...hookOrder]
      expect(element).toBeNull()

      hookOrder.length = 0
      const populated = renderChecklist({ todos: THREE_STEPS_PLAN })
      const populatedHooks = [...hookOrder]
      expect(populated).not.toBeNull()
      expect(emptyHooks).toEqual(populatedHooks)
    })

    it('supports folding and unfolding (折叠展开：可以收起或查看详细任务)', () => {
      const onToggle = vi.fn()
      const collapsed = renderChecklist({
        todos: THREE_STEPS_PLAN,
        expanded: false,
        onToggle,
      })
      // When collapsed, detailed content is not mounted
      expect(collapsed.props.children[1]).toBeFalsy()

      const expanded = renderChecklist({
        todos: THREE_STEPS_PLAN,
        expanded: true,
        onToggle,
      })
      expect(expanded.props.children[1]).toBeTruthy()

      // Header on click triggers onToggle
      collapsed.props.children[0].props.onPress()
      expect(onToggle).toHaveBeenCalledTimes(1)
    })

    it('renders progressive completion counts across pending, in-progress, and completed states', () => {
      const initialTree = renderChecklist({
        todos: THREE_STEPS_PLAN,
        expanded: false,
      })
      expect(collectElementText(initialTree)).toContain('0/3')

      const inProgressTodos: TodoItem[] = [
        { content: THREE_STEPS_PLAN[0]!.content, status: 'completed' },
        { content: THREE_STEPS_PLAN[1]!.content, status: 'in_progress' },
        { content: THREE_STEPS_PLAN[2]!.content, status: 'pending' },
      ]
      const midTree = renderChecklist({
        todos: inProgressTodos,
        expanded: true,
      })
      const midText = collectElementText(midTree)
      expect(midText).toContain('1/3')
      expect(midText).toContain(THREE_STEPS_PLAN[1]!.content)

      const doneTodos: TodoItem[] = THREE_STEPS_PLAN.map((item) => ({ ...item, status: 'completed' }))
      const doneTree = renderChecklist({
        todos: doneTodos,
        expanded: false,
      })
      expect(collectElementText(doneTree)).toContain('3/3')
    })
  })

  describe('chatProcess processDetail for todo_write', () => {
    it('summarizes todo_write arguments matching planSummary specification', () => {
      const toolPending: ToolActivity = {
        kind: 'tool',
        id: 't1',
        sessionId: 's1',
        toolName: 'todo_write',
        state: 'running',
        createdAt: 1000,
        arguments: JSON.stringify({
          todos: [
            { content: '搭建骨架', status: 'pending' },
            { content: '编写代码', status: 'pending' },
            { content: '验收测试', status: 'pending' },
          ],
        }),
      }
      expect(processDetail(toolPending)).toBe('0/3')

      const toolActive: ToolActivity = {
        kind: 'tool',
        id: 't2',
        sessionId: 's1',
        toolName: 'todo_write',
        state: 'running',
        createdAt: 2000,
        arguments: JSON.stringify({
          todos: [
            { content: '搭建骨架', status: 'completed' },
            { content: '编写代码', status: 'in_progress' },
            { content: '验收测试', status: 'pending' },
          ],
        }),
      }
      expect(processDetail(toolActive)).toBe('1/3 · 编写代码')
    })
  })
})
