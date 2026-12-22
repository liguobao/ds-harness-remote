import { useCallback, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, Text, View } from 'react-native'
import { ThemedTextInput } from '../../ui/themed-text-input'
import { ArrowUp, FileText, Trash2 } from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import {
  object,
  objects,
  text,
  type BotObject,
  type BotRemoteClient,
} from '../../services/bot-catalog'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { createSharedPanelStyles, type SharedPanelStyles } from './panel-styles'
import { buildMemoryOwnerPayload } from './panel-utils'

function MemoryEntriesCard({
  entries,
  ownerName,
  colors,
  styles,
  onRemoveEntry,
}: {
  entries: BotObject[]
  ownerName: string
  colors: ThemeColors
  styles: SharedPanelStyles
  onRemoveEntry: (entry: BotObject) => void
}) {
  return (
    <View style={styles.groupCard}>
      {entries.map((entry, idx) => (
        <View key={`${idx}-${text(entry.text).slice(0, 24)}`}>
          {idx > 0 && <View style={styles.divider} />}
          <View style={styles.listRow}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={styles.rowTitle}>{text(entry.text)}</Text>
              <Text style={styles.rowSub}>
                {[text(entry.scope) === 'team' ? s.bots.memoryTeam : ownerName, text(entry.topic), text(entry.added)]
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
            </View>
            <Pressable onPress={() => onRemoveEntry(entry)} hitSlop={8} style={styles.iconHit}>
              <Trash2 size={16} color={colors.danger} />
            </Pressable>
          </View>
        </View>
      ))}
    </View>
  )
}

function MemoryAskBar({
  askDraft,
  asking,
  colors,
  styles,
  onChangeDraft,
  onSubmit,
}: {
  askDraft: string
  asking: boolean
  colors: ThemeColors
  styles: SharedPanelStyles
  onChangeDraft: (value: string) => void
  onSubmit: () => void
}) {
  const disabled = !askDraft.trim() || asking

  return (
    <View style={styles.memoryAskBar}>
      <ThemedTextInput
        value={askDraft}
        onChangeText={onChangeDraft}
        placeholder={s.bots.memoryAskPlaceholder}
        placeholderTextColor={colors.muted}
        onSubmitEditing={onSubmit}
        style={[styles.input, { flex: 1, borderRadius: 999 }]}
      />
      <Pressable
        accessibilityRole="button"
        disabled={disabled}
        onPress={onSubmit}
        style={({ pressed }) => [
          styles.sendCircleBtn,
          pressed && !disabled && styles.sendCircleBtnPressed,
          !asking && disabled && styles.sendCircleBtnDisabled,
        ]}
      >
        {asking
          ? <ActivityIndicator size="small" color={colors.onPrimary ?? colors.white} />
          : <ArrowUp size={18} color={disabled ? colors.subtle : (colors.onPrimary ?? colors.white)} />}
      </Pressable>
    </View>
  )
}

export interface UseBotMemoryPanelOptions {
  ownerId: string
  isGroup?: boolean
  client?: BotRemoteClient
}

export function useBotMemoryPanel({
  ownerId,
  isGroup,
  client,
}: UseBotMemoryPanelOptions) {
  const [view, setView] = useState<BotObject | null>(null)
  const [loading, setLoading] = useState(true)
  const [tab, setTab] = useState<'summary' | 'entries'>('summary')
  const [askDraft, setAskDraft] = useState('')
  const [asking, setAsking] = useState(false)
  const [replyText, setReplyText] = useState<string | null>(null)

  const ownerPayload = useMemo(
    () => buildMemoryOwnerPayload(ownerId, isGroup),
    [ownerId, isGroup],
  )

  const loadMemory = useCallback(async () => {
    if (!client) {
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const res = await client.call('memory-view', ownerPayload)
      setView(object(res))
    } catch {
      setView({ entries: [], sizes: {}, limits: { main: 2200 } })
    } finally {
      setLoading(false)
    }
  }, [client, ownerPayload])

  useEffect(() => {
    void loadMemory()
  }, [loadMemory])

  const entries = objects(view?.entries)
  const summaryObj = object(view?.summary)
  const summaryText = text(summaryObj.text)

  const submitAsk = useCallback(async () => {
    if (!client || !askDraft.trim() || asking) return
    setAsking(true)
    setReplyText(null)
    try {
      const res = await client.call('memory-ask', { ...ownerPayload, text: askDraft.trim() })
      const out = object(res)
      setAskDraft('')
      const answerText = text(out.reply) || text(out.answer)
      if (answerText) setReplyText(answerText)
      if (out.view) setView(object(out.view))
      else await loadMemory()
    } catch (err) {
      setReplyText(err instanceof Error ? err.message : String(err))
    } finally {
      setAsking(false)
    }
  }, [askDraft, asking, client, loadMemory, ownerPayload])

  const removeEntry = useCallback(async (entry: BotObject) => {
    if (!client) return
    try {
      const res = await client.call('memory-forget', {
        ...ownerPayload,
        scope: text(entry.scope) || (isGroup ? 'group' : 'own'),
        topic: entry.topic ?? null,
        text: text(entry.text),
      })
      const out = object(res)
      if (out.view) setView(object(out.view))
      else if (Array.isArray(out.entries)) setView(out)
      else await loadMemory()
    } catch {
      // ignore
    }
  }, [client, isGroup, loadMemory, ownerPayload])

  return {
    view,
    entries,
    summaryText,
    loading,
    tab,
    setTab,
    askDraft,
    setAskDraft,
    asking,
    replyText,
    loadMemory,
    submitAsk,
    removeEntry,
  }
}

/**
 * Memory management view modeled on DS-Bot's `memory-panel.js`.
 */
export function BotMemoryPanel({
  ownerId,
  ownerName,
  isGroup,
  client,
}: {
  ownerId: string
  ownerName: string
  isGroup?: boolean
  client?: BotRemoteClient
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createSharedPanelStyles)
  const {
    entries,
    summaryText,
    loading,
    tab,
    setTab,
    askDraft,
    setAskDraft,
    asking,
    replyText,
    submitAsk,
    removeEntry,
  } = useBotMemoryPanel({ ownerId, isGroup, client })

  const tabOptions: ReadonlyArray<readonly ['summary' | 'entries', string]> = [
    ['summary', s.bots.memorySummary],
    ['entries', `${s.bots.memoryAllEntries} (${entries.length})`],
  ]

  return (
    <View style={{ flex: 1 }}>
      <ScrollView contentContainerStyle={{ padding: 16, gap: 14 }}>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          {tabOptions.map(([id, label]) => {
            const on = tab === id
            return (
              <Pressable key={id} onPress={() => setTab(id)} style={[styles.choicePill, on && styles.choicePillActive]}>
                <Text style={[styles.choicePillText, on && styles.choicePillTextActive]}>{label}</Text>
              </Pressable>
            )
          })}
        </View>

        {replyText ? (
          <View style={[styles.groupCard, { padding: 14 }]}>
            <Text style={styles.rowTitle}>{replyText}</Text>
          </View>
        ) : null}

        {loading ? (
          <View style={[styles.groupCard, styles.emptyCardRow]}>
            <ActivityIndicator color={colors.muted} />
          </View>
        ) : entries.length === 0 ? (
          <View style={[styles.groupCard, { padding: 22, alignItems: 'center', gap: 8 }]}>
            <FileText size={26} color={colors.muted} />
            <Text style={styles.rowTitle}>{s.bots.memoryEmpty}</Text>
            <Text style={[styles.rowSub, { textAlign: 'center' }]}>{ownerName}</Text>
          </View>
        ) : tab === 'summary' ? (
          <View style={[styles.groupCard, { padding: 16 }]}>
            <Text style={[styles.rowTitle, { lineHeight: 22, fontWeight: '400' }]}>
              {summaryText || entries.map(e => `• ${text(e.text)}`).join('\n\n')}
            </Text>
          </View>
        ) : (
          <MemoryEntriesCard
            entries={entries}
            ownerName={ownerName}
            colors={colors}
            styles={styles}
            onRemoveEntry={entry => void removeEntry(entry)}
          />
        )}
      </ScrollView>

      <MemoryAskBar
        askDraft={askDraft}
        asking={asking}
        colors={colors}
        styles={styles}
        onChangeDraft={setAskDraft}
        onSubmit={() => void submitAsk()}
      />
    </View>
  )
}
