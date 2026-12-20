import {
  object,
  objects,
  text,
  type BotEntry,
  type BotObject,
  type BotRoom,
  type BotState,
} from '../../services/bot-catalog'

export interface BotModelGroup {
  provider: string
  label: string
  items: BotObject[]
}

export interface BotModelPresentation {
  activeModelRef: string
  available: boolean
  title: string
  provider: string
}

export interface UsageTarget {
  id?: string
  name?: string
}

export interface ParsedUsageRow {
  isOfficial: boolean
  ownerId: string
  ownerName: string
  primaryTitle: string
  secondaryTitle: string
  calls: number
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  /** Input token total shown in the detail breakdown (`input + cacheRead + cacheWrite` for 9-column rows, `input` for legacy rows). */
  detailInputTokens: number
}

export interface UsageSummary {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  promptInput: number
  total: number
  cacheHitPercent: number
}

export interface UsageDetailRow {
  primaryTitle: string
  secondaryTitle: string
  calls: number
  inputTokens: number
  outputTokens: number
}

function toNonNegativeNumber(value: unknown): number {
  const num = Number(value ?? 0)
  return Number.isFinite(num) && num > 0 ? num : 0
}

export function isNonEmptyObject(value: BotObject | undefined): boolean {
  return value !== undefined && Object.keys(value).length > 0
}

export function groupBotModels(models: BotObject[]): BotModelGroup[] {
  const groups = new Map<string, BotObject[]>()
  for (const model of models) {
    const ref = text(model.ref)
    const provider = text(model.provider) || text(model.providerName) || ref.split('/')[0] || 'default'
    const existing = groups.get(provider)
    if (existing) existing.push(model)
    else groups.set(provider, [model])
  }
  return [...groups].map(([provider, items]) => ({
    provider,
    label: text(items[0]?.providerName) || provider,
    items,
  }))
}

export function filterBotSchedules(
  schedulesData: BotObject[] | null,
  bot?: BotEntry,
  room?: BotRoom,
): BotObject[] {
  if (!schedulesData) return []
  if (bot) {
    return schedulesData.filter(
      t =>
        text(t.botId) === bot.id
        || text(t.sessionId) === bot.sessionId
        || (bot.parts ?? []).includes(text(t.sessionId)),
    )
  }
  if (room) {
    return schedulesData.filter(
      t =>
        text(t.roomId) === room.id
        || text(t.sessionId) === room.sessionId
        || (room.ownParts ?? []).includes(text(t.sessionId)),
    )
  }
  return []
}

export function resolveBotModelPresentation(
  bot: BotEntry | undefined,
  state: Pick<BotState, 'defaultModel' | 'models'>,
  defaultModelLabel: string,
): BotModelPresentation {
  const activeModelRef = bot ? bot.model || bot.appliedModel || state.defaultModel || '' : ''
  const matchedModel = activeModelRef ? state.models.find(m => text(m.ref) === activeModelRef) : undefined
  const available = !activeModelRef || state.models.length === 0 || Boolean(matchedModel && !matchedModel.needsKey)
  const title = activeModelRef
    ? text(matchedModel?.name) || text(matchedModel?.label) || activeModelRef
    : defaultModelLabel
  const provider = activeModelRef
    ? text(matchedModel?.providerName) || text(matchedModel?.provider) || activeModelRef.split('/')[0] || ''
    : ''
  return {
    activeModelRef,
    available,
    title,
    provider,
  }
}

export function parseUsageRows(
  usageData: BotObject | null | undefined,
  fallbackTitle = '',
): ParsedUsageRow[] {
  if (!usageData || !Array.isArray(usageData.rows)) return []
  const owners = objects(usageData.owners)
  const models = objects(usageData.models)
  const parsed: ParsedUsageRow[] = []

  for (const rawRow of usageData.rows) {
    if (!Array.isArray(rawRow)) continue
    const cells = rawRow as unknown[]
    const isOfficial = typeof cells[1] === 'number' && Number.isInteger(cells[1]) && cells.length >= 9
    if (isOfficial) {
      const ownerIndex = Number(cells[1])
      const modelIndex = typeof cells[2] === 'number' ? Number(cells[2]) : -1
      const ownerMeta = ownerIndex >= 0 ? owners[ownerIndex] : undefined
      const modelMeta = modelIndex >= 0 ? models[modelIndex] : undefined
      const ownerId = text(ownerMeta?.id)
      const ownerName = text(ownerMeta?.name)
      const input = toNonNegativeNumber(cells[4])
      const cacheRead = toNonNegativeNumber(cells[5])
      const cacheWrite = toNonNegativeNumber(cells[6])
      const output = toNonNegativeNumber(cells[7])
      const calls = toNonNegativeNumber(cells[8])
      parsed.push({
        isOfficial: true,
        ownerId,
        ownerName,
        primaryTitle:
          text(modelMeta?.name)
          || text(modelMeta?.model)
          || ownerName
          || text(cells[0])
          || fallbackTitle,
        secondaryTitle: text(cells[0]),
        calls,
        input,
        cacheRead,
        cacheWrite,
        output,
        detailInputTokens: input + cacheRead + cacheWrite,
      })
    } else {
      const rowOwner = text(cells[0])
      const calls = toNonNegativeNumber(cells[2])
      const input = toNonNegativeNumber(cells[3])
      const output = toNonNegativeNumber(cells[4])
      const cacheRead = toNonNegativeNumber(cells[5])
      parsed.push({
        isOfficial: false,
        ownerId: '',
        ownerName: rowOwner,
        primaryTitle: rowOwner || fallbackTitle,
        secondaryTitle: text(cells[1]),
        calls,
        input,
        cacheRead,
        cacheWrite: 0,
        output,
        detailInputTokens: input,
      })
    }
  }

  return parsed
}

function matchesUsageOwner(
  row: ParsedUsageRow,
  target: UsageTarget,
  mode: 'summary' | 'detail',
): boolean {
  const targetId = target.id ?? ''
  const targetName = target.name ?? ''
  if (row.isOfficial) {
    return !targetId || row.ownerId === targetId || row.ownerName === targetName
  }
  if (mode === 'detail') return true
  return !targetName || row.ownerName === targetName || row.ownerName === targetId
}

export function buildUsageSummary(
  runStats: BotObject | null | undefined,
  usageData: BotObject | null | undefined,
  target: UsageTarget,
): UsageSummary {
  const tu = runStats ? object(runStats.tokenUsage) : {}
  let input = toNonNegativeNumber(tu.inputTokens ?? tu.uncachedInputTokens)
  let output = toNonNegativeNumber(tu.outputTokens)
  let cacheRead = toNonNegativeNumber(tu.cacheReadTokens ?? tu.cachedInputTokens)
  let cacheWrite = toNonNegativeNumber(tu.cacheWriteTokens)

  if (input + cacheRead + cacheWrite + output <= 0) {
    for (const row of parseUsageRows(usageData)) {
      if (!matchesUsageOwner(row, target, 'summary')) continue
      input += row.input
      cacheRead += row.cacheRead
      cacheWrite += row.cacheWrite
      output += row.output
    }
  }

  const promptInput = input + cacheRead + cacheWrite
  const total = promptInput + output
  const cacheHitPercent = promptInput > 0 ? Math.round((cacheRead / promptInput) * 100) : 0
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    promptInput,
    total,
    cacheHitPercent,
  }
}

export function buildUsageDetailRows(
  usageData: BotObject | null | undefined,
  target: UsageTarget,
  fallbackTitle: string,
  limit = 50,
): UsageDetailRow[] {
  const rows = parseUsageRows(usageData, fallbackTitle).filter(row =>
    matchesUsageOwner(row, target, 'detail'),
  )
  return rows.slice(0, limit).map(row => ({
    primaryTitle: row.primaryTitle,
    secondaryTitle: row.secondaryTitle,
    calls: row.calls,
    inputTokens: row.detailInputTokens,
    outputTokens: row.output,
  }))
}
