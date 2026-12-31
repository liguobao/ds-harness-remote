import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { ChatItem, ChatMessage, RemoteSession, ToolActivity } from '../src/types'

vi.hoisted(() => {
  ;(globalThis as { __DEV__?: boolean }).__DEV__ = false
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
      interpolate() { return this.value }
    },
    View: 'Animated.View',
    Text: 'Animated.Text',
    loop: () => ({ start: () => undefined, stop: () => undefined }),
    sequence: () => ({}),
    timing: () => ({}),
  },
  Image: 'Image',
  Linking: { openURL: vi.fn(async () => true), canOpenURL: vi.fn(async () => true) },
  Modal: 'Modal',
  NativeModules: {},
  Platform: { OS: 'android', select: <T,>(spec: { default?: T; android?: T; ios?: T }) => spec.android ?? spec.default },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  Text: 'Text',
  TextInput: 'TextInput',
  View: 'View',
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}))

vi.mock('react-native-svg', () => ({ default: 'Svg', Path: 'Path', SvgXml: 'SvgXml' }))
vi.mock('react-native-webview', () => ({ WebView: 'WebView' }))
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaView: 'SafeAreaView',
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}))
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn(async () => true) }))
vi.mock('expo-crypto', () => ({ getRandomBytes: (n: number) => new Uint8Array(n) }))
vi.mock('expo-file-system', () => ({}))
vi.mock('expo-file-system/legacy', () => ({}))
vi.mock('expo-secure-store', () => ({}))
vi.mock('expo-haptics', () => ({ ImpactFeedbackStyle: { Light: 'light' }, impactAsync: vi.fn(async () => undefined) }))
vi.mock('expo-system-ui', () => ({ setBackgroundColorAsync: vi.fn(async () => undefined) }))
vi.mock('expo-blur', () => ({ BlurView: 'BlurView' }))
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-US', languageCode: 'en' }] }))
vi.mock('lucide-react-native', () => new Proxy({}, {
  get: (_target, prop) => (prop === '__esModule' ? true : prop === 'then' ? undefined : String(prop)),
  has: (_target, prop) => prop !== 'then',
}))
vi.mock('../src/ui/mermaid/mermaid-block', () => ({ MermaidBlock: 'MermaidBlock' }))
vi.mock('../src/state/store', () => ({
  useAppStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector({}),
    { getState: () => ({}) },
  ),
}))

import { isSubagentSession } from '../src/lib/session-kind'
import { aggregateTurnUsageByTurn } from '../src/screens/chat-process'
import {
  chunkTranscriptSections,
  isSectionLive,
  type DisplayChatSection,
} from '../src/screens/chat/transcript-chunks'
import {
  createTranscriptDeriver,
  type TranscriptDerivationResult,
} from '../src/screens/chat/transcript-derivation'
import { codexChildSessions } from '../src/services/codex-subagents'
import { mergeCodexLive } from '../src/services/codex'
import { applyCursorFrame } from '../src/services/cursor'
import { applyMuxFrame, hasVisibleMessageText } from '../src/state/event-reducer'
import {
  chatSections,
  inboxQueuedItems,
  inboxRpcIds,
  mergeReplyReasoning,
  prependHistory,
  type ChatSection,
} from '../src/state/message-helpers'
import type { SectionArtifacts } from '../src/screens/chat/use-session-ui-artifacts'
import { placeUiArtifacts, projectUiArtifacts } from '../src/state/ui-artifacts'
import { extractReferencedFiles, parseMarkdownBlocks } from '../src/ui/markdown'

const parseBlocks = (text: string) => parseMarkdownBlocks(text)

/** Reference full-scan implementation matching the pre-optimization pipeline. */
function createFullReferenceDeriver(options: {
  hostId: string | undefined
  sessionId: string | undefined
  backend: RemoteSession['backend'] | undefined
}) {
  const liveTurnKeys = new Set<string>()
  const cache = new WeakMap<ChatSection, readonly DisplayChatSection[]>()
  let prevSections: ChatSection[] = []

  return ({
    session,
    sessions,
    messages,
  }: {
    session: RemoteSession | undefined
    sessions: readonly RemoteSession[]
    messages: ChatItem[]
  }): TranscriptDerivationResult => {
    const running = session?.running === true
    const idleSubmissionIds = new Set(running ? [] : messages.flatMap(item =>
      item.kind === 'message' && item.submittedWhileIdle && item.requestRpcId !== undefined ? [item.requestRpcId] : []))
    const visibleMessages = (options.backend === 'codex' ? mergeReplyReasoning(messages) : messages).filter(item =>
      item.kind !== 'message' || (item.role !== 'system' && !item.context && !item.usageOnly && (item.sendState !== 'queued'
        || (item.requestRpcId !== undefined && idleSubmissionIds.has(item.requestRpcId)))
        && (
          hasVisibleMessageText(item.text)
          || hasVisibleMessageText(item.reasoning ?? '')
          || (item.images?.length ?? 0) > 0
          || (item.files?.length ?? 0) > 0
          || item.turnEnd !== undefined
        )))
    const visibleSections = chatSections(visibleMessages, prevSections)
    prevSections = visibleSections
    for (let i = 0; i < visibleSections.length; i += 1) {
      if (isSectionLive(visibleSections[i]!, i === visibleSections.length - 1, running)) {
        liveTurnKeys.add(visibleSections[i]!.key)
      }
    }
    const chunkedSections = chunkTranscriptSections(visibleSections, {
      backend: options.backend,
      parseBlocks,
      extractFiles: extractReferencedFiles,
      liveTurnKeys,
      isSessionRunning: running,
      cache,
    })
    const turnUsageByTurn = aggregateTurnUsageByTurn(messages)
    const supportsUi = options.hostId !== undefined && options.sessionId !== undefined
      && (options.backend === undefined || options.backend === 'harness')
    const rawArtifacts = supportsUi ? projectUiArtifacts(messages, options.hostId!, options.sessionId!) : []
    const uiBySection: Map<string, SectionArtifacts> = supportsUi ? placeUiArtifacts(rawArtifacts, visibleSections) : new Map()
    const visibleUiIds = new Set([...uiBySection.values()].flatMap(v => v.cards.map(c => c.uiId)))
    const inboxProjection = (session?.projections?.values as Record<string, unknown> | undefined)?.inbox
    const inboxItems = inboxProjection === undefined ? [] : inboxQueuedItems(inboxProjection)
      .filter(item => item.rpcId === undefined || !idleSubmissionIds.has(item.rpcId))
    const adopted = inboxRpcIds(inboxProjection)
    const pending = messages.flatMap(item => item.kind === 'message' && item.role === 'user' && item.sendState === 'queued'
      && (item.requestRpcId === undefined || !idleSubmissionIds.has(item.requestRpcId))
      && item.queuedAdopted !== true
      && (item.requestRpcId === undefined || !adopted.has(item.requestRpcId)) ? [{ preview: item.text }] : [])
    const queueItems = [...inboxItems, ...pending]
    const childSessions = options.backend === 'codex' && session !== undefined
      ? codexChildSessions(session, messages)
      : sessions.filter(item => isSubagentSession(item) && item.parentSessionId === session?.sessionId)

    return {
      visibleMessages,
      visibleSections,
      chunkedSections,
      turnUsageByTurn,
      uiBySection,
      visibleUiIds,
      queueItems,
      childSessions,
    }
  }
}

function assertEquivalent(actual: TranscriptDerivationResult, expected: TranscriptDerivationResult, label: string) {
  expect(actual.visibleMessages, `${label}: visibleMessages`).toEqual(expected.visibleMessages)
  expect(actual.visibleSections, `${label}: visibleSections`).toEqual(expected.visibleSections)
  expect(actual.chunkedSections, `${label}: chunkedSections`).toEqual(expected.chunkedSections)
  expect([...actual.turnUsageByTurn.entries()], `${label}: turnUsageByTurn`).toEqual([...expected.turnUsageByTurn.entries()])
  expect([...actual.uiBySection.entries()], `${label}: uiBySection`).toEqual([...expected.uiBySection.entries()])
  expect([...actual.visibleUiIds], `${label}: visibleUiIds`).toEqual([...expected.visibleUiIds])
  expect(actual.queueItems, `${label}: queueItems`).toEqual(expected.queueItems)
  expect(actual.childSessions, `${label}: childSessions`).toEqual(expected.childSessions)
}

function richMarkdown(turn: number): string {
  return [
    `## Turn ${turn} Report`,
    '',
    `Inspect [file-${turn}.ts](/workspace/src/file-${turn}.ts) and [README.md](/workspace/README.md).`,
    '',
    '| Key | Value |',
    '| --- | --- |',
    `| Step | ${turn} |`,
    '| Status | ok |',
    '',
    '```ts',
    `export const turn${turn} = ${turn}`,
    '```',
    '',
    '- Checked reasoning',
    '- Checked tool grouping',
    '',
    `Done with turn ${turn}.`,
  ].join('\n')
}

function buildLongHistory(turns: number, backend: 'harness' | 'codex' | 'hermes'): {
  session: RemoteSession
  messages: ChatItem[]
  nextTurn: number
  nextSeq: number
} {
  const sessionId = backend === 'codex' ? 'codex:t-eq' : backend === 'hermes' ? 'hermes:s-eq' : 's-eq'
  const messages: ChatItem[] = []
  let seq = 1
  for (let turn = 1; turn <= turns; turn += 1) {
    const turnId = `t-${turn}`
    const createdAt = 1_700_000_000_000 + seq * 100
    messages.push({
      kind: 'message',
      id: `u-${turn}`,
      sessionId,
      role: 'user',
      text: `Prompt ${turn} for /workspace/src/file-${turn}.ts`,
      createdAt,
      nativeSeq: seq++,
      ...(turn % 5 === 0 ? { files: [{ path: `/workspace/src/file-${turn}.ts`, name: `file-${turn}.ts`, source: 'reference' as const }] } : {}),
    })
    if (backend === 'codex') {
      messages.push({
        kind: 'message',
        id: `r-${turn}`,
        sessionId,
        role: 'assistant',
        text: '',
        reasoning: `Reasoning step ${turn}`,
        turn: turnId,
        replyGroup: turnId,
        createdAt: createdAt + 10,
        nativeSeq: seq++,
      })
    }
    messages.push({
      kind: 'tool',
      id: `tool-${turn}`,
      sessionId,
      toolName: backend === 'codex' && turn % 4 === 0 ? 'codex.subagent' : 'read_file',
      toolKey: backend === 'codex' && turn % 4 === 0 ? 'codex.subagent' : 'read_file',
      state: 'finished',
      turn: turnId,
      createdAt: createdAt + 20,
      nativeSeq: seq++,
      arguments: backend === 'codex' && turn % 4 === 0
        ? JSON.stringify({ agentThreadId: `sub-${turn}`, agentPath: `/root/sub-${turn}`, kind: 'completed' })
        : JSON.stringify({ path: `/workspace/src/file-${turn}.ts` }),
      summary: `read file-${turn}.ts`,
    })
    if (backend === 'harness' && turn === 2) {
      messages.push({
        kind: 'tool',
        id: 'ui-1',
        sessionId,
        toolName: 'ui_render',
        toolKey: 'ui_render',
        state: 'finished',
        turn: turnId,
        createdAt: createdAt + 25,
        nativeSeq: seq++,
        arguments: JSON.stringify({
          title: 'Summary Card',
          root: 'root',
          components: [{ id: 'root', type: 'Card', children: [] }],
        }),
        uiResultMeta: { ok: true },
      })
    }
    messages.push({
      kind: 'message',
      id: `uonly-${turn}`,
      sessionId,
      role: 'assistant',
      text: '',
      usageOnly: true,
      turn: turnId,
      replyGroup: turnId,
      createdAt: createdAt + 30,
      nativeSeq: seq++,
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    })
    messages.push({
      kind: 'message',
      id: `a-${turn}`,
      sessionId,
      role: 'assistant',
      text: turn % 3 === 0 ? richMarkdown(turn) : `Answer ${turn} referencing [file-${turn}.ts](/workspace/src/file-${turn}.ts).`,
      reasoning: backend === 'harness' ? `Harness thought ${turn}` : undefined,
      turn: turnId,
      replyGroup: turnId,
      createdAt: createdAt + 40,
      nativeSeq: seq++,
      usage: { inputTokens: 300, outputTokens: 80, totalTokens: 380 },
      turnEnd: { reason: 'completed', time: createdAt + 50 },
    })
  }

  const nextTurn = turns + 1
  messages.push({
    kind: 'message',
    id: `u-${nextTurn}`,
    sessionId,
    role: 'user',
    text: 'Stream the active turn with tools, reasoning, and final reply.',
    createdAt: 1_700_000_000_000 + seq * 100,
    nativeSeq: seq++,
  })

  return {
    session: { sessionId, backend, title: 'Eq Session', running: true, blank: false, updatedAt: 1 },
    messages,
    nextTurn,
    nextSeq: seq,
  }
}

describe('incremental transcript derivation equivalence (#1194)', () => {
  it('matches full recomputation per event across Harness streaming, tools, ui_patch, usage, turnEnd, and next turn', () => {
    const { session, messages: initial, nextTurn, nextSeq } = buildLongHistory(60, 'harness')
    const deriver = createTranscriptDeriver({
      hostId: 'host-1',
      sessionId: session.sessionId,
      backend: session.backend,
      parseBlocks,
      extractFiles: extractReferencedFiles,
    })
    const reference = createFullReferenceDeriver({
      hostId: 'host-1',
      sessionId: session.sessionId,
      backend: session.backend,
    })

    let messages = initial
    let currentSession = session
    let seq = nextSeq
    const turnId = `t-${nextTurn}`

    const step = (label: string, nextMessages: ChatItem[], nextSession = currentSession) => {
      messages = nextMessages
      currentSession = nextSession
      const actual = deriver({ session: currentSession, sessions: [currentSession], messages })
      const expected = reference({ session: currentSession, sessions: [currentSession], messages })
      assertEquivalent(actual, expected, label)
      return actual
    }

    const base = step('initial mount', messages)
    const prefixSectionCount = base.visibleSections.length - 1
    const prefixChunkCount = base.chunkedSections.length - 1

    // Reasoning and text streaming deltas must reuse settled prefix references.
    let latest = base
    for (let i = 0; i < 8; i += 1) {
      const next = applyMuxFrame(messages, {
        type: 'mux.frame',
        streamId: 's',
        payload: {
          type: 'session/event',
          sessionId: session.sessionId,
          event: {
            type: 'assistant/chunk',
            seq: seq++,
            time: 2_000_000 + i,
            data: {
              turn: turnId,
              step: 1,
              chunk: { type: i < 3 ? 'reasoning-delta' : 'text-delta', text: `chunk-${i} ` },
            },
          },
        },
      } as never, true)
      latest = step(`delta-${i}`, next)
      expect(latest.visibleSections[0]).toBe(base.visibleSections[0])
      expect(latest.chunkedSections[prefixChunkCount - 1]).toBe(base.chunkedSections[prefixChunkCount - 1])
      expect(latest.turnUsageByTurn).toBe(base.turnUsageByTurn)
      expect(latest.uiBySection).toBe(base.uiBySection)
      expect(latest.visibleUiIds).toBe(base.visibleUiIds)
    }

    // Adding a tool call and completing it stays incremental on prefix sections & UI.
    const toolStarted = applyMuxFrame(messages, {
      type: 'mux.frame',
      streamId: 's',
      payload: {
        type: 'session/event',
        sessionId: session.sessionId,
        event: {
          type: 'tool/call',
          seq: seq++,
          time: 2_000_100,
          data: { turn: turnId, callId: 'live-tool-1', toolName: 'read_file', arguments: '{"path":"/workspace/a.ts"}' },
        },
      },
    } as never, true)
    latest = step('tool-call', toolStarted)
    expect(latest.visibleSections[prefixSectionCount - 1]).toBe(base.visibleSections[prefixSectionCount - 1])
    expect(latest.uiBySection).toBe(base.uiBySection)

    const toolFinished = applyMuxFrame(messages, {
      type: 'mux.frame',
      streamId: 's',
      payload: {
        type: 'session/event',
        sessionId: session.sessionId,
        event: {
          type: 'tool/result',
          seq: seq++,
          time: 2_000_110,
          data: { turn: turnId, callId: 'live-tool-1', toolName: 'read_file', output: 'done' },
        },
      },
    } as never, true)
    latest = step('tool-result', toolFinished)
    expect(latest.uiBySection).toBe(base.uiBySection)

    // Cross-turn `ui_patch` in the active tail must update UI placement & version identically.
    const patchCall = applyMuxFrame(messages, {
      type: 'mux.frame',
      streamId: 's',
      payload: {
        type: 'session/event',
        sessionId: session.sessionId,
        event: {
          type: 'tool/call',
          seq: seq++,
          time: 2_000_120,
          data: {
            turn: turnId,
            callId: 'ui-patch-1',
            toolName: 'ui_patch',
            arguments: JSON.stringify({ uiId: 'ui-1', baseVersion: 1, ops: [] }),
          },
        },
      },
    } as never, true)
    step('ui-patch-call', patchCall)

    const patchResult = applyMuxFrame(messages, {
      type: 'mux.frame',
      streamId: 's',
      payload: {
        type: 'session/event',
        sessionId: session.sessionId,
        event: {
          type: 'tool/result',
          seq: seq++,
          time: 2_000_130,
          data: {
            turn: turnId,
            callId: 'ui-patch-1',
            toolName: 'ui_patch',
            meta: {
              ok: true,
              ui: {
                uiId: 'ui-1',
                version: 2,
                title: 'Updated Card',
                root: 'root',
                components: [{ id: 'root', type: 'Card', children: [] }],
              },
            },
          },
        },
      },
    } as never, true)
    const afterPatch = step('ui-patch-result', patchResult)
    expect(afterPatch.uiBySection.size).toBeGreaterThan(0)

    // Final assistant message with usage, then turn/end + running=false.
    const finalMsg = applyMuxFrame(messages, {
      type: 'mux.frame',
      streamId: 's',
      payload: {
        type: 'session/event',
        sessionId: session.sessionId,
        event: {
          type: 'assistant/message',
          seq: seq++,
          time: 2_000_140,
          data: {
            turn: turnId,
            step: 2,
            id: 'a-final',
            text: richMarkdown(nextTurn),
            usage: { inputTokens: 400, outputTokens: 120, totalTokens: 520 },
          },
        },
      },
    } as never, true)
    step('final-assistant-message', finalMsg)

    const ended = applyMuxFrame(messages, {
      type: 'mux.frame',
      streamId: 's',
      payload: {
        type: 'session/event',
        sessionId: session.sessionId,
        event: {
          type: 'turn/end',
          seq: seq++,
          time: 2_000_150,
          data: { turn: turnId, reason: 'completed' },
        },
      },
    } as never, true)
    step('turn-end', ended, { ...currentSession, running: false })

    // Next user turn advances prefix split cleanly.
    const nextUser = applyMuxFrame(messages, {
      type: 'mux.frame',
      streamId: 's',
      payload: {
        type: 'session/event',
        sessionId: session.sessionId,
        event: {
          type: 'user/message',
          seq: seq++,
          time: 2_000_200,
          data: { id: 'u-next', message: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Next turn' }] } },
        },
      },
    } as never, true)
    step('next-user-turn', nextUser, { ...currentSession, running: true })
  })

  it('matches full recomputation per event for Codex reasoning merge, subagents, and ACP streaming', () => {
    // 1. Codex stream
    const codex = buildLongHistory(40, 'codex')
    const codexDeriver = createTranscriptDeriver({
      hostId: 'host-1',
      sessionId: codex.session.sessionId,
      backend: 'codex',
      parseBlocks,
      extractFiles: extractReferencedFiles,
    })
    const codexRef = createFullReferenceDeriver({
      hostId: 'host-1',
      sessionId: codex.session.sessionId,
      backend: 'codex',
    })

    let codexMessages = codex.messages
    const turnId = `t-${codex.nextTurn}`
    const checkCodex = (label: string, next: ChatItem[], running = true) => {
      codexMessages = next
      const session = { ...codex.session, running }
      const actual = codexDeriver({ session, sessions: [session], messages: codexMessages })
      const expected = codexRef({ session, sessions: [session], messages: codexMessages })
      assertEquivalent(actual, expected, `codex:${label}`)
      return actual
    }

    const codexBase = checkCodex('mount', codexMessages)
    const afterReason = checkCodex('reasoning-placeholder', mergeCodexLive(codexMessages, [{
      kind: 'message',
      id: 'cx-r-1',
      sessionId: codex.session.sessionId,
      role: 'assistant',
      text: '',
      reasoning: 'Analyzing files',
      turn: turnId,
      replyGroup: turnId,
      streaming: true,
      streamingPhase: 'reasoning',
      createdAt: 2_000_010,
    }]))
    expect(afterReason.childSessions).toBe(codexBase.childSessions)

    // Reply arrives and folds the reasoning placeholder into the answer.
    const afterReply = checkCodex('reply-absorbs-reasoning', mergeCodexLive(codexMessages, [{
      kind: 'message',
      id: 'cx-a-1',
      sessionId: codex.session.sessionId,
      role: 'assistant',
      text: 'Here is the answer',
      turn: turnId,
      replyGroup: turnId,
      streaming: true,
      streamingPhase: 'text',
      createdAt: 2_000_020,
    }]))
    expect(afterReply.childSessions).toBe(codexBase.childSessions)

    // Subagent spawn & completion in active tail updates childSessions incrementally.
    const spawnTool: ToolActivity = {
      kind: 'tool',
      id: 'cx-sub-live',
      sessionId: codex.session.sessionId,
      toolName: 'codex.subagent',
      toolKey: 'codex.subagent',
      state: 'finished',
      turn: turnId,
      createdAt: 2_000_030,
      arguments: JSON.stringify({ agentThreadId: 'sub-live', agentPath: '/root/sub-live', kind: 'started' }),
    }
    const afterSpawn = checkCodex('subagent-spawn', mergeCodexLive(codexMessages, [spawnTool]))
    expect(afterSpawn.childSessions.some(item => item.sessionId === 'codex:sub-live' && item.running)).toBe(true)

    // Cross-boundary replyGroup reuse safely falls back to full merge.
    checkCodex('cross-boundary-replyGroup', mergeCodexLive(codexMessages, [{
      kind: 'message',
      id: 'cx-cross',
      sessionId: codex.session.sessionId,
      role: 'assistant',
      text: '',
      reasoning: 'Reused old replyGroup',
      turn: 't-1',
      replyGroup: 't-1',
      createdAt: 2_000_040,
    }]), false)

    // 2. ACP stream (`applyCursorFrame`)
    const acp = buildLongHistory(30, 'hermes')
    const acpDeriver = createTranscriptDeriver({
      hostId: 'host-1',
      sessionId: acp.session.sessionId,
      backend: 'hermes',
      parseBlocks,
      extractFiles: extractReferencedFiles,
    })
    const acpRef = createFullReferenceDeriver({
      hostId: 'host-1',
      sessionId: acp.session.sessionId,
      backend: 'hermes',
    })
    let acpMessages = acp.messages
    const checkAcp = (label: string, next: ChatItem[], running = true) => {
      acpMessages = next
      const session = { ...acp.session, running }
      assertEquivalent(
        acpDeriver({ session, sessions: [session], messages: acpMessages }),
        acpRef({ session, sessions: [session], messages: acpMessages }),
        `acp:${label}`,
      )
    }
    checkAcp('mount', acpMessages)
    checkAcp('thought', applyCursorFrame(acpMessages, acp.session.sessionId, {
      streamId: 's',
      frame: { method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking...' } } } },
    }))
    checkAcp('text', applyCursorFrame(acpMessages, acp.session.sessionId, {
      streamId: 's',
      frame: { method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello from ACP' } } } },
    }))
    checkAcp('tool', applyCursorFrame(acpMessages, acp.session.sessionId, {
      streamId: 's',
      frame: { method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'bash', kind: 'execute' } } },
    }))
    checkAcp('complete', applyCursorFrame(acpMessages, acp.session.sessionId, {
      streamId: 's',
      frame: { method: 'session/update', params: { update: { sessionUpdate: 'prompt_completed', stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 25, totalTokens: 75 } } } },
    }), false)
  })

  it('invalidates cached prefixes on mid-history edit, compaction, rollback, prependHistory, and running toggle', async () => {
    await runScenarios([
      {
        name: 'mid-history edit invalidates cached prefix',
        run: () => {
          const { session, messages } = buildLongHistory(10, 'harness')
          const deriver = createTranscriptDeriver({
            hostId: 'h1', sessionId: session.sessionId, backend: 'harness', parseBlocks, extractFiles: extractReferencedFiles,
          })
          const ref = createFullReferenceDeriver({ hostId: 'h1', sessionId: session.sessionId, backend: 'harness' })
          assertEquivalent(
            deriver({ session, sessions: [session], messages }),
            ref({ session, sessions: [session], messages }),
            'before-edit',
          )
          const edited = messages.map((item, idx) =>
            idx === 4 && item.kind === 'message' ? { ...item, text: 'Edited historical answer' } : item)
          assertEquivalent(
            deriver({ session, sessions: [session], messages: edited }),
            ref({ session, sessions: [session], messages: edited }),
            'after-edit',
          )
        },
      },
      {
        name: 'compaction and rollback invalidate cached prefix',
        run: () => {
          const { session, messages } = buildLongHistory(12, 'harness')
          const deriver = createTranscriptDeriver({
            hostId: 'h1', sessionId: session.sessionId, backend: 'harness', parseBlocks, extractFiles: extractReferencedFiles,
          })
          const ref = createFullReferenceDeriver({ hostId: 'h1', sessionId: session.sessionId, backend: 'harness' })
          deriver({ session, sessions: [session], messages })
          ref({ session, sessions: [session], messages })

          // Compaction replaces older history with a compact summary turn.
          const compacted: ChatItem[] = [
            { kind: 'message', id: 'compact-summary', sessionId: session.sessionId, role: 'assistant', text: 'Compacted summary', createdAt: 10 },
            ...messages.slice(-5),
          ]
          assertEquivalent(
            deriver({ session, sessions: [session], messages: compacted }),
            ref({ session, sessions: [session], messages: compacted }),
            'compacted',
          )

          // Rollback drops recent turns.
          const rolledBack = messages.slice(0, 12)
          assertEquivalent(
            deriver({ session, sessions: [session], messages: rolledBack }),
            ref({ session, sessions: [session], messages: rolledBack }),
            'rollback',
          )
        },
      },
      {
        name: 'prependHistory invalidates cached prefix without losing older items',
        run: () => {
          const { session, messages } = buildLongHistory(8, 'harness')
          const deriver = createTranscriptDeriver({
            hostId: 'h1', sessionId: session.sessionId, backend: 'harness', parseBlocks, extractFiles: extractReferencedFiles,
          })
          const ref = createFullReferenceDeriver({ hostId: 'h1', sessionId: session.sessionId, backend: 'harness' })
          deriver({ session, sessions: [session], messages })
          ref({ session, sessions: [session], messages })

          const older: ChatItem[] = [{
            kind: 'message',
            id: 'older-u-0',
            sessionId: session.sessionId,
            role: 'user',
            text: 'Earlier paged prompt',
            createdAt: 1_699_000_000_000,
            nativeSeq: 0,
          }]
          const prepended = prependHistory(older, messages)
          assertEquivalent(
            deriver({ session, sessions: [session], messages: prepended }),
            ref({ session, sessions: [session], messages: prepended }),
            'prepended',
          )
        },
      },
      {
        name: 'running toggle with submittedWhileIdle queued messages recomputes visibility and queueItems',
        run: () => {
          const { session, messages } = buildLongHistory(6, 'harness')
          const queuedIdle: ChatMessage = {
            kind: 'message',
            id: 'local:idle-1',
            sessionId: session.sessionId,
            role: 'user',
            text: 'Queued while idle',
            sendState: 'queued',
            submittedWhileIdle: true,
            requestRpcId: 'rpc-idle-1',
            createdAt: 1_700_000_500_000,
          }
          const withQueued = [messages[0]!, queuedIdle, ...messages.slice(1)]
          const deriver = createTranscriptDeriver({
            hostId: 'h1', sessionId: session.sessionId, backend: 'harness', parseBlocks, extractFiles: extractReferencedFiles,
          })
          const ref = createFullReferenceDeriver({ hostId: 'h1', sessionId: session.sessionId, backend: 'harness' })

          const runningSession = { ...session, running: true }
          assertEquivalent(
            deriver({ session: runningSession, sessions: [runningSession], messages: withQueued }),
            ref({ session: runningSession, sessions: [runningSession], messages: withQueued }),
            'idle-queued-while-running',
          )
          const idleSession = { ...session, running: false }
          const next = withQueued.slice()
          const afterIdle = deriver({ session: idleSession, sessions: [idleSession], messages: next })
          assertEquivalent(
            afterIdle,
            ref({ session: idleSession, sessions: [idleSession], messages: next }),
            'idle-queued-after-idle',
          )
          expect(afterIdle.queueItems).toEqual([])

          // Staying idle (`running: false`) while appending a tail reply must
          // still honor prefix `submittedWhileIdle` IDs and keep `queueItems` empty.
          const withTailReply: ChatItem[] = [
            ...next,
            {
              kind: 'message',
              id: 'tail-reply-while-idle',
              sessionId: session.sessionId,
              role: 'assistant',
              text: 'Late tail reply while idle',
              turn: 'turn-idle-tail',
              createdAt: 1_700_000_600_000,
            },
          ]
          const afterTailReply = deriver({ session: idleSession, sessions: [idleSession], messages: withTailReply })
          assertEquivalent(
            afterTailReply,
            ref({ session: idleSession, sessions: [idleSession], messages: withTailReply }),
            'idle-queued-tail-update-while-still-idle',
          )
          expect(afterTailReply.queueItems).toEqual([])

          // Staying idle with an `inbox` projection update must also filter out
          // prefix `submittedWhileIdle` rpcIds while keeping other queued entries.
          const idleWithInbox: RemoteSession = {
            ...idleSession,
            projections: {
              values: {
                inbox: {
                  'next-turn': [
                    {
                      id: 'q-idle-1',
                      source: { kind: 'user', rpcId: 'rpc-idle-1' },
                      content: [{ type: 'text', text: 'Queued while idle' }],
                    },
                    {
                      id: 'q-other-1',
                      source: { kind: 'user', rpcId: 'rpc-other-1' },
                      content: [{ type: 'text', text: 'Still queued' }],
                    },
                  ],
                },
              },
            },
          }
          const afterInboxUpdate = deriver({ session: idleWithInbox, sessions: [idleWithInbox], messages: withTailReply })
          assertEquivalent(
            afterInboxUpdate,
            ref({ session: idleWithInbox, sessions: [idleWithInbox], messages: withTailReply }),
            'idle-queued-inbox-update-while-still-idle',
          )
          expect(afterInboxUpdate.queueItems).toEqual([
            { id: 'q-other-1', rpcId: 'rpc-other-1', preview: 'Still queued' },
          ])
        },
      },
    ])
  })
})
