import { DesktopUploadReceipts } from '../desktop-upload-receipts.js'
import type { AcpAvailableCommand, AcpSessionModels, AcpSessionModes } from '@ds-harness-remote/protocol'
import { acpImageContent, parseAcpImage, type AcpImage } from './image-content.js'
import { modelCatalog, type AcpCatalogBackend, type AcpModelSelection } from './virtual-catalog.js'
import {
  acpPermissionsProjection,
  array,
  extractPromptText,
  extractSessionId,
  failure,
  isAcpPermissionPreset,
  nativeAcpId,
  record,
  requestArg,
  requiredString,
  string,
  success,
  type AcpClientLike,
  type AcpPermissionPreset,
  type AcpSessionState,
  type FollowState,
  type JsonRecord,
} from './virtual-contract.js'
import type { AcpEventCarrier } from './virtual-event-carrier.js'
import type { ImageAttachmentEntry } from './virtual-history.js'
import type { AcpLiveProjection } from './virtual-live.js'
import type { AcpSessionTitles } from './virtual-titles.js'

const IMAGE_PROMPT_BACKENDS = new Set<string>(['antigravity', 'hermes', 'kimi'])

export interface ParsedPromptContent { text: string | undefined; images: AcpImage[]; imageBlocks: unknown[] }

export interface PromptSessionSnapshot {
  hadFollow: boolean
  prevEventsLen: number
  prevBlank: boolean
  prevHydrated: boolean | undefined
  prevRunning: boolean
  prevUpdatedAt: number
  prevTitle: string | undefined
  prevTitleFromPrompt: boolean | undefined
  prevTitleOverridden: boolean | undefined
  prevAttachmentIds: Set<string>
}

interface FollowSnapshot { turn: number | undefined; stepOpen: boolean | undefined; nextSeq: number | undefined }

export interface AcpPromptCommandsContext {
  readonly isClosed: () => boolean
  readonly client: AcpClientLike
  readonly backend: AcpCatalogBackend
  readonly sessions: Map<string, AcpSessionState>
  readonly follows: Set<FollowState>
  readonly selectedModels: Map<string, AcpModelSelection>
  readonly selectedPermissions: Map<string, AcpPermissionPreset>
  readonly imageAttachments: Map<string, ImageAttachmentEntry>
  readonly live: AcpLiveProjection
  readonly events: AcpEventCarrier
  readonly titles: AcpSessionTitles
  readonly backendLabel: () => string
  readonly lookupSession: (sessionId: string) => AcpSessionState | undefined
  readonly resolveSessionId: (rawId: string) => string
  readonly preferredSessionId: () => Promise<string | undefined>
  readonly hydrateSession: (session: AcpSessionState) => Promise<void>
  readonly syncSessionCache: (session: AcpSessionState) => void
  readonly cacheImageAttachments: (sessionId: string, content: unknown[]) => void
  readonly publishProjection: (sessionId: string, key: string, value: unknown, seq?: number) => void
  readonly nextProjectionSeq: (sessionId?: string) => number
  readonly publishWorkspaceBaseline: () => void
}

export function parsePromptContent(
  rawContent: unknown,
  backend: AcpCatalogBackend,
): { ok: true; value: ParsedPromptContent } | { ok: false; error: unknown } {
  const parts = array(rawContent)
  const text = extractPromptText(parts)
  let images: AcpImage[]
  try {
    images = parts.filter(part => record(part).type === 'image').map(parseAcpImage)
    const hasInvalidPart = parts.some(part => !['text', 'image'].includes(String(record(part).type)))
    if (images.length > 4 || (images.length > 0 && !IMAGE_PROMPT_BACKENDS.has(backend)) || hasInvalidPart) {
      throw new Error('Unsupported ACP content.')
    }
  } catch {
    return { ok: false, error: failure('attachment-error', 'Invalid or unsupported image attachment.') }
  }
  if (text === undefined && images.length === 0) return { ok: false, error: failure('attachment-error', 'A prompt or image is required.') }
  const imageBlocks = images.map(image =>
    acpImageContent(image, `agy-image:${crypto.randomUUID()}.${image.mimeType === 'image/jpeg' ? 'jpg' : image.mimeType.slice(6)}`))
  return { ok: true, value: { text, images, imageBlocks } }
}

function rollbackNewAttachments(imageAttachments: Map<string, ImageAttachmentEntry>, prevIds: ReadonlySet<string>): void {
  for (const id of [...imageAttachments.keys()]) {
    if (!prevIds.has(id)) imageAttachments.delete(id)
  }
}

function findCatalogModel(catalog: AcpSessionModels, provider: string, model: string) {
  const group = catalog.groups.find(g => g.id === provider || g.id.toLowerCase() === provider.toLowerCase())
  let targetModel = group?.models.find(item => item.id === model)
  if (targetModel === undefined) {
    const aliases = group?.models.filter(item => item.id.endsWith(`/${model}`) || model.endsWith(`/${item.id}`))
    if (aliases?.length === 1) targetModel = aliases[0]
  }
  return { group, targetModel }
}

function mergeAvailableCommands(base: AcpAvailableCommand[], remote: AcpAvailableCommand[], backendLabel: string, hasRemoteSupport: boolean): AcpAvailableCommand[] {
  const merged: AcpAvailableCommand[] = [...base]
  for (const cmd of remote) {
    if (merged.some(item => item.name === cmd.name)) continue
    const hint = typeof cmd.input?.hint === 'string' ? cmd.input.hint : undefined
    merged.push({ name: cmd.name, description: cmd.description ?? `Run /${cmd.name} on ${backendLabel}`, ...(hint !== undefined ? { input: { hint } } : {}) })
  }
  if ((hasRemoteSupport || remote.length > 0) && !merged.some(item => item.name === 'compact')) {
    merged.push({ name: 'compact', description: `Compact conversation history in ${backendLabel}` })
  }
  return merged
}

export class AcpPromptCommands {
  private commandSeq = 0
  private readonly permissionChanges = new Set<string>()

  constructor(private readonly ctx: AcpPromptCommandsContext) {}

  readonly uploads = new DesktopUploadReceipts()

  registerDesktopUpload(sessionId: string, receiptId: string, part: JsonRecord): void {
    if (part.type === 'image') {
      if (!IMAGE_PROMPT_BACKENDS.has(this.ctx.backend)) throw new Error('This ACP backend does not support images.')
      parseAcpImage(part)
    }
    this.uploads.register(sessionId, receiptId, part)
  }

  async prompt(request: JsonRecord, signal: AbortSignal): Promise<unknown> {
    const session = this.ctx.lookupSession(extractSessionId(request))
    if (session === undefined) return failure('session-not-found', 'The Session was not found.')
    await this.ctx.hydrateSession(session)
    const receipts = this.uploads.resolve(session.sessionId, request.content)
    const parsed = parsePromptContent(receipts.content, this.ctx.backend)
    if (!parsed.ok) return parsed.error
    const { text, images, imageBlocks } = parsed.value
    const snapshot = this.snapshotPromptState(session)
    this.ctx.cacheImageAttachments(session.sessionId, imageBlocks)
    try { await this.ctx.live.ensureFollow(session) }
    catch (error) { rollbackNewAttachments(this.ctx.imageAttachments, snapshot.prevAttachmentIds); throw error }
    if (!receipts.consume()) {
      rollbackNewAttachments(this.ctx.imageAttachments, snapshot.prevAttachmentIds)
      return failure('attachment-error', 'An ACP upload was already submitted. Select the attachment again.')
    }
    const follow = [...this.ctx.follows].find(f => f.sessionId === session.sessionId)
    const followSnapshot: FollowSnapshot = { turn: follow?.turn, stepOpen: follow?.stepOpen, nextSeq: follow?.nextSeq }
    const requestId = typeof request.requestId === 'string' && request.requestId.length > 0 ? request.requestId : undefined
    this.emitOptimisticTurn(session, follow, text, imageBlocks, requestId)
    try {
      await this.ctx.client.prompt(session.acpSessionId, text ?? '', signal, images, this.ctx.backend)
    } catch (error) {
      this.rollbackPromptFailure(session, follow, snapshot, followSnapshot, error)
      throw error
    }
    return success({ accepted: true })
  }

  private snapshotPromptState(session: AcpSessionState): PromptSessionSnapshot {
    return {
      hadFollow: [...this.ctx.follows].some(f => f.sessionId === session.sessionId),
      prevEventsLen: session.events.length, prevBlank: session.blank, prevHydrated: session.hydrated,
      prevRunning: session.running, prevUpdatedAt: session.updatedAt, prevTitle: session.title,
      prevTitleFromPrompt: session.titleFromPrompt, prevTitleOverridden: session.titleOverridden,
      prevAttachmentIds: new Set(this.ctx.imageAttachments.keys()),
    }
  }

  private emitOptimisticTurn(session: AcpSessionState, follow: FollowState | undefined, text: string | undefined, imageBlocks: unknown[], requestId: string | undefined): void {
    if (follow !== undefined) {
      follow.turn += 1
      follow.stepOpen = true
      this.ctx.live.pushEvent(follow, 'turn/start', { turn: follow.turn })
      this.ctx.live.pushEvent(follow, 'step/start', { turn: follow.turn, step: 1 })
      this.ctx.live.pushEvent(follow, 'user/message', {
        id: `user:${Date.now()}`, role: 'user',
        content: [...(text ? [{ type: 'text', text }] : []), ...imageBlocks],
        source: requestId ? { kind: 'user', rpcId: requestId } : { kind: 'user' },
      })
    }
    this.ctx.titles.applyPrompt(session, text)
    session.blank = false
    session.hydrated = true
    session.running = true
    session.updatedAt = Date.now()
    this.ctx.syncSessionCache(session)
    this.ctx.events.emitRemoteEvent('api-session/status', [session.sessionId, true])
    this.ctx.publishWorkspaceBaseline()
  }

  private rollbackPromptFailure(session: AcpSessionState, follow: FollowState | undefined, snapshot: PromptSessionSnapshot, followSnapshot: FollowSnapshot, error: unknown): void {
    if (!follow?.streamActive && session.events.length === snapshot.prevEventsLen + 3) {
      this.restoreCleanPromptSnapshot(session, follow, snapshot, followSnapshot)
    } else {
      session.running = false
      if (follow !== undefined && !follow.closed && (follow.stepOpen || follow.streamActive)) {
        const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'ACP_PROMPT_FAILED'
        const message = error instanceof Error ? error.message : String(error)
        this.ctx.live.closeFollowAfterRemoteStreamClosed(follow, { kind: 'error', error: { code, message } })
      }
    }
    this.ctx.events.emitRemoteEvent('api-session/status', [session.sessionId, false])
    this.ctx.syncSessionCache(session)
    this.ctx.publishWorkspaceBaseline()
  }

  private restoreCleanPromptSnapshot(session: AcpSessionState, follow: FollowState | undefined, snapshot: PromptSessionSnapshot, followSnapshot: FollowSnapshot): void {
    session.events.length = snapshot.prevEventsLen
    session.blank = snapshot.prevBlank
    session.hydrated = snapshot.prevHydrated
    session.running = snapshot.prevRunning
    session.updatedAt = snapshot.prevUpdatedAt
    const titleChanged = session.title !== snapshot.prevTitle
    session.title = snapshot.prevTitle
    session.titleFromPrompt = snapshot.prevTitleFromPrompt
    session.titleOverridden = snapshot.prevTitleOverridden
    if (titleChanged) this.ctx.publishProjection(session.sessionId, 'title', snapshot.prevTitle ?? this.ctx.backendLabel())
    rollbackNewAttachments(this.ctx.imageAttachments, snapshot.prevAttachmentIds)
    if (follow !== undefined) {
      follow.turn = followSnapshot.turn!
      follow.stepOpen = followSnapshot.stepOpen!
      follow.nextSeq = followSnapshot.nextSeq!
      if (!snapshot.hadFollow || follow.hasConsumer) {
        follow.closed = true
        this.ctx.follows.delete(follow)
        follow.queue.close()
        void follow.close?.().catch(() => undefined)
      }
    }
  }

  async cancel(request: JsonRecord, signal: AbortSignal): Promise<unknown> {
    const session = this.ctx.lookupSession(extractSessionId(request))
    if (session === undefined) return failure('session-not-found', 'The Session was not found.')
    await this.ctx.client.cancel(session.acpSessionId, signal)
    session.running = false
    for (const follow of this.ctx.follows) {
      if (follow.sessionId === session.sessionId) {
        this.ctx.live.closeFollowAfterRemoteStreamClosed(follow, { kind: 'aborted', reason: { kind: 'user' } })
      }
    }
    this.ctx.syncSessionCache(session)
    this.ctx.events.emitRemoteEvent('api-session/status', [session.sessionId, false])
    return success({ accepted: true })
  }

  async agentPresetsList(): Promise<unknown> {
    const sessionId = await this.ctx.preferredSessionId()
    if (sessionId === undefined || this.ctx.client.sessionModes === undefined) return success({ presets: [] })
    const session = this.ctx.sessions.get(sessionId)
    const modes: AcpSessionModes = session?.modes ?? await this.ctx.client.sessionModes(nativeAcpId(sessionId, this.ctx.backend), this.ctx.backend)
    if (session !== undefined) {
      session.modes = modes
      if (modes.currentModeId) session.agentPreset = modes.currentModeId
    }
    const presets = modes.availableModes.map(mode => ({
      id: mode.id, isDefault: mode.id === 'default' || mode.id === modes.currentModeId,
      ...(mode.name !== undefined ? { name: mode.name } : {}),
      ...(mode.description !== undefined ? { description: mode.description } : {}),
    }))
    return success({ presets })
  }

  async agentPresetSelect(args: JsonRecord, signal: AbortSignal): Promise<unknown> {
    const req = requestArg(args)
    const sessionId = this.ctx.resolveSessionId(string(args.agentId) ?? extractSessionId(req))
    const session = this.ctx.sessions.get(sessionId)
    const agentPreset = requiredString(args.agentPreset ?? req.agentPreset ?? req.modeId, 'agentPreset')
    if (this.ctx.client.setMode === undefined) return failure('mode-unavailable', `${this.ctx.backendLabel()} Remote does not support mode switching.`)
    const result = await this.ctx.client.setMode(nativeAcpId(sessionId, this.ctx.backend), this.ctx.backend, agentPreset, signal)
    const committed = result.currentModeId ?? agentPreset
    if (session !== undefined) {
      session.agentPreset = committed
      if (session.modes !== undefined) session.modes = { ...session.modes, currentModeId: committed }
    }
    this.ctx.events.publishProjection(sessionId, 'agentPreset', committed, this.ctx.nextProjectionSeq(sessionId))
    return success(committed)
  }

  modelSelection(sessionId: string): AcpModelSelection {
    const resolved = this.ctx.resolveSessionId(sessionId)
    return this.ctx.selectedModels.get(resolved) ?? this.ctx.selectedModels.get(sessionId) ?? modelCatalog(this.ctx.backend).default
  }

  modelSelectionProjection(sessionId: string): { lastUsed: AcpModelSelection; next: AcpModelSelection } {
    const selection = this.modelSelection(sessionId)
    return { lastUsed: selection, next: selection }
  }

  permissionSelection(sessionId: string): AcpPermissionPreset | undefined {
    const resolved = this.ctx.resolveSessionId(sessionId)
    return this.ctx.selectedPermissions.get(resolved) ?? this.ctx.selectedPermissions.get(sessionId)
  }

  permissionsProjection(sessionId: string): unknown {
    return acpPermissionsProjection(this.permissionSelection(sessionId))
  }

  async setPermissionSelection(sessionId: string, preset: AcpPermissionPreset, signal?: AbortSignal): Promise<void> {
    const resolved = this.ctx.resolveSessionId(sessionId)
    const session = this.ctx.sessions.get(resolved)
    if (this.ctx.isClosed() || !session || !this.ctx.client.selectPermission) throw new Error('ACP permission selection is unavailable.')
    if (this.permissionChanges.has(resolved)) throw new Error('An ACP permission change is already pending.')
    this.permissionChanges.add(resolved)
    try {
      const result = await this.ctx.client.selectPermission(nativeAcpId(resolved, this.ctx.backend), this.ctx.backend, preset, signal)
      signal?.throwIfAborted()
      if (this.ctx.isClosed() || this.ctx.sessions.get(resolved) !== session) throw new Error('The ACP session changed.')
      const effective = record(result).preset
      if (typeof effective !== 'string' || !isAcpPermissionPreset(effective)) throw new Error('The Host did not confirm the ACP permission preset.')
      this.publishPermission(sessionId, effective)
    } catch (error) {
      if (!this.ctx.isClosed() && this.ctx.sessions.get(resolved) === session && this.permissionSelection(sessionId) !== undefined) this.publishPermission(sessionId, undefined)
      throw error
    } finally {
      this.permissionChanges.delete(resolved)
    }
    if (this.permissionSelection(sessionId) !== preset) throw new Error('The Host did not apply the requested ACP permission preset.')
  }

  private publishPermission(sessionId: string, preset: AcpPermissionPreset | undefined): void {
    const resolved = this.ctx.resolveSessionId(sessionId)
    if (preset === undefined) {
      this.ctx.selectedPermissions.delete(resolved)
      this.ctx.selectedPermissions.delete(sessionId)
    } else {
      this.ctx.selectedPermissions.set(resolved, preset)
      this.ctx.selectedPermissions.set(sessionId, preset)
    }
    const seq = this.ctx.nextProjectionSeq(resolved)
    this.ctx.events.publishProjection(resolved, 'permissions', this.permissionsProjection(resolved), seq)
    if (resolved !== sessionId) this.ctx.events.publishProjection(sessionId, 'permissions', this.permissionsProjection(resolved), seq)
    const session = this.ctx.sessions.get(resolved)
    if (session !== undefined) this.ctx.syncSessionCache(session)
  }

  async commandList(args: JsonRecord): Promise<AcpAvailableCommand[]> {
    const rawId = string(args.agentId) ?? extractSessionId(args)
    const sessionId = rawId ? this.ctx.resolveSessionId(rawId) : undefined
    const session = sessionId ? this.ctx.sessions.get(sessionId) : undefined
    const base: AcpAvailableCommand[] = [{
      name: 'permission', description: `Switch the ${this.ctx.backendLabel()} Remote tool approval policy`, input: { hint: '<preset>' },
    }]
    const remote = await this.loadRemoteCommands(sessionId, session)
    // Only our own command identities opt into DSH's localized menu faces.
    // Never trust a backend-supplied definitionId.
    return mergeAvailableCommands(base, remote, this.ctx.backendLabel(), this.ctx.client.sessionCommands !== undefined)
      .map(command => {
        if (command.name === 'permission') return { ...command, definitionId: '@deepseek-ai/dsh-permission-presets' }
        if (command.name === 'compact') return { ...command, definitionId: '@deepseek-ai/dsh-command-compact' }
        return command
      })
  }

  private async loadRemoteCommands(sessionId: string | undefined, session: AcpSessionState | undefined): Promise<AcpAvailableCommand[]> {
    const cached = session?.availableCommands ?? []
    if (cached.length > 0 || sessionId === undefined || this.ctx.client.sessionCommands === undefined) return cached
    try {
      const fetched = await this.ctx.client.sessionCommands(nativeAcpId(sessionId, this.ctx.backend), this.ctx.backend)
      if (session !== undefined && fetched.length > 0) session.availableCommands = fetched
      return fetched
    } catch { return [] }
  }

  async executeCommand(args: JsonRecord, signal?: AbortSignal): Promise<unknown> {
    const sessionId = this.ctx.resolveSessionId(requiredString(args.agentId ?? args.sessionId, 'agentId'))
    const session = this.ctx.sessions.get(sessionId)
    const line = requiredString(args.line, 'command line').trim()
    const permissionMatch = /^\/permission(?:\s+([\s\S]*))?$/u.exec(line)
    if (permissionMatch !== null) {
      if ([args.submittedAttachments, args.attachments, args.images].some(list => list !== undefined && (!Array.isArray(list) || list.length > 0))) {
        throw new Error('ACP permission commands do not accept attachments.')
      }
      return this.executePermissionCommand(sessionId, permissionMatch[1] ?? '', signal)
    }

    const slashMatch = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/u.exec(line)
    if (slashMatch === null || session === undefined) return undefined
    const commandName = slashMatch[1]!.toLowerCase()
    const upstreamNames = new Set((session.availableCommands ?? []).map(cmd => cmd.name.toLowerCase()))
    if (commandName !== 'compact' && !upstreamNames.has(commandName)) return undefined
    const commandId = `acp-command:${++this.commandSeq}`
    await this.prompt({ sessionId, content: [{ type: 'text', text: line }] }, signal ?? new AbortController().signal)
    return { commandId, result: { kind: 'success', text: `Ran ${line}` } }
  }

  private async executePermissionCommand(sessionId: string, rawArg: string, signal?: AbortSignal): Promise<unknown> {
    const commandId = `acp-permission:${++this.commandSeq}`
    const requested = rawArg.trim()
    if (requested === '') {
      return { commandId, result: { kind: 'success', text: `current preset ${this.permissionSelection(sessionId) ?? 'Host settings (not reported)'}` } }
    }
    if (!isAcpPermissionPreset(requested)) {
      return { commandId, result: { kind: 'error', text: `unknown preset "${requested}" (available: workspace-write, danger-full-access)` } }
    }
    await this.setPermissionSelection(sessionId, requested, signal)
    return { commandId, result: { kind: 'success', text: `preset ${requested}` } }
  }

  async hostSessionModels(sessionId: string): Promise<AcpSessionModels> {
    const resolvedId = this.ctx.resolveSessionId(sessionId)
    if (!this.ctx.client.sessionModels) {
      const catalog = modelCatalog(this.ctx.backend)
      return { current: this.modelSelection(resolvedId), routable: false, groups: catalog.groups, failures: [] }
    }
    const models = await this.ctx.client.sessionModels(nativeAcpId(resolvedId, this.ctx.backend), this.ctx.backend)
    this.ctx.selectedModels.set(resolvedId, models.current)
    return models
  }

  async selectModel(request: JsonRecord): Promise<unknown> {
    const rawSessionId = extractSessionId(request)
    const sessionId = this.ctx.resolveSessionId(rawSessionId)
    const provider = requiredString(request.provider, 'provider')
    const model = requiredString(request.model, 'model')
    const reasoningEffort = string(request.reasoningEffort)
    const catalog = await this.hostSessionModels(sessionId)
    const { group, targetModel } = findCatalogModel(catalog, provider, model)
    if (group === undefined || targetModel === undefined) return failure('model-unavailable', `The selected ${this.ctx.backend} model is unavailable on this Host.`)
    const supportedEfforts = targetModel.reasoning?.efforts.map(effort => effort.id) ?? []
    if (reasoningEffort !== undefined && !supportedEfforts.includes(reasoningEffort)) {
      return failure('model-unavailable', `The selected reasoning effort is unavailable for this ${this.ctx.backend} model.`)
    }
    if (!this.ctx.client.selectModel) return failure('model-unavailable', 'The Host does not support ACP model selection.')
    const selected: AcpModelSelection = { provider: group.id, model: targetModel.id, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
    const confirmed = await this.ctx.client.selectModel(nativeAcpId(sessionId, this.ctx.backend), this.ctx.backend, selected)
    this.ctx.selectedModels.set(sessionId, confirmed)
    if (rawSessionId && rawSessionId !== sessionId) this.ctx.selectedModels.set(rawSessionId, confirmed)
    const session = this.ctx.sessions.get(sessionId)
    if (session !== undefined) this.ctx.syncSessionCache(session)
    const seq = this.ctx.nextProjectionSeq(sessionId)
    this.ctx.events.publishProjection(sessionId, 'modelSelection', this.modelSelectionProjection(sessionId), seq)
    if (rawSessionId && rawSessionId !== sessionId) this.ctx.events.publishProjection(rawSessionId, 'modelSelection', this.modelSelectionProjection(sessionId), seq)
    return success({ selected: this.modelSelection(sessionId) })
  }
}
