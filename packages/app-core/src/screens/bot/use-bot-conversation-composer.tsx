import { triggerLightHaptic, triggerResultHaptic, triggerSelectionHaptic } from '../../ui/haptics'
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import * as DocumentPicker from 'expo-document-picker'
import { File as LocalFile } from 'expo-file-system'
import * as ImagePicker from 'expo-image-picker'
import { AccessibilityInfo, type TextInput } from 'react-native'
import { Users } from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import { forgetPendingCamera } from '../../services/android-camera-result'
import {
  botConversationInbox,
  botMessageRequest,
  canFinishBotSteer,
  formatBotSubmission,
  steerBotQueueItem,
  type BotEntry,
  type BotObject,
  type BotOperation,
  type BotRemoteClient,
  type BotRoom,
  type BotState,
} from '../../services/bot-catalog'
import {
  BOT_STAGED_IMAGE_TYPES,
  BOT_STAGED_MAX_BYTES,
  base64ToBytes,
  sanitizeBotFileName,
  stageBotFile,
  stageBotImage,
} from '../../services/bot-media'
import { browseKey, updateBrowseEntry, useBrowseMemory } from '../../services/browse-memory'
import type { BusySendMode, CustomPrompt, QuickPromptActionMode } from '../../services/storage'
import { useAppStore } from '../../state/store'
import { Alert } from '../../ui/alert'
import { detectMention, type MentionGroup } from '../../ui/mention-popover'
import type { ComposerInputBridge } from '../chat/composer'
import { applyQuickPromptDraft } from '../chat/composer-gate'
import type { ExpandedComposerProps } from '../chat/expanded-composer'
import { buildBotMentionRows, type ReferenceChatCandidate } from './at-menu'
import { BotAvatar } from './avatar'
import type { BotPerform } from './editor'

export interface StagedBotImage {
  id: string
  mediaType: string
  data: string
  name?: string
}

export interface StagedBotFile {
  id: string
  name: string
  data: string
}

export interface UseBotConversationComposerOptions {
  bot?: BotEntry
  room?: BotRoom
  state: BotState
  client?: BotRemoteClient
  sessionId: string
  logicalOwnerId: string
  memoryScope: string
  connected: boolean
  disabled: boolean
  busy: boolean
  botRunning: boolean
  sessionRunning: boolean
  stopping: boolean
  busySendMode: BusySendMode
  quickPromptActionMode: QuickPromptActionMode
  mountedRef: MutableRefObject<boolean>
  requestRef: MutableRefObject<AbortController>
  perform: BotPerform
  stopSession: () => Promise<void>
  setError: (error: string | undefined) => void
  onFollowEnd: () => void
  setPromptsPickerOpen: (open: boolean) => void
  onResetOwnerOverlays: () => void
  onExpandedComposerChange?: (props: ExpandedComposerProps | null) => void
}

export function useBotConversationComposer({
  bot,
  room,
  state,
  client,
  sessionId,
  logicalOwnerId,
  memoryScope,
  connected,
  disabled,
  busy,
  botRunning,
  sessionRunning,
  stopping,
  busySendMode,
  quickPromptActionMode,
  mountedRef,
  requestRef,
  perform,
  stopSession,
  setError,
  onFollowEnd,
  setPromptsPickerOpen,
  onResetOwnerOverlays,
  onExpandedComposerChange,
}: UseBotConversationComposerOptions) {
  const savedDraft = useBrowseMemory(store => store.entries[browseKey(memoryScope, logicalOwnerId)]?.draft ?? '')
  const [draft, setDraft] = useState(savedDraft)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const selectionRef = useRef({ start: 0, end: 0 })
  const inputRef = useRef<TextInput>(null)
  const sendingRef = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const activeRun = useMemo(() => botRunning && !stopping ? { sessionId } : undefined, [botRunning, stopping, sessionId])
  const runRef = useRef(activeRun)
  runRef.current = activeRun
  const [atQuery, setAtQuery] = useState<string | null>(null)
  const atSpanStartRef = useRef(0)
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  const [composerExpanded, setComposerExpanded] = useState(false)
  const expandedActivatedRef = useRef(false)
  const [referenceChatOpen, setReferenceChatOpen] = useState(false)
  const [stagedReferences, setStagedReferences] = useState<ReferenceChatCandidate[]>([])
  const [stagedImages, setStagedImages] = useState<StagedBotImage[]>([])
  const [stagedFiles, setStagedFiles] = useState<StagedBotFile[]>([])

  const applyDraft = useCallback((nextText: string) => {
    draftRef.current = nextText
    setDraft(nextText)
    updateBrowseEntry(memoryScope, logicalOwnerId, { draft: nextText })
  }, [memoryScope, logicalOwnerId])

  useEffect(() => {
    const initialDraft = useBrowseMemory.getState().entries[browseKey(memoryScope, logicalOwnerId)]?.draft ?? ''
    draftRef.current = initialDraft
    selectionRef.current = { start: initialDraft.length, end: initialDraft.length }
    setDraft(initialDraft)
    setAtQuery(null)
    setPlusMenuOpen(false)
    setComposerExpanded(false)
    setPromptsPickerOpen(false)
    setReferenceChatOpen(false)
    setStagedReferences([])
    setStagedImages([])
    setStagedFiles([])
    onResetOwnerOverlays()
  }, [memoryScope, logicalOwnerId, setPromptsPickerOpen, onResetOwnerOverlays])

  const updateAtMention = useCallback((nextText: string, cursor: number) => {
    const detected = detectMention(nextText, cursor)
    if (detected === undefined || detected.type !== 'context') {
      setAtQuery(null)
      return
    }
    atSpanStartRef.current = detected.start
    setAtQuery(detected.query)
  }, [])

  const handleDraftChange = useCallback((nextText: string) => {
    if (nextText === draftRef.current) return
    const delta = nextText.length - draftRef.current.length
    applyDraft(nextText)
    const cursor = Math.max(0, Math.min(nextText.length, selectionRef.current.end + delta))
    selectionRef.current = { start: cursor, end: cursor }
    updateAtMention(nextText, cursor)
  }, [applyDraft, updateAtMention])

  const handleSelectionChange = useCallback((event: { nativeEvent: { selection: { start: number; end: number } } }) => {
    const nextSel = event.nativeEvent.selection
    if (nextSel.start === selectionRef.current.start && nextSel.end === selectionRef.current.end) return
    selectionRef.current = nextSel
    if (nextSel.start === nextSel.end) updateAtMention(draftRef.current, nextSel.end)
  }, [updateAtMention])

  const insertAtMention = useCallback((mentionText: string) => {
    const start = Math.max(0, Math.min(draftRef.current.length, atSpanStartRef.current))
    const end = Math.max(start, Math.min(draftRef.current.length, selectionRef.current.end))
    const current = draftRef.current
    const nextText = current.slice(0, start) + mentionText + current.slice(end)
    const nextCursor = start + mentionText.length
    applyDraft(nextText)
    selectionRef.current = { start: nextCursor, end: nextCursor }
    setAtQuery(null)
    inputRef.current?.focus()
  }, [applyDraft])

  const handlePickReferencedChat = useCallback((_mentionText: string, candidate: ReferenceChatCandidate) => {
    setStagedReferences(current =>
      current.some(item => item.sessionId === candidate.sessionId)
        ? current
        : [...current, candidate],
    )
    setAtQuery(null)
    inputRef.current?.focus()
  }, [])

  const botAtMentionGroups = useMemo<MentionGroup[]>(() => {
    if (atQuery === null) return []
    const rows = buildBotMentionRows({
      state,
      currentBotId: bot?.id,
      currentRoom: room,
      query: atQuery,
    })
    if (rows.length === 0) return []
    return [{
      key: 'bots',
      title: s.bots.title,
      items: rows.map(row => ({
        id: row.id,
        icon: row.bot
          ? ({ size = 16 }) => <BotAvatar bot={row.bot!} size={size + 6} />
          : Users,
        title: row.label,
        description: row.description,
        onPress: () => insertAtMention(row.text),
      })),
    }]
  }, [atQuery, state, bot?.id, room, insertAtMention])

  const pickBotImages = useCallback(async () => {
    try {
      await forgetPendingCamera()
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        orderedSelection: true,
        allowsEditing: false,
        quality: 0.9,
        base64: true,
      })
      if (result.canceled || !result.assets) return
      const picked: StagedBotImage[] = []
      for (const asset of result.assets) {
        const mediaType = asset.mimeType ?? 'image/jpeg'
        const data = asset.base64 ?? ''
        if (!BOT_STAGED_IMAGE_TYPES.has(mediaType) || !data) continue
        try {
          if (base64ToBytes(data).byteLength > BOT_STAGED_MAX_BYTES) continue
        } catch {
          continue
        }
        picked.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          mediaType,
          data,
          ...(asset.fileName ? { name: sanitizeBotFileName(asset.fileName, 'image.jpg') } : {}),
        })
      }
      if (picked.length > 0) setStagedImages(current => [...current, ...picked])
    } catch {
      Alert.alert(s.chat.filePickerFailedTitle, s.chat.filePickerFailedBody)
    }
  }, [])

  const pickBotFiles = useCallback(async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        multiple: true,
        copyToCacheDirectory: true,
      })
      if (result.canceled || !result.assets) return
      const picked: StagedBotFile[] = []
      for (const asset of result.assets) {
        const name = sanitizeBotFileName(asset.name, 'file')
        if (typeof asset.size === 'number' && asset.size > BOT_STAGED_MAX_BYTES) {
          Alert.alert(s.chat.filePickerFailedTitle, s.chat.fileSizeUnavailable(name))
          continue
        }
        const data = await new LocalFile(asset.uri).base64()
        if (base64ToBytes(data).byteLength > BOT_STAGED_MAX_BYTES) continue
        picked.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name,
          data,
        })
      }
      if (picked.length > 0) setStagedFiles(current => [...current, ...picked])
    } catch {
      Alert.alert(s.chat.filePickerFailedTitle, s.chat.filePickerFailedBody)
    }
  }, [])

  const sendSubmission = useCallback(async (rawText: string, clearDraft: boolean, action?: BusySendMode): Promise<boolean> => {
    if (sendingRef.current || disabled) return false
    const rawDraft = rawText.trim()
    const submittedRefs = stagedReferences
    const submittedImages = clearDraft ? stagedImages : []
    const submittedFiles = clearDraft ? stagedFiles : []
    const submitted = formatBotSubmission(rawDraft, submittedRefs.map(item => item.mentionText))
    const hasMedia = submittedImages.length > 0 || submittedFiles.length > 0
    if (!submitted && !hasMedia) return false
    if (action && (!activeRun || !bot)) return false
    sendingRef.current = true
    onFollowEnd()
    setError(undefined)
    let message: { endpoint: BotOperation; payload: BotObject }
    const sendMode = botRunning && bot !== undefined && (action ?? busySendMode) === 'steer' ? 'steer' : 'queue'
    try {
      message = submitted
        ? botMessageRequest(state, logicalOwnerId, submitted, sendMode)
        : {
            endpoint: 'send',
            payload: {
              sessionId: logicalOwnerId,
              text: '',
              ...(sendMode === 'steer' ? { mode: sendMode } : {}),
            },
          }
      if (!submitted && state.readOnly !== undefined) {
        throw new Error(s.bots.sessionUnavailable)
      }
    } catch (reason) {
      sendingRef.current = false
      setError(reason instanceof Error ? reason.message : s.bots.unavailable)
      return false
    }
    setSubmitting(true)
    const sendSessionId = sessionId
    const activeRequest = requestRef.current
    if (clearDraft) {
      applyDraft('')
      selectionRef.current = { start: 0, end: 0 }
      setAtQuery(null)
      setStagedImages([])
      setStagedFiles([])
    }
    setStagedReferences([])
    const restoreFailedDraft = () => {
      if (!mountedRef.current || activeRequest.signal.aborted || sessionIdRef.current !== sendSessionId) return
      if (clearDraft) {
        const typedWhileInFlight = draftRef.current.trim()
        const restoredDraft = typedWhileInFlight
          ? (rawDraft ? `${rawDraft}\n${typedWhileInFlight}` : typedWhileInFlight)
          : rawDraft
        applyDraft(restoredDraft)
        selectionRef.current = { start: restoredDraft.length, end: restoredDraft.length }
      }
      if (submittedRefs.length > 0) {
        setStagedReferences(current => {
          const existing = new Set(current.map(item => item.sessionId))
          return [...submittedRefs.filter(item => !existing.has(item.sessionId)), ...current]
        })
      }
      if (submittedImages.length > 0) {
        setStagedImages(current => [...submittedImages, ...current])
      }
      if (submittedFiles.length > 0) {
        setStagedFiles(current => [...submittedFiles, ...current])
      }
    }
    try {
      let payload = message.payload
      if (message.endpoint === 'send' && hasMedia) {
        if (!client) throw new Error(s.bots.unavailable)
        const lifecycle = sendMode === 'steer' ? useAppStore.getState().sessionLifecycles[sessionId] : undefined
        const imageIds = await Promise.all(
          submittedImages.map(img => stageBotImage(client, img, activeRequest.signal)),
        )
        const fileIds = await Promise.all(
          submittedFiles.map(file => stageBotFile(client, file, activeRequest.signal)),
        )
        if (!mountedRef.current || activeRequest.signal.aborted) return false
        // Uploads can outlive the turn. Never redirect an in-flight steer to a new one.
        if (sendMode === 'steer') {
          const current = useAppStore.getState()
          const live = current.sessionLifecycles[sessionId]
          if (!activeRun || runRef.current !== activeRun
            || !canFinishBotSteer(sessionId, current.selectedSession, lifecycle, live)) {
            throw new Error(s.bots.sessionUnavailable)
          }
        }
        payload = {
          ...payload,
          ...(imageIds.length > 0 ? { images: imageIds } : {}),
          ...(fileIds.length > 0 ? { files: fileIds } : {}),
          requestId: `bot-send-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        }
      }
      const result = await perform(message.endpoint, payload)
      if (!result.ok) {
        restoreFailedDraft()
        if (mountedRef.current && !activeRequest.signal.aborted && sessionIdRef.current === sendSessionId) {
          triggerResultHaptic('error')
        }
        return false
      }
      if (mountedRef.current && !activeRequest.signal.aborted && sessionIdRef.current === sendSessionId) {
        if (sendMode === 'steer') triggerLightHaptic()
        else triggerSelectionHaptic()
      }
      return true
    } catch (reason) {
      if (mountedRef.current && !activeRequest.signal.aborted && sessionIdRef.current === sendSessionId) {
        restoreFailedDraft()
        setError(reason instanceof Error ? reason.message : s.bots.unavailable)
      }
      return false
    } finally {
      setSubmitting(false)
      sendingRef.current = false
    }
  }, [
    disabled,
    stagedReferences,
    stagedImages,
    stagedFiles,
    onFollowEnd,
    setError,
    botRunning,
    activeRun,
    bot,
    busySendMode,
    state,
    logicalOwnerId,
    sessionId,
    requestRef,
    applyDraft,
    mountedRef,
    client,
    perform,
  ])

  const send = useCallback((action?: BusySendMode) => sendSubmission(draftRef.current, true, action), [sendSubmission])

  const steerQueueItem = useCallback(async (id: string, rpcId?: string) => {
    if (disabled || (!botRunning && !sessionRunning)) return false
    const activeRequest = requestRef.current
    try {
      const result = await steerBotQueueItem({
        sessionId,
        privateBot: bot !== undefined,
        inbox: botConversationInbox(sessionId, useAppStore.getState().selectedSession),
        id,
        rpcId,
        perform,
        updateQueue: (itemId, itemRpcId) => useAppStore.getState().updateQueueItem(itemId, 'steer', itemRpcId),
      })
      if (!result && mountedRef.current && !activeRequest.signal.aborted) setError(s.bots.unavailable)
      return result
    } catch (reason) {
      if (mountedRef.current && !activeRequest.signal.aborted) setError(reason instanceof Error ? reason.message : s.bots.unavailable)
      return false
    }
  }, [disabled, botRunning, sessionRunning, requestRef, sessionId, bot, perform, mountedRef, setError])

  const pickQuickPrompt = useCallback(async (prompt: CustomPrompt) => {
    setPromptsPickerOpen(false)
    if (quickPromptActionMode === 'fill') {
      const { draft: nextDraft, cursor } = applyQuickPromptDraft(draftRef.current, prompt.text)
      applyDraft(nextDraft)
      selectionRef.current = { start: cursor, end: cursor }
      updateAtMention(nextDraft, cursor)
      requestAnimationFrame(() => inputRef.current?.focus())
      return
    }
    if (!connected) {
      Alert.alert(s.chat.toolPromptSendFailed, s.chat.offlineNotice)
      return
    }
    if (disabled) {
      Alert.alert(s.chat.toolPromptSendFailed, s.chat.toolPromptSendFailed)
      return
    }
    const sent = await sendSubmission(prompt.text, false)
    if (sent) AccessibilityInfo.announceForAccessibility(s.chat.toolPromptSent(prompt.title))
    else Alert.alert(s.chat.toolPromptSendFailed, s.chat.toolPromptSendFailed)
  }, [setPromptsPickerOpen, quickPromptActionMode, applyDraft, updateAtMention, connected, disabled, sendSubmission])

  const onSendPrompt = useCallback(async (promptText: string) => {
    const trimmed = promptText.trim()
    if (!trimmed || disabled) return false
    const activeRequest = requestRef.current
    const sendSessionId = sessionId
    try {
      const message = botMessageRequest(state, logicalOwnerId, trimmed)
      const result = await perform(message.endpoint, message.payload)
      if (mountedRef.current && !activeRequest.signal.aborted && sessionIdRef.current === sendSessionId) {
        if (result.ok) triggerSelectionHaptic()
        else triggerResultHaptic('error')
      }
      return result.ok
    } catch {
      return false
    }
  }, [disabled, state, logicalOwnerId, perform, requestRef, sessionId, mountedRef, sessionIdRef])

  const composerLabel = bot ? s.bots.askBot(bot.name) : room ? s.bots.askBot(room.name) : s.bots.message
  const hasComposerContent = draft.trim().length > 0 || stagedReferences.length > 0 || stagedImages.length > 0 || stagedFiles.length > 0
  const canChooseAction = bot !== undefined && botRunning && !/^\/(?:btw|side)(?:\s|$)/.test(draft.trimStart())
  const placeholder = canChooseAction ? s.settings.busyPlaceholder : composerLabel
  const replyActive = sessionRunning
  const composerSendDisabled = disabled || submitting || !hasComposerContent

  const draftChangeRef = useRef(handleDraftChange)
  draftChangeRef.current = handleDraftChange
  const selectionChangeRef = useRef(handleSelectionChange)
  selectionChangeRef.current = handleSelectionChange
  const sendRef = useRef(send)
  sendRef.current = send
  const busyActions = useMemo(() => canChooseAction ? {
    preferred: busySendMode,
    submit: (action: BusySendMode) => sendRef.current(action),
  } : undefined, [canChooseAction, busySendMode])
  const hasAttachments = stagedReferences.length + stagedImages.length + stagedFiles.length > 0
  const stopRef = useRef(stopSession)
  stopRef.current = stopSession

  const composerInputBridge = useMemo<ComposerInputBridge>(() => ({
    composerInputRef: inputRef,
    mentionType: atQuery !== null && botAtMentionGroups.length > 0 ? 'context' : null,
    mentionGroups: botAtMentionGroups,
    closeMention: () => setAtQuery(null),
    onChangeText: next => draftChangeRef.current(next),
    onSelectionChange: event => selectionChangeRef.current(event),
  }), [atQuery, botAtMentionGroups])

  useEffect(() => {
    if (composerExpanded) expandedActivatedRef.current = true
    if (!expandedActivatedRef.current) return
    onExpandedComposerChange?.({
      visible: composerExpanded,
      onClose: () => setComposerExpanded(false),
      draft,
      input: {
        onChangeText: next => {
          draftChangeRef.current(next)
          setAtQuery(null)
        },
        onSelectionChange: event => {
          selectionChangeRef.current(event)
          setAtQuery(null)
        },
      },
      accessibilityLabel: composerLabel,
      placeholder,
      busyActions,
      hasAttachments,
      highlightMentionTokens: false,
      replyActive,
      stopping,
      sending: busy || submitting,
      sendDisabled: composerSendDisabled,
      onSubmit: () => void sendRef.current(),
      onStop: () => void stopRef.current(),
    })
  }, [
    onExpandedComposerChange,
    composerExpanded,
    draft,
    composerLabel,
    placeholder,
    busyActions,
    hasAttachments,
    replyActive,
    stopping,
    busy,
    submitting,
    composerSendDisabled,
    setAtQuery,
  ])

  useEffect(() => () => {
    expandedActivatedRef.current = false
    onExpandedComposerChange?.(null)
  }, [onExpandedComposerChange])

  return {
    draft,
    atQuery,
    setAtQuery,
    plusMenuOpen,
    setPlusMenuOpen,
    composerExpanded,
    setComposerExpanded,
    referenceChatOpen,
    setReferenceChatOpen,
    stagedReferences,
    setStagedReferences,
    stagedImages,
    setStagedImages,
    stagedFiles,
    setStagedFiles,
    handleDraftChange,
    handleSelectionChange,
    insertAtMention,
    handlePickReferencedChat,
    botAtMentionGroups,
    pickBotImages,
    pickBotFiles,
    submitting,
    sendSubmission,
    send,
    steerQueueItem,
    pickQuickPrompt,
    onSendPrompt,
    composerLabel,
    placeholder,
    busyActions,
    hasComposerContent,
    replyActive,
    composerSendDisabled,
    composerInputBridge,
  }
}
