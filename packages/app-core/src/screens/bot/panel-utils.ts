import { strings as s } from '../../locales/i18n'
import {
  object,
  objects,
  text,
  type BotEntry,
  type BotObject,
  type BotOperation,
  type BotRoom,
} from '../../services/bot-catalog'
import type { ScheduleCreateRequest } from '../../types'
import { nextDailyAt } from '../automation-schedule-logic'

export type BotPerformFn = (
  operation: BotOperation,
  payload?: BotObject,
) => Promise<{ ok: boolean; value?: unknown }>

export type ScheduleKind = 'daily' | 'weekly' | 'every' | 'once'

export type BrowserGrantDuration = 'hour' | 'today' | 'week' | 'always'

export interface SchedulePayloads {
  whenPayload: BotObject
  fallbackReq: ScheduleCreateRequest
}

export interface KnownFolderItem {
  path: string
  title: string
}

export interface BrowseFolderEntry {
  name: string
  path: string
}

export interface FolderBrowseResult {
  path: string
  parent: string | null
  entries: BrowseFolderEntry[]
}

export function folderBasename(path?: string): string {
  const clean = String(path ?? '').replace(/[\\/]+$/, '')
  if (!clean) return ''
  return clean.split(/[\\/]/).pop() || clean
}

export function formatCompactTokens(total: number): string {
  if (!Number.isFinite(total) || total <= 0) return '0'
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M`
  if (total >= 1_000) return `${(total / 1_000).toFixed(1)}K`
  return String(Math.round(total))
}

function formatIntervalSummary(task: BotObject): string {
  const scheduleObj = object(task.schedule)
  const everySec = Number(task.everySeconds ?? Number(scheduleObj.everyMs ?? 0) / 1000)
  if (everySec >= 86_400) return `${Math.round(everySec / 86_400)}d`
  if (everySec >= 3_600) return `${Math.round(everySec / 3_600)}h`
  if (everySec >= 60) return `${Math.max(1, Math.round(everySec / 60))}m`
  return s.bots.scheduleInterval
}

function formatOnceSummary(task: BotObject): string {
  const scheduled = text(task.scheduledAt)
  if (!scheduled) return s.bots.scheduleOnce
  const d = new Date(scheduled)
  if (Number.isNaN(d.getTime())) return s.bots.scheduleOnce
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${s.bots.scheduleOnce} · ${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`
}

export function formatScheduleSummary(task: BotObject): string {
  const scheduleObj = object(task.schedule)
  const kind = text(task.kind) || text(scheduleObj.kind)
  const time = (text(task.time) || text(scheduleObj.time)).replace(/:00$/, '')
  if (kind === 'daily') return time ? `${s.bots.scheduleDaily} ${time}` : s.bots.scheduleDaily
  if (kind === 'weekly') return time ? `${s.bots.scheduleWeekly} ${time}` : s.bots.scheduleWeekly
  if (kind === 'every' || kind === 'interval') return formatIntervalSummary(task)
  if (kind === 'at' || kind === 'once' || kind === 'after') return formatOnceSummary(task)
  return text(task.cadence) || text(task.expression) || s.bots.scheduledTasks
}

export function isScheduleTaskPaused(task: BotObject): boolean {
  return text(task.status) === 'paused' || text(task.state) === 'paused'
}

export function filterSchedulesForTarget(
  tasks: BotObject[],
  bots: BotEntry[],
  rooms: BotRoom[],
  fixedBotId?: string,
  fixedRoomId?: string,
): BotObject[] {
  if (fixedBotId) {
    const bot = bots.find(b => b.id === fixedBotId)
    return tasks.filter(
      t =>
        text(t.botId) === fixedBotId
        || (bot !== undefined && (text(t.sessionId) === bot.sessionId || (bot.parts ?? []).includes(text(t.sessionId)))),
    )
  }
  if (fixedRoomId) {
    const room = rooms.find(r => r.id === fixedRoomId)
    return tasks.filter(
      t =>
        text(t.roomId) === fixedRoomId
        || (room !== undefined && (text(t.sessionId) === room.sessionId || (room.ownParts ?? []).includes(text(t.sessionId)))),
    )
  }
  return tasks
}

export function resolveScheduleOwnerName(
  task: BotObject,
  bots: BotEntry[],
  rooms: BotRoom[],
): string {
  const botId = text(task.botId)
  if (botId) return bots.find(b => b.id === botId)?.name ?? (text(task.botName) || botId)
  const roomId = text(task.roomId)
  if (roomId) return rooms.find(r => r.id === roomId)?.name ?? (text(task.roomName) || roomId)
  const sid = text(task.sessionId)
  const bot = bots.find(b => b.sessionId === sid || (b.parts ?? []).includes(sid))
  if (bot) return bot.name
  const room = rooms.find(r => r.sessionId === sid || (r.ownParts ?? []).includes(sid))
  return room ? room.name : ''
}

export function buildSchedulePayloads(input: {
  title: string
  prompt: string
  kind: ScheduleKind
  timeText: string
  weekdays: number[]
  everyMinutes: string
  timeZone: string
  now?: Date
}): SchedulePayloads {
  const trimmedTitle = input.title.trim()
  const trimmedPrompt = input.prompt.trim()
  const normalizedTime = /^\d{2}:\d{2}$/.test(input.timeText.trim()) ? input.timeText.trim() : '09:00'

  if (input.kind === 'daily') {
    return {
      whenPayload: { kind: 'daily', time: normalizedTime, timeZone: input.timeZone },
      fallbackReq: {
        title: trimmedTitle,
        prompt: trimmedPrompt,
        daily: { time: `${normalizedTime}:00`, time_zone: input.timeZone },
      },
    }
  }
  if (input.kind === 'weekly') {
    const days = input.weekdays.length > 0 ? input.weekdays : [1]
    return {
      whenPayload: { kind: 'weekly', time: normalizedTime, weekdays: days, timeZone: input.timeZone },
      fallbackReq: {
        title: trimmedTitle,
        prompt: trimmedPrompt,
        weekly: { time: `${normalizedTime}:00`, time_zone: input.timeZone, weekdays: days },
      },
    }
  }
  if (input.kind === 'every') {
    const mins = Math.max(1, Math.min(7 * 24 * 60, Number.parseInt(input.everyMinutes, 10) || 60))
    return {
      whenPayload: { kind: 'every', minutes: mins, timeZone: input.timeZone },
      fallbackReq: { title: trimmedTitle, prompt: trimmedPrompt, every_seconds: mins * 60 },
    }
  }
  const iso = nextDailyAt(normalizedTime, input.now ?? new Date()).toISOString()
  return {
    whenPayload: { kind: 'at', at: iso, timeZone: input.timeZone },
    fallbackReq: { title: trimmedTitle, prompt: trimmedPrompt, at: iso },
  }
}

export function normalizeGrantSite(rawSite: string): string {
  return rawSite.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
}

export function computeGrantUntil(duration: BrowserGrantDuration, nowMs = Date.now()): number | null {
  if (duration === 'hour') return nowMs + 3_600_000
  if (duration === 'today') {
    const end = new Date(nowMs)
    end.setHours(23, 59, 59, 999)
    return end.getTime()
  }
  if (duration === 'week') return nowMs + 7 * 86_400_000
  return null
}

export function formatGrantUntilLabel(untilVal: unknown, nowMs = Date.now()): string {
  if (untilVal === null || untilVal === undefined) return s.bots.browserDurAlways
  const ts = Number(untilVal)
  if (!Number.isFinite(ts) || ts <= 0) return s.bots.browserDurAlways
  const diff = ts - nowMs
  if (diff <= 0) return s.dsBotSettings.grantExpired
  if (diff <= 3_700_000) return s.bots.browserDurHour
  if (diff <= 86_400_000) return s.bots.browserDurToday
  return s.bots.browserDurWeek
}

export function extractGrantActions(grant: BotObject): string[] {
  const rawKinds = Array.isArray(grant.kinds)
    ? grant.kinds
    : Array.isArray(grant.actions)
      ? grant.actions
      : []
  return rawKinds.map(a => String(a))
}

export function buildUpdatedBrowserGrants(
  existing: BotObject[] | undefined,
  normalizedSite: string,
  actions: string[],
  until: number | null,
): BotObject[] {
  const filtered = (existing ?? []).filter(g => text(g.site) !== normalizedSite)
  const nextGrant: BotObject = {
    site: normalizedSite,
    kinds: actions,
    ...(until !== null ? { until } : {}),
  }
  return [...filtered, nextGrant]
}

export function buildMemoryOwnerPayload(ownerId: string, isGroup?: boolean): BotObject {
  return isGroup ? { roomId: ownerId } : { botId: ownerId }
}

function nonemptyText(v: unknown): boolean {
  return typeof v === 'string' && v.trim().length > 0
}

export function parseKnownFoldersResponse(res: unknown): KnownFolderItem[] {
  const info = object(res)
  return objects(info.folders)
    .map(f => ({
      path: text(f.path),
      title: text(f.title) || folderBasename(text(f.path)),
    }))
    .filter(f => f.path !== '')
}

export function parseFolderBrowseResponse(res: unknown): FolderBrowseResult {
  const info = object(res)
  const crumbs = objects(info.crumbs)
  const parent = crumbs.length > 1 ? text(crumbs[crumbs.length - 2]?.path) : null
  const entries = objects(info.entries)
    .filter(e => e.hidden !== true && nonemptyText(e.path))
    .map(e => ({
      name: text(e.name) || folderBasename(text(e.path)),
      path: text(e.path),
    }))
  return {
    path: text(info.path),
    parent: parent || null,
    entries,
  }
}
