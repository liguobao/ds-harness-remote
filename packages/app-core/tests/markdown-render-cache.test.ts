import { describe, expect, it, vi } from 'vitest'

const storeState = vi.hoisted(() => {
  ;(globalThis as { __DEV__?: boolean }).__DEV__ = false
  return {
    busyAction: undefined as string | undefined,
    themePreference: 'light' as const,
    chatAppearance: undefined as unknown,
    selectedSession: undefined as { backend?: string } | undefined,
    sessions: [] as { sessionId: string; backend?: string }[],
    retrySendMessage: vi.fn(async () => undefined),
    updateQueueItem: vi.fn(async () => undefined),
  }
})

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useCallback: <T,>(fn: T) => fn,
    useContext: <T,>(context: { _currentValue?: T }) => context._currentValue as T,
    useEffect: () => undefined,
    useMemo: <T,>(factory: () => T) => factory(),
    useRef: <T,>(value: T) => ({ current: value }),
    useState: <T,>(initial: T | (() => T)) => [
      typeof initial === 'function' ? (initial as () => T)() : initial,
      vi.fn(),
    ],
  }
})

vi.mock('react-native', () => ({
  AccessibilityInfo: {
    isReduceMotionEnabled: vi.fn(async () => false),
    addEventListener: vi.fn(() => ({ remove: () => undefined })),
  },
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: vi.fn() },
  Animated: {
    Value: class {
      constructor(public value: number) {}
      interpolate() {
        return this.value
      }
    },
    View: 'Animated.View',
    Text: 'Animated.Text',
    loop: () => ({ start: () => undefined, stop: () => undefined }),
    sequence: () => ({}),
    timing: () => ({}),
  },
  Image: 'Image',
  Linking: {
    openURL: vi.fn(async () => true),
    canOpenURL: vi.fn(async () => true),
  },
  Modal: 'Modal',
  NativeModules: {},
  Platform: {
    OS: 'android',
    select: <T,>(spec: { default?: T; android?: T; ios?: T }) => spec.android ?? spec.default,
  },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    hairlineWidth: 1,
  },
  Text: 'Text',
  TextInput: 'TextInput',
  View: 'View',
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}))

vi.mock('react-native-svg', () => ({
  default: 'Svg',
  Path: 'Path',
  SvgXml: 'SvgXml',
}))

vi.mock('react-native-webview', () => ({
  WebView: 'WebView',
}))

vi.mock('react-native-safe-area-context', () => ({
  SafeAreaView: 'SafeAreaView',
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}))

vi.mock('expo-clipboard', () => ({
  setStringAsync: vi.fn(async () => true),
}))

vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => new Uint8Array(n),
}))

vi.mock('expo-file-system', () => ({}))
vi.mock('expo-file-system/legacy', () => ({}))
vi.mock('expo-secure-store', () => ({}))

vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: vi.fn(async () => undefined),
}))

vi.mock('expo-system-ui', () => ({
  setBackgroundColorAsync: vi.fn(async () => undefined),
}))

vi.mock('expo-blur', () => ({
  BlurView: 'BlurView',
}))

vi.mock('expo-localization', () => ({
  getLocales: () => [{ languageTag: 'zh-CN', languageCode: 'zh' }],
}))

vi.mock('lucide-react-native', () => new Proxy({}, {
  get: (_target, prop) => {
    if (prop === '__esModule') return true
    if (prop === 'then') return undefined
    return String(prop)
  },
  has: (_target, prop) => prop !== 'then',
}))

vi.mock('../src/ui/mermaid/mermaid-block', () => ({
  MermaidBlock: 'MermaidBlock',
}))

vi.mock('../src/screens/intelligent-ui-card', () => ({
  IntelligentUiCard: 'IntelligentUiCard',
}))

vi.mock('../src/state/store', () => ({
  readToolHistoryDetail: vi.fn(),
  useAppStore: Object.assign(
    (selector: (state: typeof storeState) => unknown) => selector(storeState),
    { getState: () => storeState },
  ),
}))

import {
  ChatItemView,
  ChatProcessGroup,
  collectEditedFiles,
} from '../src/screens/chat/messages'
import type { ApprovalActivity, ChatMessage, QuestionActivity, ToolActivity } from '../src/types'

type ElementNode = { type: unknown; props?: Record<string, unknown> }

function renderElementTree(node: unknown): unknown {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(renderElementTree)
  const el = node as ElementNode
  if (typeof el.type === 'function') {
    return renderElementTree((el.type as (props: Record<string, unknown>) => unknown)(el.props ?? {}))
  }
  const memoType = el.type as { type?: unknown } | undefined
  if (memoType !== undefined && typeof memoType === 'object' && typeof memoType.type === 'function') {
    return renderElementTree((memoType.type as (props: Record<string, unknown>) => unknown)(el.props ?? {}))
  }
  if (el.props !== undefined && 'children' in el.props) {
    return { ...el, props: { ...el.props, children: renderElementTree(el.props.children) } }
  }
  return el
}

function collectElements(
  node: unknown,
  predicate: (el: ElementNode) => boolean,
  out: ElementNode[] = [],
): ElementNode[] {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, predicate, out)
    return out
  }
  const el = node as ElementNode
  if (predicate(el)) out.push(el)
  return collectElements(el.props?.children, predicate, out)
}

describe('approval and question busy state', () => {
  it('keeps ChatProcessGroup memo intact on unrelated busyAction updates unless a pending interactive card exists', () => {
    const compare = (ChatProcessGroup as unknown as {
      compare: (prev: Record<string, unknown>, next: Record<string, unknown>) => boolean
    }).compare

    const assistantMsg: ChatMessage = {
      kind: 'message',
      id: 'm1',
      sessionId: 's1',
      createdAt: 1,
      role: 'assistant',
      text: 'done',
    }
    const pendingApproval: ApprovalActivity = {
      kind: 'approval',
      id: 'ap-1',
      approvalId: 'ap-1',
      sessionId: 's1',
      createdAt: 2,
      toolName: 'bash',
    }
    const onApproval = vi.fn(async () => undefined)
    const onQuestion = vi.fn(async () => undefined)
    const shared = {
      artifacts: [],
      updatedArtifacts: [],
      availableUiIds: new Set<string>(),
      isTurnRunning: false,
      onApproval,
      onQuestion,
    }

    expect(compare(
      { ...shared, items: [assistantMsg], busyAction: undefined },
      { ...shared, items: [assistantMsg], busyAction: 'send-message' },
    )).toBe(true)

    expect(compare(
      { ...shared, items: [pendingApproval], busyAction: undefined },
      { ...shared, items: [pendingApproval], busyAction: 'approval:ap-1' },
    )).toBe(false)
  })

  it('subscribes ApprovalCard and QuestionCard to targeted store busyAction when busyAction prop is omitted and preserves explicit overrides', () => {
    const approval: ApprovalActivity = {
      kind: 'approval',
      id: 'ap-42',
      approvalId: 'ap-42',
      sessionId: 's1',
      createdAt: 1,
      toolName: 'write_file',
    }
    const question: QuestionActivity = {
      kind: 'question',
      id: 'q-7',
      sessionId: 's1',
      createdAt: 2,
      questions: [{ id: 'q1', question: 'Continue?' }],
    }
    const onApproval = vi.fn(async () => undefined)
    const onQuestion = vi.fn(async () => undefined)

    const renderButtons = (element: unknown) => {
      const tree = renderElementTree(element)
      return collectElements(tree, el => el.props?.accessibilityRole === 'button')
    }

    // Store-driven when busyAction prop is omitted.
    storeState.busyAction = 'approval:ap-42'
    const approvalBusyTree = renderElementTree(
      (ChatItemView as unknown as { type: (p: unknown) => unknown }).type({
        item: approval,
        compact: false,
        onApproval,
        onQuestion,
      }),
    )
    const approvalBusyIndicators = collectElements(approvalBusyTree, el => el.type === 'ActivityIndicator')
    expect(approvalBusyIndicators.length).toBe(1)

    // Unrelated busyAction must not mark this approval busy.
    storeState.busyAction = 'approval:other'
    const approvalIdleTree = renderElementTree(
      (ChatItemView as unknown as { type: (p: unknown) => unknown }).type({
        item: approval,
        compact: false,
        onApproval,
        onQuestion,
      }),
    )
    expect(collectElements(approvalIdleTree, el => el.type === 'ActivityIndicator').length).toBe(0)

    // Explicit busyAction prop override still works even when store is idle.
    storeState.busyAction = undefined
    const explicitBusyTree = renderElementTree(
      (ChatItemView as unknown as { type: (p: unknown) => unknown }).type({
        item: approval,
        busyAction: 'approval:ap-42',
        compact: false,
        onApproval,
        onQuestion,
      }),
    )
    expect(collectElements(explicitBusyTree, el => el.type === 'ActivityIndicator').length).toBe(1)

    // QuestionCard also reacts to targeted store busyAction when omitted.
    storeState.busyAction = 'question:q-7'
    const questionBusyButtons = renderButtons(
      (ChatItemView as unknown as { type: (p: unknown) => unknown }).type({
        item: question,
        compact: false,
        onApproval,
        onQuestion,
      }),
    )
    expect(questionBusyButtons.some(el => (el.props?.accessibilityState as { busy?: boolean } | undefined)?.busy === true)).toBe(true)

    storeState.busyAction = undefined
  })

  it('collects AGY write_to_file, replace_file_content, and multi_replace_file_content edited files via TargetFile', () => {
    const tool = (id: string, name: string, targetFile: string): ToolActivity => ({
      kind: 'tool',
      id,
      sessionId: 'antigravity:s1',
      toolName: name,
      toolKey: name,
      arguments: JSON.stringify({ TargetFile: targetFile }),
      state: 'finished',
      createdAt: 1000,
    })
    expect(collectEditedFiles([
      tool('1', 'write_to_file', 'src/created.ts'),
      tool('2', 'replace_file_content', 'src/edited-one.ts'),
      tool('3', 'multi_replace_file_content', 'src/edited-two.ts'),
    ])).toEqual([
      { path: 'src/created.ts', action: 'created' },
      { path: 'src/edited-one.ts', action: 'edited' },
      { path: 'src/edited-two.ts', action: 'edited' },
    ])
  })
})
