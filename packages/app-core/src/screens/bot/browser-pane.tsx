import { useEffect, useState } from 'react'
import { ActivityIndicator, Image, Modal, Pressable, ScrollView, Text, View } from 'react-native'
import { Download, Globe, Lock, RotateCw, Shield, X } from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import {
  object,
  text,
  type BotEntry,
  type BotObject,
  type BotRemoteClient,
} from '../../services/bot-catalog'
import { Button } from '../../ui/components'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { ModalSurface } from '../chat/modal'
import { BotBrowserGrantsSection } from './browser-grants-section'
import { createSharedPanelStyles, type SharedPanelStyles } from './panel-styles'
import type { BotPerformFn } from './panel-utils'

interface BrowserFrameSnapshot {
  mime: string
  data: string
  url: string
  title: string
}

function BrowserControlBanner({
  userHeld,
  callId,
  holdNote,
  styles,
  onGiveBack,
  onTakeover,
  onStop,
}: {
  userHeld: boolean
  callId: string
  holdNote: string
  styles: SharedPanelStyles
  onGiveBack: (outcome?: 'done' | 'skip') => void
  onTakeover: () => void
  onStop: () => void
}) {
  const { colors } = useTheme()
  const title = userHeld
    ? s.bots.browserUserControls
    : callId
      ? s.bots.browserHandoffTitle
      : s.bots.browserBotControls

  return (
    <View style={[styles.browserBanner, (userHeld || Boolean(callId)) && styles.browserBannerHeld]}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.browserBannerText} numberOfLines={1}>{title}</Text>
        {Boolean(holdNote) && (
          <Text style={styles.rowSub} numberOfLines={2}>{holdNote}</Text>
        )}
      </View>
      <View style={styles.browserBannerActions}>
        {callId ? (
          <>
            <Pressable
              accessibilityRole="button"
              onPress={() => onGiveBack('done')}
              style={({ pressed }) => [styles.browserBannerBtn, pressed && { opacity: colors.outlineWidth > 0 ? 0.92 : 0.75 }]}
            >
              <Text style={styles.browserBannerBtnText}>{s.bots.browserDone}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => onGiveBack('skip')}
              style={({ pressed }) => [styles.browserBannerBtn, pressed && { opacity: colors.outlineWidth > 0 ? 0.92 : 0.75 }]}
            >
              <Text style={styles.browserBannerBtnText}>{s.bots.browserSkip}</Text>
            </Pressable>
          </>
        ) : userHeld ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onGiveBack()}
            style={({ pressed }) => [styles.browserBannerBtn, pressed && { opacity: colors.outlineWidth > 0 ? 0.92 : 0.75 }]}
          >
            <Text style={styles.browserBannerBtnText}>{s.bots.browserGiveBack}</Text>
          </Pressable>
        ) : null}
        {!userHeld && (
          <Pressable
            accessibilityRole="button"
            onPress={onTakeover}
            style={({ pressed }) => [styles.browserBannerBtn, pressed && { opacity: colors.outlineWidth > 0 ? 0.92 : 0.75 }]}
          >
            <Text style={styles.browserBannerBtnText}>{s.bots.browserTakeover}</Text>
          </Pressable>
        )}
        <Pressable
          accessibilityRole="button"
          onPress={onStop}
          style={({ pressed }) => [styles.browserBannerBtn, pressed && { opacity: colors.outlineWidth > 0 ? 0.92 : 0.75 }]}
        >
          <Text style={styles.browserBannerBtnText}>{s.bots.stop}</Text>
        </Pressable>
      </View>
    </View>
  )
}

function BrowserAddressBar({
  frame,
  refreshing,
  colors,
  styles,
  onRefresh,
  onOpenGrants,
}: {
  frame: BrowserFrameSnapshot | null
  refreshing: boolean
  colors: ThemeColors
  styles: SharedPanelStyles
  onRefresh: () => void
  onOpenGrants: () => void
}) {
  const isSecure = /^https:/i.test(frame?.url ?? '')

  return (
    <View style={styles.browserNavRow}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={s.bots.refresh}
        onPress={onRefresh}
        style={styles.browserNavIconBtn}
      >
        {refreshing ? <ActivityIndicator size="small" color={colors.muted} /> : <RotateCw size={15} color={colors.ink} />}
      </Pressable>

      <View style={styles.browserAddressBox}>
        {isSecure ? <Lock size={13} color={colors.muted} /> : <Globe size={14} color={colors.muted} />}
        <Text style={[styles.browserAddressInput, { paddingVertical: 8 }]} numberOfLines={1}>
          {frame?.url || frame?.title || 'about:blank'}
        </Text>
      </View>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={s.bots.browserGrants}
        onPress={onOpenGrants}
        style={styles.browserNavIconBtn}
      >
        <Download size={16} color={colors.ink} />
      </Pressable>
    </View>
  )
}

function BrowserViewport({
  frame,
  frameError,
  colors,
  styles,
  onRefresh,
}: {
  frame: BrowserFrameSnapshot | null
  frameError: string | null
  colors: ThemeColors
  styles: SharedPanelStyles
  onRefresh: () => void
}) {
  return (
    <View style={styles.browserViewport}>
      {frame ? (
        <Image
          source={{ uri: `data:${frame.mime};base64,${frame.data}` }}
          style={{ flex: 1, width: '100%', height: '100%' }}
          resizeMode="contain"
        />
      ) : (
        <View style={[styles.browserBlankCanvas, { alignItems: 'center', justifyContent: 'center', padding: 24, gap: 10 }]}>
          <Globe size={28} color={colors.muted} />
          <Text style={[styles.mutedText, { textAlign: 'center' }]}>
            {frameError || s.bots.browserNoOpenPage}
          </Text>
          <Button variant="secondary" label={s.bots.refresh} onPress={onRefresh} />
        </View>
      )}
    </View>
  )
}

function BrowserGrantsSheet({
  bot,
  perform,
  colors,
  styles,
  onClose,
}: {
  bot: BotEntry
  perform: BotPerformFn
  colors: ThemeColors
  styles: SharedPanelStyles
  onClose: () => void
}) {
  return (
    <Modal transparent animationType="fade" visible onRequestClose={onClose}>
      <ModalSurface onClose={onClose}>
        <View style={{ gap: 14, flexShrink: 1, minHeight: 0 }}>
          <View style={styles.sheetHeader}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Shield size={18} color={colors.muted} />
              <Text style={styles.sheetTitle}>{s.bots.browserGrants}</Text>
            </View>
            <Pressable onPress={onClose} hitSlop={8}>
              <X size={20} color={colors.muted} />
            </Pressable>
          </View>
          <ScrollView style={{ maxHeight: 460 }} showsVerticalScrollIndicator={false}>
            <BotBrowserGrantsSection bots={[bot]} fixedBot={bot} perform={perform} />
          </ScrollView>
        </View>
      </ModalSurface>
    </Modal>
  )
}

/**
 * Per-Bot live Host Browser mirror modeled on DS-Bot's `browser-pane.js`:
 * - Bot automation banner (`Bot controls` / `You control` · `Done` · `Skip` · `Take over` · `Give back` · `Stop`)
 * - Read-only URL/title bar + Refresh + Browser permissions button
 * - Live Host browser frame polling via `browser-frame`
 */
export function BotBrowserPane({
  bot,
  client,
  hold,
  perform,
}: {
  bot: BotEntry
  client?: BotRemoteClient
  hold?: BotObject | null
  perform: BotPerformFn
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createSharedPanelStyles)
  const [frame, setFrame] = useState<BrowserFrameSnapshot | null>(null)
  const [frameError, setFrameError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [grantsOpen, setGrantsOpen] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0)

  const holdObj = object(hold)
  const userHeld = text(holdObj.by) === 'user'
  const callId = text(holdObj.callId)
  const holdNote = text(holdObj.note) || text(holdObj.reason)

  useEffect(() => {
    if (!client) {
      setFrame(null)
      return
    }
    const control = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const res = object(await client.call('browser-frame', { botId: bot.id }, control.signal))
        if (control.signal.aborted) return
        const data = text(res.data)
        const mime = text(res.mime) || 'image/jpeg'
        if (data) {
          setFrame({
            mime,
            data,
            url: text(res.url),
            title: text(res.title),
          })
          setFrameError(null)
        } else {
          setFrame(null)
        }
      } catch (err) {
        if (control.signal.aborted) return
        setFrame(null)
        setFrameError(err instanceof Error ? err.message : s.bots.browserNoOpenPage)
      } finally {
        if (!control.signal.aborted) setRefreshing(false)
      }
      if (!control.signal.aborted) {
        timer = setTimeout(() => void poll(), 2_000)
      }
    }
    void poll()
    return () => {
      control.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [client, bot.id, refreshTick])

  const handleManualRefresh = () => {
    if (!client) return
    setRefreshing(true)
    setRefreshTick(t => t + 1)
  }

  const handleTakeover = async () => {
    await perform('browser-takeover', { botId: bot.id }).catch(() => undefined)
  }

  const handleGiveBack = async (outcome?: 'done' | 'skip') => {
    await perform('browser-give-back', {
      botId: bot.id,
      ...(outcome ? { outcome } : {}),
      ...(callId ? { callId } : {}),
    }).catch(() => undefined)
  }

  const handleStop = async () => {
    await perform('browser-stop', { botId: bot.id }).catch(() => undefined)
  }

  return (
    <View style={styles.browserContainer}>
      <BrowserControlBanner
        userHeld={userHeld}
        callId={callId}
        holdNote={holdNote}
        styles={styles}
        onGiveBack={outcome => void handleGiveBack(outcome)}
        onTakeover={() => void handleTakeover()}
        onStop={() => void handleStop()}
      />

      <BrowserAddressBar
        frame={frame}
        refreshing={refreshing}
        colors={colors}
        styles={styles}
        onRefresh={handleManualRefresh}
        onOpenGrants={() => setGrantsOpen(true)}
      />

      <BrowserViewport
        frame={frame}
        frameError={frameError}
        colors={colors}
        styles={styles}
        onRefresh={handleManualRefresh}
      />

      {grantsOpen && (
        <BrowserGrantsSheet
          bot={bot}
          perform={perform}
          colors={colors}
          styles={styles}
          onClose={() => setGrantsOpen(false)}
        />
      )}
    </View>
  )
}
