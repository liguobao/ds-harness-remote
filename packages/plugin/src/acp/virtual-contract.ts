import type {
  AcpAvailableCommand,
  AcpContextUsage,
  AcpSessionModels,
  AcpSessionModes,
  AgentAcpFrameData,
  AgentAcpStreamClosedData,
  AgentAcpStreamOpenParams,
} from '@ds-harness-remote/protocol'
import { ACP_TOOL_CALL_ENDPOINTS } from '@ds-harness-remote/protocol'
import type { TypertRpcResult } from '../typert-gateway-contract.js'
import { projectSessionUpstreamFailure } from '../session-upstream-failure.js'
import type { AcpImage } from './image-content.js'
import type { AcpCatalogBackend, AcpModelSelection } from './virtual-catalog.js'

const CURSOR_SESSION_PREFIX = 'cursor:'

const ACP_SESSION_PREFIX = 'acp:'

const OPENCODE_SESSION_PREFIX = 'opencode:'

const SESSION_PREFIXES: Record<string, string> = {
  cursor: CURSOR_SESSION_PREFIX,
  antigravity: ACP_SESSION_PREFIX,
  pi: 'pi:',
  opencode: OPENCODE_SESSION_PREFIX,
  claude: 'claude:',
  hermes: 'hermes:',
  kimi: 'kimi:',
  copilot: 'copilot:',
}

export type JsonRecord = Record<string, unknown>

export type PiTurnOutcome = { kind: 'completed' } | { kind: 'max-tokens' }
  | { kind: 'aborted'; reason: { kind: 'user' | 'disposed' } }
  | { kind: 'error'; error: { code: string; message: string; [key: string]: unknown } }

export function piStreamOutcome(reason: AgentAcpStreamClosedData['reason']): PiTurnOutcome {
  if (reason === 'completed') return { kind: 'completed' }
  if (reason === 'cancelled' || reason === 'peer-disconnected') return { kind: 'aborted', reason: { kind: reason === 'cancelled' ? 'user' : 'disposed' } }
  return { kind: 'error', error: { code: 'ACP_STREAM_FAILED', message: 'Pi reply stream failed.' } }
}

export function piPromptOutcome(kind: string, update: JsonRecord): PiTurnOutcome {
  if (update.stopReason === 'cancelled') return { kind: 'aborted', reason: { kind: 'user' } }
  if (kind === 'prompt_failed' || update.stopReason === 'error') {
    const projected = projectSessionUpstreamFailure(update.error)
    const updateCode = string(update.code)?.trim()
    const projectedCode = projected
      ? (typeof projected.code === 'string'
        ? projected.code.trim()
        : typeof projected.code === 'number' && Number.isFinite(projected.code)
          ? String(projected.code)
          : undefined)
      : undefined
    const code = (updateCode && updateCode.length > 0 ? updateCode : undefined)
      ?? (projectedCode && projectedCode.length > 0 ? projectedCode : undefined)
      ?? 'PI_PROMPT_FAILED'
    const projectedMessage = projected
      ? (string(projected.message)?.trim() || string(projected.reason)?.trim())
      : undefined
    const message = (projectedMessage && projectedMessage.length > 0 ? projectedMessage : undefined)
      ?? 'Pi reply failed.'
    return {
      kind: 'error',
      error: {
        ...(projected ?? {}),
        code,
        message,
      },
    }
  }
  if (update.stopReason === 'max_tokens') return { kind: 'max-tokens' }
  return { kind: 'completed' }
}

export interface AcpTodoItem {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  priority?: string
}

export interface AcpSessionState {
  sessionId: string
  acpSessionId: string
  cwd: string
  title?: string
  titleOverridden?: boolean
  titleFromPrompt?: boolean
  hydrated?: boolean
  staleHistory?: boolean
  hostHistoryHasMore?: boolean
  hostHistoryOldestSeq?: number
  blank: boolean
  running: boolean
  projectionSeq?: number
  createdAt: number
  updatedAt: number
  agentPreset?: string
  modes?: AcpSessionModes
  availableCommands?: AcpAvailableCommand[]
  todos?: AcpTodoItem[]
  contextUsage?: AcpContextUsage
  events: Array<{ type: 'event'; event: NativeEvent }>
}

export interface NativeEvent {
  type: string
  seq: number
  time: number
  data: unknown
  surfaceOp?: 'append' | { op: 'replace'; start: number; end: number }
}

interface AssistantStreamAttempt {
  attemptId: string
  startedAfterSeq: number
  nextIndex: number
  stream: Array<{ type: 'chunk'; time: number; chunk: JsonRecord }>
}

export interface FollowState {
  sessionId: string
  acpSessionId: string
  queue: AsyncValueQueue
  hasConsumer: boolean
  closed?: boolean
  nextSeq: number
  turn: number
  stepOpen: boolean
  streamActive: boolean
  blockIndex?: number
  reasoningBlockIndex?: number
  assistantStreamRevision: number
  assistantAttempt?: AssistantStreamAttempt
  accumulatedText: string
  accumulatedReasoning?: string
  activeToolCalls: Set<string>
  piToolOutputs: Map<string, { text: string; overflow: boolean }>
  piToolCalls: Map<string, { name: string; input?: unknown; titleArguments?: string }>
  step: number
  advanceStep: boolean
  messageId?: string
  close?: () => Promise<void>
}

export interface PendingApproval {
  requestHandle: string
  sessionId: string
}

export interface AcpClientLike {
  supportsArchive?(backend: string): boolean
  archiveSession?(sessionId: string, backend: string, signal?: AbortSignal): Promise<unknown>
  onSessionArchived?(handler: (data: { backend: 'opencode'; sessionId: string; archived: true }) => void): () => void
  sessionModels?(sessionId: string, backend: AcpCatalogBackend, signal?: AbortSignal): Promise<AcpSessionModels>
  selectModel?(sessionId: string, backend: AcpCatalogBackend, selection: AcpModelSelection, signal?: AbortSignal): Promise<AcpModelSelection>
  sessionModes?(sessionId: string, backend: AcpCatalogBackend, signal?: AbortSignal): Promise<AcpSessionModes>
  setMode?(sessionId: string, backend: AcpCatalogBackend, modeId: string, signal?: AbortSignal): Promise<{ currentModeId?: string }>
  sessionCommands?(sessionId: string, backend: AcpCatalogBackend, signal?: AbortSignal): Promise<AcpAvailableCommand[]>
  forkSession?(sessionId: string, backend: AcpCatalogBackend, signal?: AbortSignal): Promise<{ sessionId: string }>
  createWorkspace?(path: string, backend: AcpCatalogBackend, title?: string, signal?: AbortSignal): Promise<{ path: string; title?: string }>
  renameWorkspace?(path: string, backend: AcpCatalogBackend, title: string, signal?: AbortSignal): Promise<{ path: string; title?: string }>
  deleteWorkspace?(path: string, backend: AcpCatalogBackend, signal?: AbortSignal): Promise<void>
  reorderWorkspaces?(backend: AcpCatalogBackend, paths: string[], signal?: AbortSignal): Promise<string[]>
  pinSession?(sessionId: string, backend: AcpCatalogBackend, signal?: AbortSignal): Promise<string[]>
  unpinSession?(sessionId: string, backend: AcpCatalogBackend, signal?: AbortSignal): Promise<string[]>
  selectPermission?(sessionId: string, backend: AcpCatalogBackend, preset: string, signal?: AbortSignal): Promise<unknown>
  workspaceToolCall?(sessionId: string, backend: AcpCatalogBackend, endpoint: typeof ACP_TOOL_CALL_ENDPOINTS[number], args: JsonRecord, signal?: AbortSignal): Promise<unknown>
  createSession(
    cwd: string,
    mode?: "agent" | "plan" | "ask",
    backend?: AcpCatalogBackend,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; cwd?: string }>
  prompt(sessionId: string, text: string, signal?: AbortSignal, images?: AcpImage[], backend?: AcpCatalogBackend): Promise<unknown>
  cancel(sessionId: string, signal?: AbortSignal): Promise<unknown>
  listDirectory(path: string, signal?: AbortSignal): Promise<unknown>
  listWorkspaces?(backend?: string, signal?: AbortSignal): Promise<Array<{ path: string; title?: string; sessionCount?: number }>>
  listSessions?(path: string, backend?: string, limit?: number, signal?: AbortSignal): Promise<Array<{ conversationId: string; title: string; createdAt: number; updatedAt: number; pinned?: boolean }>>
  supportsHistoryPagination?(): boolean
  loadSessionHistory?(sessionId: string, backend?: string, signal?: AbortSignal): Promise<unknown[]>
  loadSessionDetails?(
    sessionId: string,
    backend?: string,
    signal?: AbortSignal,
    options?: { beforeSeq?: number; maxMessages?: number },
  ): Promise<{
    events: unknown[]
    modes?: AcpSessionModes
    availableCommands?: AcpAvailableCommand[]
    commands?: AcpAvailableCommand[]
    contextUsage?: AcpContextUsage
    permissionPreset?: string
    running?: boolean
    hasMore?: boolean
    oldestSeq?: number
  }>
  openStream(
    sessionId: string,
    onFrame: (frame: AgentAcpFrameData) => void,
    onClosed?: (closed: AgentAcpStreamClosedData) => void,
    signal?: AbortSignal,
    tool?: AgentAcpStreamOpenParams['tool'],
  ): Promise<{ close(): Promise<void> }>
  respond(
    requestHandle: string,
    decision: 'allow-once' | 'reject-once' | 'cancel',
    result?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown>
}

export function extractPromptText(content: unknown[]): string | undefined {
  const parts = content.flatMap(part => {
    const item = record(part)
    if (item.type === 'text' && typeof item.text === 'string') return [item.text]
    return []
  })
  const text = parts.join('')
  return text.length === 0 ? undefined : text
}

export function extractText(update: JsonRecord): string | undefined {
  const content = update.content
  if (typeof content === 'string') return content
  if (isRecord(content) && typeof content.text === 'string') return content.text
  if (Array.isArray(content)) {
    const parts = content
      .map(part => (isRecord(part) && typeof part.text === 'string' ? part.text : undefined))
      .filter((part): part is string => part !== undefined)
    return parts.length === 0 ? undefined : parts.join('')
  }
  return typeof update.text === 'string' ? update.text : undefined
}

export function summarizeQuestions(params: JsonRecord): string | undefined {
  if (!Array.isArray(params.questions)) return undefined
  const lines = params.questions
    .map(question => (isRecord(question) ? string(question.prompt) : undefined))
    .filter((line): line is string => line !== undefined)
  return lines.length === 0 ? undefined : lines.join('\n')
}

function sessionIdFromAddress(address: JsonRecord): string {
  if (typeof address.sessionId === 'string' && address.sessionId.length > 0) return address.sessionId
  if (typeof address.childSessionId === 'string' && address.childSessionId.length > 0) return address.childSessionId
  if (address.kind === 'session' && typeof address.sessionId === 'string' && address.sessionId.length > 0) {
    return address.sessionId
  }
  throw new Error('The sessionId is required.')
}

export function extractSessionId(request: JsonRecord): string {
  if (typeof request.sessionId === 'string' && request.sessionId.length > 0) return request.sessionId
  if (isRecord(request.address)) return sessionIdFromAddress(request.address)
  throw new Error('The sessionId is required.')
}

export function sessionPrefix(backend: AcpCatalogBackend): string {
  return SESSION_PREFIXES[backend] ?? `${backend}:`
}

export function nativeAcpId(sessionId: string, backend: AcpCatalogBackend): string {
  const prefix = sessionPrefix(backend)
  if (!sessionId.startsWith(prefix) || sessionId.length === prefix.length) {
    throw new Error('The selected Session does not belong to the virtual harness.')
  }
  return sessionId.slice(prefix.length)
}

import {
  AsyncValueQueue,
  array,
  business,
  carrierArgs,
  fail,
  failure,
  isRecord,
  optionalInteger,
  optionalPositiveInteger,
  record,
  requestArg,
  requiredString,
  string,
  success,
} from '../virtual-harness-core.js'
export {
  AsyncValueQueue,
  array,
  business,
  carrierArgs,
  fail,
  failure,
  isRecord,
  optionalInteger,
  optionalPositiveInteger,
  record,
  requestArg,
  requiredString,
  string,
  success,
}

export function isSurfaceEvent(type: string): boolean {
  return type === 'user/message' || type === 'assistant/message' || type === 'tool/result'
}

export function failFrom(error: unknown): TypertRpcResult {
  const source = error instanceof Error ? error : new Error(String(error))
  const code = 'code' in source && typeof source.code === 'string' ? source.code : 'internal'
  return fail(code, source.message)
}

export type AcpPermissionPreset = 'workspace-write' | 'danger-full-access'

export function isAcpPermissionPreset(value: string): value is AcpPermissionPreset {
  return value === 'workspace-write' || value === 'danger-full-access'
}

export function acpPermissionsProjection(preset: AcpPermissionPreset | undefined) {
  return {
    options: [
      {
        value: 'workspace-write',
        name: 'workspace-write',
        description: 'Interactive one-time approval for tool executions and commands.',
      },
      {
        value: 'danger-full-access',
        name: 'danger-full-access',
        description: 'Auto-approve tool requests for subsequent turns in this session.',
      },
    ],
    currentValue: preset ?? 'Host settings (not reported)',
  }
}

export function acpPermissionCatalog() {
  const { options } = acpPermissionsProjection(undefined)
  return { options, defaultOptions: options.filter(option => option.value === 'workspace-write'), defaultPreset: 'workspace-write' }
}
