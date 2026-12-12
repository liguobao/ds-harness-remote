import {
  MAX_ATTENTION_TITLE_CHARS,
  type AttentionItem,
} from '@ds-harness-remote/protocol'
import { harnessDisplayName, parseHandoffPreview, sanitizeHandoffDisplayTitle } from '../lib/handoff-preview'
import { strings } from '../locales/i18n'

/** A raw session id is never a title: DS-Bot sessions get their platform label, others the local default. */
export function attentionFallbackTitle(item: Pick<AttentionItem, 'backend' | 'mode'>): string {
  return item.mode === 'bot' || item.backend === 'ds-bot'
    ? 'DS-Bot'
    : strings.comfort.liveTaskDefaultTitle
}

function matchesBareId(trimmed: string, id: string): boolean {
  return trimmed === id || (id.length > MAX_ATTENTION_TITLE_CHARS && trimmed === id.slice(0, MAX_ATTENTION_TITLE_CHARS))
}

export function isBareSessionId(title: string | undefined, sessionId: string): boolean {
  if (title === undefined) return false
  const trimmed = title.trim()
  const id = sessionId.trim()
  if (trimmed.length === 0 || id.length === 0) return false
  if (matchesBareId(trimmed, id)) return true
  const colonIndex = id.indexOf(':')
  if (colonIndex <= 0) return false
  const afterFirst = id.slice(colonIndex + 1)
  if (afterFirst.length > 0 && matchesBareId(trimmed, afterFirst)) return true
  if (!id.startsWith('acp:')) return false
  const secondColon = afterFirst.indexOf(':')
  if (secondColon <= 0) return false
  const nativeId = afterFirst.slice(secondColon + 1)
  return nativeId.length > 0 && matchesBareId(trimmed, nativeId)
}

/** Normalizes any AttentionItem title: rejects bare session ids, sanitizes handoff markers, and caps length. */
export function normalizeAttentionTitle(
  item: Pick<AttentionItem, 'backend' | 'mode' | 'sessionId' | 'sessionTitle'>,
): string {
  const raw = item.sessionTitle.trim()
  if (raw.length === 0 || isBareSessionId(raw, item.sessionId)) {
    return attentionFallbackTitle(item).slice(0, MAX_ATTENTION_TITLE_CHARS)
  }
  const preview = parseHandoffPreview(raw)
  const fallback = preview?.sourceBackend && preview?.targetBackend
    ? `${harnessDisplayName(preview.sourceBackend)} → ${harnessDisplayName(preview.targetBackend)}`
    : strings.handoff.title
  return (sanitizeHandoffDisplayTitle(raw, fallback) ?? raw).slice(0, MAX_ATTENTION_TITLE_CHARS)
}

function sanitizeAttentionItem(item: AttentionItem): AttentionItem {
  const nextTitle = normalizeAttentionTitle(item)
  return nextTitle === item.sessionTitle ? item : { ...item, sessionTitle: nextTitle }
}

export function sanitizeAttentionItems(items: readonly AttentionItem[]): AttentionItem[] {
  let changed = false
  const next = items.map(item => {
    const clean = sanitizeAttentionItem(item)
    if (clean !== item) changed = true
    return clean
  })
  return changed ? next : (items as AttentionItem[])
}

export function trimSnippet(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const collapsed = value
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gmu, '')
    .replace(/[`*_>#|]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  if (collapsed.length === 0) return undefined
  return collapsed.slice(0, maxChars)
}
