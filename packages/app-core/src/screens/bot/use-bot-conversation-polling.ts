import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { strings as s } from '../../locales/i18n'
import { object, objects, text, type BotEntry, type BotObject, type BotRemoteClient, type BotRoom } from '../../services/bot-catalog'
import { downloadBotFileChunked, saveBotDownloadedFile } from '../../services/bot-media'
import { browseScope, saveGroupRound } from '../../services/browse-memory'
import { botDownloadRef, cacheDownload, findDownload, type DownloadRef } from '../../services/download-cache'
import { useAppStore } from '../../state/store'
import type { ChatItem } from '../../types'
import { waitStartedAt } from './conversation-rows'

export interface SavedBotFile {
  ref: DownloadRef
  file: BotObject
  sessionId: string
  name: string
}

export interface UseBotConversationPollingOptions {
  bot?: BotEntry
  room?: BotRoom
  client?: BotRemoteClient
  sessionId: string
  downloadScope?: string
  active: boolean
  connected: boolean
  ready: boolean
  messages: readonly ChatItem[]
  selectedRunning: boolean
  pendingWaits: readonly BotObject[]
  hasLiveFooterWork: boolean
  hasPendingBtw: boolean
  feedConnected: boolean
  roomFeedTick: number
  refreshLive: (options?: { forceFull?: boolean }) => Promise<void>
  setError: (error: string | undefined) => void
  onSessionReset: () => void
  onMarkManualScroll: () => void
}

export interface BotConversationPollingResult {
  mountedRef: MutableRefObject<boolean>
  requestRef: MutableRefObject<AbortController>
  progress: BotObject[]
  speaking: string[]
  earlier: BotObject[]
  cursor: unknown
  olderBusy: boolean
  waitNow: number
  savedFile: SavedBotFile | undefined
  setSavedFile: (saved: SavedBotFile | undefined) => void
  earlierPage: () => Promise<void>
  onDownloadPresented: (file: BotObject, fallbackSessionId?: string, refresh?: boolean) => Promise<void>
}

export function useBotConversationPolling({
  bot,
  room,
  client,
  sessionId,
  downloadScope,
  active,
  connected,
  ready,
  messages,
  selectedRunning,
  pendingWaits,
  hasLiveFooterWork,
  hasPendingBtw,
  feedConnected,
  roomFeedTick,
  refreshLive,
  setError,
  onSessionReset,
  onMarkManualScroll,
}: UseBotConversationPollingOptions): BotConversationPollingResult {
  const [progress, setProgress] = useState<BotObject[]>([])
  const [speaking, setSpeaking] = useState<string[]>([])
  const [earlier, setEarlier] = useState<BotObject[]>([])
  const [cursor, setCursor] = useState<unknown>(undefined)
  const [olderBusy, setOlderBusy] = useState(false)
  const [savedFile, setSavedFile] = useState<SavedBotFile>()
  const olderBusyRef = useRef(false)
  const [waitNow, setWaitNow] = useState(() => Date.now())
  const mountedRef = useRef(true)
  const requestRef = useRef(new AbortController())

  const roomId = room?.id
  const botId = bot?.id

  useEffect(() => {
    olderBusyRef.current = false
    setEarlier([])
    setCursor(undefined)
    setProgress([])
    setSpeaking([])
    setOlderBusy(false)
    setError(undefined)
    onSessionReset()
  }, [sessionId, setError, onSessionReset])

  useEffect(() => {
    mountedRef.current = true
    const controller = new AbortController()
    requestRef.current = controller
    setSavedFile(undefined)
    return () => {
      mountedRef.current = false
      controller.abort()
    }
  }, [sessionId, downloadScope])

  useEffect(() => {
    if (roomId === undefined || !active || !connected || client === undefined) {
      setSpeaking([])
      if (!connected) setProgress([])
      return
    }
    const control = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      try {
        const value = await client.call('room-progress', { roomId }, control.signal)
        if (!control.signal.aborted) {
          setSpeaking([...new Set(objects(value).flatMap(entry => Array.isArray(entry.speaking) ? entry.speaking.filter((id): id is string => typeof id === 'string') : typeof entry.speaking === 'string' ? [entry.speaking] : []))])
          const store = useAppStore.getState()
          if (store.config?.baseUrl && store.selectedDevice?.identityKey) {
            for (const entry of objects(value)) {
              if (typeof entry.callId === 'string') saveGroupRound(browseScope(store), sessionId, `call:${entry.callId}`, objects(entry.replies))
            }
          }
        }
        if (!control.signal.aborted) {
          setProgress(objects(value).filter(entry => {
            const call = (useAppStore.getState().messages[sessionId] ?? []).find(item => item.id === entry.callId)
            return call?.kind !== 'tool' || (call.state !== 'finished' && call.state !== 'failed')
          }).flatMap(entry => objects(entry.replies)))
        }
      } catch { /* The parent state refresh reports connection and Host errors. */ }
      if (!control.signal.aborted) timer = setTimeout(() => void tick(), feedConnected ? 15_000 : 2_000)
    }
    void tick()
    return () => {
      control.abort()
      clearTimeout(timer)
    }
  }, [client, roomId, sessionId, active, connected, feedConnected, roomFeedTick])

  const earlierPage = useCallback(async () => {
    if (olderBusyRef.current || (!bot && !room) || !client || cursor === null) return
    olderBusyRef.current = true
    onMarkManualScroll()
    setOlderBusy(true)
    setError(undefined)
    const signal = requestRef.current.signal
    try {
      if (room !== undefined) {
        const ownParts = room.ownParts ?? []
        const currentPartIdx = ownParts.indexOf(sessionId)
        const initialPart = currentPartIdx > 0 ? currentPartIdx - 1 : ownParts.length - 1
        const defaultCursor = cursor === undefined && initialPart >= 0
          ? { part: initialPart }
          : cursor
        const value = object(await client.call('room-chat', {
          roomId: room.id,
          ...(defaultCursor === undefined ? {} : { cursor: defaultCursor }),
        }, signal))
        if (!mountedRef.current || signal.aborted) return
        setEarlier(current => {
          const knownItems = new Set(current.filter(entry => typeof entry.id === 'string').map(entry => `${text(entry.kind)}:${text(entry.id)}`))
          const items = objects(value.items).filter(entry => typeof entry.id !== 'string' || !knownItems.has(`${text(entry.kind)}:${text(entry.id)}`))
          return [...items, ...current]
        })
        setCursor(value.cursor ?? null)
        return
      }
      if (!bot) return
      const value = object(await client.call('earlier', { sessionId, ...(cursor === undefined ? {} : { cursor }) }, signal))
      if (!mountedRef.current || signal.aborted) return
      setEarlier(current => {
        const knownBtw = new Set(current.filter(entry => entry.kind === 'btw').map(entry => entry.id))
        const cards = objects(value.btw).filter(entry => entry.botId === bot.id && !knownBtw.has(entry.id)).map(entry => ({ ...entry, kind: 'btw', pageCursor: cursor }))
        const knownItems = new Set(current.filter(entry => typeof entry.id === 'string').map(entry => `${text(entry.kind)}:${text(entry.id)}`))
        const items = objects(value.items).filter(entry => typeof entry.id !== 'string' || !knownItems.has(`${text(entry.kind)}:${text(entry.id)}`))
        return [...items, ...cards.reverse(), ...current]
      })
      setCursor(value.cursor ?? null)
    } catch {
      if (mountedRef.current && !signal.aborted) setError(s.bots.earlierUnavailable)
    } finally {
      olderBusyRef.current = false
      if (mountedRef.current && !signal.aborted) setOlderBusy(false)
    }
  }, [bot, room, client, cursor, sessionId, onMarkManualScroll, setError])

  // A part can roll over while its aside is still answering. Current roster polls
  // no longer include it, so refresh only historical pages with a pending aside.
  const pendingAsidePages = JSON.stringify([
    ...new Map(
      earlier
        .filter(entry => entry.kind === 'btw' && entry.status === 'answering')
        .map(entry => [JSON.stringify(entry.pageCursor ?? null), entry.pageCursor ?? null]),
    ).values(),
  ])

  useEffect(() => {
    if (!active || !connected || !client || botId === undefined || pendingAsidePages === '[]') return
    const control = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      try {
        for (const pageCursor of JSON.parse(pendingAsidePages) as unknown[]) {
          const value = object(await client.call('earlier', { sessionId, ...(pageCursor === null ? {} : { cursor: pageCursor }) }, control.signal))
          if (control.signal.aborted) return
          const cards = new Map(objects(value.btw).filter(card => card.botId === botId).map(card => [card.id, card]))
          setEarlier(current => current.map(entry => entry.kind === 'btw' && cards.has(entry.id) ? { ...cards.get(entry.id), kind: 'btw', pageCursor: entry.pageCursor } : entry))
        }
      } catch { /* Preserve the snapshot; the parent reports connection failures. */ }
      if (!control.signal.aborted) timer = setTimeout(() => void tick(), 3000)
    }
    void tick()
    return () => {
      control.abort()
      clearTimeout(timer)
    }
  }, [active, connected, botId, client, sessionId, pendingAsidePages])

  useEffect(() => {
    if (!active || pendingWaits.length === 0) return
    let timer: ReturnType<typeof setTimeout>
    const tick = () => {
      const now = Date.now()
      setWaitNow(now)
      // Each wait has its own minute boundary, independent of when the screen
      // opened. Recompute after live replacements and when returning to the tab.
      const delay = pendingWaits.reduce((next, wait) => {
        const at = waitStartedAt(wait.at)
        return at === undefined || at > now ? next : Math.min(next, 60_000 - ((now - at) % 60_000))
      }, 60_000)
      timer = setTimeout(tick, delay)
    }
    tick()
    return () => clearTimeout(timer)
  }, [pendingWaits, active])

  const interactiveSignal = useMemo(() => {
    const parts = [selectedRunning ? '1' : '0']
    for (const item of messages) {
      if (item.kind === 'approval') {
        parts.push(`a:${item.id}:${item.outcome ?? 'open'}`)
      } else if (
        item.kind === 'tool'
        && (
          item.toolKey === 'ask_user'
          || item.toolKey === 'show_view'
          || item.toolKey === 'request_connector'
          || item.toolKey === 'mail_send'
          || item.toolKey?.startsWith('computer_')
        )
      ) {
        parts.push(`t:${item.id}:${item.state}`)
      }
    }
    return parts.join('|')
  }, [messages, selectedRunning])

  const prevInteractiveSignalRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    prevInteractiveSignalRef.current = undefined
  }, [sessionId])

  useEffect(() => {
    if (!active || !connected || !ready) return
    const prev = prevInteractiveSignalRef.current
    prevInteractiveSignalRef.current = interactiveSignal
    if (prev === undefined || prev === interactiveSignal) return
    void refreshLive({ forceFull: true })
  }, [active, connected, ready, interactiveSignal, refreshLive])

  useEffect(() => {
    if (!active || !connected || !ready) return
    const control = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const intervalMs = feedConnected
      ? (hasLiveFooterWork ? 8_000 : 15_000)
      : (hasLiveFooterWork ? 1_500 : 3_000)
    const tick = async () => {
      await refreshLive({ forceFull: hasPendingBtw })
      if (!control.signal.aborted) {
        timer = setTimeout(() => void tick(), intervalMs)
      }
    }
    timer = setTimeout(() => void tick(), intervalMs)
    return () => {
      control.abort()
      clearTimeout(timer)
    }
  }, [active, connected, ready, sessionId, hasLiveFooterWork, hasPendingBtw, feedConnected, refreshLive])

  const onDownloadPresented = useCallback(async (file: BotObject, fallbackSessionId?: string, refresh = false) => {
    const activeRequest = requestRef.current
    const signal = activeRequest.signal
    const fileSessionId = text(file.sessionId) || fallbackSessionId || sessionId
    const seq = typeof file.seq === 'number' ? file.seq : undefined
    const index = typeof file.index === 'number' ? file.index : 0
    const attachmentId = text(file.attachmentId) || undefined
    const name = text(file.name) || text(file.path).split(/[\\/]/).pop() || 'file'
    const target = { sessionId: fileSessionId, attachmentId, seq, index, name }
    const ref = botDownloadRef(downloadScope, target)
    try {
      const cached = !refresh && ref ? await findDownload(ref) : undefined
      if (!mountedRef.current || signal.aborted) return
      if (cached && ref) {
        setSavedFile({ ref, file, sessionId: fileSessionId, name: cached.stat.absolutePath })
        return
      }
      if (!connected || !client) {
        setError(s.tools.noLocalCopy)
        return
      }
      await client.negotiate(signal)
      if (!mountedRef.current || signal.aborted) return
      const downloaded = await downloadBotFileChunked(client, target, {
        chunked: client.hasCapability('file-download-chunks'),
        signal,
      })
      if (!mountedRef.current || signal.aborted) return
      if (await saveBotDownloadedFile(downloaded)) {
        const { bytes } = downloaded
        const stored = await cacheDownload(
          ref,
          { absolutePath: downloaded.name, version: 'bot', bytes: bytes.length },
          (offset, length) => bytes.subarray(offset, offset + length),
          signal,
        )
        if (!stored && !signal.aborted) setError(s.tools.savedWithoutCache)
      }
    } catch (reason) {
      if (!mountedRef.current || signal.aborted) return
      setError(reason instanceof Error ? reason.message : s.bots.unavailable)
    }
  }, [client, sessionId, downloadScope, connected, setError])

  return {
    mountedRef,
    requestRef,
    progress,
    speaking,
    earlier,
    cursor,
    olderBusy,
    waitNow,
    savedFile,
    setSavedFile,
    earlierPage,
    onDownloadPresented,
  }
}
