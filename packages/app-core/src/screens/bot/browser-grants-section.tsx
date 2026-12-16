import { useEffect, useMemo, useState } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'
import { ThemedTextInput } from '../../ui/themed-text-input'
import { ChevronRight, Trash2 } from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import { text, type BotEntry, type BotObject } from '../../services/bot-catalog'
import { Button } from '../../ui/components'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { BotAvatar } from './avatar'
import { createSharedPanelStyles, type SharedPanelStyles } from './panel-styles'
import {
  buildUpdatedBrowserGrants,
  computeGrantUntil,
  extractGrantActions,
  formatGrantUntilLabel,
  normalizeGrantSite,
  type BotPerformFn,
  type BrowserGrantDuration,
} from './panel-utils'

interface GrantRowItem {
  key: string
  bot: BotEntry
  grant: BotObject
}

const GRANT_ACTION_KEYS = ['post', 'upload', 'download', 'delete'] as const

function getActionLabels(): Record<string, string> {
  return {
    post: s.bots.browserActPost,
    upload: s.bots.browserActUpload,
    download: s.bots.browserActDownload,
    delete: s.bots.browserActDelete,
  }
}

function BrowserGrantRow({
  row,
  showDivider,
  fixedBot,
  actionLabels,
  colors,
  styles,
  onRemove,
}: {
  row: GrantRowItem
  showDivider: boolean
  fixedBot?: BotEntry
  actionLabels: Record<string, string>
  colors: ThemeColors
  styles: SharedPanelStyles
  onRemove: (bot: BotEntry, grantSite: string) => void
}) {
  const siteText = text(row.grant.site)
  const acts = extractGrantActions(row.grant).map(a => actionLabels[a] ?? a)
  const untilText = formatGrantUntilLabel(row.grant.until)
  const siteLabel = siteText === '*' || !siteText ? s.bots.browserAllSites : siteText

  return (
    <View>
      {showDivider && <View style={styles.divider} />}
      <View style={styles.listRow}>
        {!fixedBot && <BotAvatar bot={row.bot} size={28} />}
        <View style={{ flex: 1 }}>
          <Text style={styles.rowTitle}>
            {!fixedBot ? `${row.bot.name} · ` : ''}
            {siteLabel}
          </Text>
          <Text style={styles.rowSub}>
            {[acts.join('、'), untilText].filter(Boolean).join(' · ')}
          </Text>
        </View>
        <Pressable onPress={() => onRemove(row.bot, siteText)} hitSlop={8} style={styles.iconHit}>
          <Trash2 size={16} color={colors.danger} />
        </Pressable>
      </View>
    </View>
  )
}

function BrowserGrantBotPicker({
  bots,
  targetBot,
  open,
  colors,
  styles,
  onToggleOpen,
  onSelectBot,
}: {
  bots: BotEntry[]
  targetBot: BotEntry
  open: boolean
  colors: ThemeColors
  styles: SharedPanelStyles
  onToggleOpen: () => void
  onSelectBot: (botId: string) => void
}) {
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <Text style={[styles.rowSub, { width: 44, marginTop: 0 }]}>Bot</Text>
        <Pressable
          accessibilityRole="button"
          onPress={onToggleOpen}
          style={[
            styles.input,
            {
              flex: 1,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingVertical: 8,
            },
          ]}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
            <BotAvatar bot={targetBot} size={22} />
            <Text style={styles.rowTitle} numberOfLines={1}>{targetBot.name}</Text>
          </View>
          <ChevronRight
            size={16}
            color={colors.muted}
            style={{ transform: [{ rotate: open ? '90deg' : '0deg' }] }}
          />
        </Pressable>
      </View>
      {open && bots.length > 1 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingLeft: 56 }}>
          {bots.map(b => {
            const on = b.id === targetBot.id
            return (
              <Pressable
                key={b.id}
                onPress={() => onSelectBot(b.id)}
                style={[styles.choicePill, on && styles.choicePillActive]}
              >
                <Text style={[styles.choicePillText, on && styles.choicePillTextActive]}>{b.name}</Text>
              </Pressable>
            )
          })}
        </ScrollView>
      )}
    </View>
  )
}

function BrowserGrantAddForm({
  bots,
  fixedBot,
  targetBot,
  botPickerOpen,
  site,
  actions,
  duration,
  actionLabels,
  colors,
  styles,
  onToggleBotPicker,
  onSelectBot,
  onChangeSite,
  onToggleAction,
  onChangeDuration,
  onSave,
}: {
  bots: BotEntry[]
  fixedBot?: BotEntry
  targetBot?: BotEntry
  botPickerOpen: boolean
  site: string
  actions: string[]
  duration: BrowserGrantDuration
  actionLabels: Record<string, string>
  colors: ThemeColors
  styles: SharedPanelStyles
  onToggleBotPicker: () => void
  onSelectBot: (botId: string) => void
  onChangeSite: (value: string) => void
  onToggleAction: (act: string) => void
  onChangeDuration: (value: BrowserGrantDuration) => void
  onSave: () => void
}) {
  const durationOptions: ReadonlyArray<readonly [BrowserGrantDuration, string]> = [
    ['hour', s.bots.browserDurHour],
    ['today', s.bots.browserDurToday],
    ['week', s.bots.browserDurWeek],
    ['always', s.bots.browserDurAlways],
  ]

  return (
    <View style={[styles.groupCard, { padding: 16, gap: 14 }]}>
      <Text style={styles.sectionSubHeader}>{s.dsBotSettings.allowActions}</Text>

      {!fixedBot && targetBot && (
        <BrowserGrantBotPicker
          bots={bots}
          targetBot={targetBot}
          open={botPickerOpen}
          colors={colors}
          styles={styles}
          onToggleOpen={onToggleBotPicker}
          onSelectBot={onSelectBot}
        />
      )}

      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <Text style={[styles.rowSub, { minWidth: 44, marginTop: 0 }]}>{s.dsBotSettings.site}</Text>
        <ThemedTextInput
          value={site}
          onChangeText={onChangeSite}
          placeholder={s.dsBotSettings.sitePlaceholder}
          placeholderTextColor={colors.muted}
          autoCapitalize="none"
          autoCorrect={false}
          style={[styles.input, { flex: 1 }]}
        />
      </View>

      <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
        <Text style={[styles.rowSub, { minWidth: 44, marginTop: 6 }]}>{s.dsBotSettings.actions}</Text>
        <View style={{ flex: 1, flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {GRANT_ACTION_KEYS.map(act => {
            const on = actions.includes(act)
            return (
              <Pressable
                key={act}
                onPress={() => onToggleAction(act)}
                style={[styles.choicePill, on && styles.choicePillActive]}
              >
                <Text style={[styles.choicePillText, on && styles.choicePillTextActive]}>{actionLabels[act]}</Text>
              </Pressable>
            )
          })}
        </View>
      </View>

      <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
        <Text style={[styles.rowSub, { minWidth: 44, marginTop: 6 }]}>{s.dsBotSettings.duration}</Text>
        <View style={{ flex: 1, flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {durationOptions.map(([id, label]) => {
            const on = duration === id
            return (
              <Pressable
                key={id}
                onPress={() => onChangeDuration(id)}
                style={[styles.choicePill, on && styles.choicePillActive]}
              >
                <Text style={[styles.choicePillText, on && styles.choicePillTextActive]}>{label}</Text>
              </Pressable>
            )
          })}
        </View>
      </View>

      <View style={{ flexDirection: 'row', justifyContent: 'flex-end' }}>
        <Button
          label={s.dsBotSettings.add}
          disabled={!site.trim() || actions.length === 0}
          onPress={onSave}
        />
      </View>
    </View>
  )
}

/**
 * Browser site permissions editor modeled on `browser-settings.js`.
 */
export function BotBrowserGrantsSection({
  bots,
  fixedBot,
  perform,
}: {
  bots: BotEntry[]
  fixedBot?: BotEntry
  perform: BotPerformFn
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createSharedPanelStyles)
  const [pickedBotId, setPickedBotId] = useState(fixedBot?.id ?? bots[0]?.id ?? '')
  const [botPickerOpen, setBotPickerOpen] = useState(false)
  const [site, setSite] = useState('')
  const [actions, setActions] = useState<string[]>(['post'])
  const [duration, setDuration] = useState<BrowserGrantDuration>('hour')

  useEffect(() => {
    if (fixedBot) {
      setPickedBotId(fixedBot.id)
      return
    }
    if (!bots.some(b => b.id === pickedBotId) && bots[0]) {
      setPickedBotId(bots[0].id)
    }
  }, [bots, fixedBot, pickedBotId])

  const rows = useMemo<GrantRowItem[]>(
    () =>
      bots.flatMap(bot =>
        (bot.browserGrants ?? []).map((grant, idx) => ({
          key: `${bot.id}-${idx}-${text(grant.site)}`,
          bot,
          grant,
        })),
      ),
    [bots],
  )

  const toggleAction = (act: string) => {
    setActions(prev => (prev.includes(act) ? prev.filter(x => x !== act) : [...prev, act]))
  }

  const targetBot = fixedBot ?? bots.find(b => b.id === pickedBotId) ?? bots[0]

  const saveGrant = async () => {
    if (!targetBot || !site.trim() || actions.length === 0) return
    const normalizedSite = normalizeGrantSite(site)
    if (!normalizedSite) return
    const until = computeGrantUntil(duration)
    const nextGrants = buildUpdatedBrowserGrants(targetBot.browserGrants, normalizedSite, actions, until)
    const res = await perform('update-bot', { id: targetBot.id, browserGrants: nextGrants })
    if (res.ok) {
      setSite('')
    }
  }

  const removeGrant = async (bot: BotEntry, grantSite: string) => {
    const nextGrants = (bot.browserGrants ?? []).filter(g => text(g.site) !== grantSite)
    await perform('update-bot', { id: bot.id, browserGrants: nextGrants })
  }

  const actionLabels = getActionLabels()

  return (
    <View style={{ gap: 14 }}>
      <Text style={styles.helperNote}>
        {s.dsBotSettings.browserNote}
      </Text>

      <View style={styles.groupCard}>
        {rows.length === 0 ? (
          <View style={styles.emptyCardRow}>
            <Text style={styles.mutedText}>{s.dsBotSettings.noBrowserGrantsYet}</Text>
          </View>
        ) : (
          rows.map((row, idx) => (
            <BrowserGrantRow
              key={row.key}
              row={row}
              showDivider={idx > 0}
              fixedBot={fixedBot}
              actionLabels={actionLabels}
              colors={colors}
              styles={styles}
              onRemove={(bot, grantSite) => void removeGrant(bot, grantSite)}
            />
          ))
        )}
      </View>

      <BrowserGrantAddForm
        bots={bots}
        fixedBot={fixedBot}
        targetBot={targetBot}
        botPickerOpen={botPickerOpen}
        site={site}
        actions={actions}
        duration={duration}
        actionLabels={actionLabels}
        colors={colors}
        styles={styles}
        onToggleBotPicker={() => setBotPickerOpen((v: boolean) => !v)}
        onSelectBot={botId => {
          setPickedBotId(botId)
          setBotPickerOpen(false)
        }}
        onChangeSite={setSite}
        onToggleAction={toggleAction}
        onChangeDuration={setDuration}
        onSave={() => void saveGrant()}
      />
    </View>
  )
}
