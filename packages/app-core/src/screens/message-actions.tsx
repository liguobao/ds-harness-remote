import { createContext, memo, useContext, useEffect, useRef, useState } from 'react'
import { AccessibilityInfo, Animated, Modal, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native'
import { SheetModal } from '../ui/sheet'
import { Copy, TextSelect, X } from 'lucide-react-native'
import { IconButton } from '../ui/components'
import { Alert } from '../ui/alert'
import * as Clipboard from 'expo-clipboard'
import type { ChatItemBase, ChatMessage, RemoteSession } from '../types'
import { useAppStore } from '../state/store'
import { strings } from '../locales/i18n'
import { useTheme } from '../ui/theme-context'
import { formatTokens } from '../ui/quote-helpers'
import { resolveUncachedInputTokens } from './chat-process'
import {
  IconBranchOutline,
  IconCheckOutline,
  IconCopyOutline,
  IconDatabaseOutline,
} from '../ui/dsh-icons'

export { formatTokens }

export function messageClock(time?: number): string {
  if (time === undefined || !Number.isFinite(time) || time <= 0) return strings.messageActions.timeUnavailable
  return new Date(time).toLocaleTimeString(strings.time.locale, { hour: '2-digit', minute: '2-digit', hour12: false })
}

/** History without an upstream timestamp must not inherit the time it was loaded. */
export function messageTime(item: ChatItemBase): number | undefined {
  if (item.nativeTime !== undefined && Number.isFinite(item.nativeTime) && item.nativeTime > 0) return item.nativeTime
  if (item.nativeSeq === undefined && Number.isFinite(item.createdAt) && item.createdAt > 0) return item.createdAt
  return undefined
}

/**
 * Official DeepSeek Harness TurnUsagePanel popover modal dialog.
 * 1:1 match with DeepSeek Harness desktop TurnUsagePanel.tsx.
 */
export function TurnUsageModal({
  visible,
  onClose,
  item,
  session,
}: {
  visible: boolean
  onClose: () => void
  item: ChatMessage
  session?: RemoteSession
}) {
  const { colors } = useTheme()
  const u = item.usage
  if (!visible || !u) return null

  const totalTokens = u.totalTokens
  const cacheReadTokens = u.cacheReadTokens ?? 0
  const cacheWriteTokens = u.cacheWriteTokens ?? 0
  const outputTokens = u.outputTokens ?? 0
  const reasoningTokens = u.reasoningTokens ?? 0
  const uncachedInput = resolveUncachedInputTokens(u)
  const sessionModels = useAppStore.getState().sessionModels
  const currentModelStr = sessionModels?.current
    ? `${sessionModels.current.provider ? `${sessionModels.current.provider}/` : ''}${sessionModels.current.model}`
    : undefined
  const modelName = (item as unknown as { model?: string }).model
    ?? (u as unknown as { model?: string }).model
    ?? (session as unknown as { model?: string })?.model
    ?? (session?.backend ? `dsh/${session.backend}` : undefined)
    ?? currentModelStr
    ?? 'deepseek-v4.1-flash'

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
      statusBarTranslucent
    >
      <Pressable style={[styles.modalOverlay, { backgroundColor: colors.scrim }]} onPress={onClose}>
        <View style={[styles.usageCard, { backgroundColor: colors.surface, borderColor: colors.border, shadowColor: colors.shadow }]} onStartShouldSetResponder={() => true}>
          {/* Header row */}
          <View style={styles.usageTitleRow}>
            <View style={styles.usageTitleLeft}>
              <IconDatabaseOutline size={15} color={colors.ink} />
              <Text style={[styles.usageTitleText, { color: colors.ink }]}>{strings.messageActions.turnUsageTitle ?? '本轮用量'}</Text>
            </View>
            {totalTokens !== undefined && (
              <Text style={[styles.usageTotalText, { color: colors.ink }]}>
                {totalTokens.toLocaleString()} tok
              </Text>
            )}
          </View>

          {/* Divider */}
          <View style={[styles.usageDivider, { backgroundColor: colors.separator }]} />

          {/* Details */}
          <View style={styles.usageGrid}>
            {modelName !== undefined && (
              <View style={styles.usageRow}>
                <Text style={[styles.usageLabel, { color: colors.muted }]}>{strings.messageActions.providerModel ?? '提供方 / 模型'}</Text>
                <Text style={[styles.usageValue, { color: colors.ink }]} numberOfLines={1}>
                  {modelName}
                </Text>
              </View>
            )}
            <View style={styles.usageRow}>
              <Text style={[styles.usageLabel, { color: colors.muted }]}>{strings.messageActions.uncachedInput ?? '未缓存输入'}</Text>
              <Text style={[styles.usageValue, { color: colors.ink }]}>
                {uncachedInput.toLocaleString()} tok
              </Text>
            </View>
            {cacheReadTokens > 0 && (
              <View style={styles.usageRow}>
                <Text style={[styles.usageLabel, { color: colors.muted }]}>{strings.messageActions.cacheRead ?? '缓存读取'}</Text>
                <Text style={[styles.usageValue, { color: colors.ink }]}>
                  {cacheReadTokens.toLocaleString()} tok
                </Text>
              </View>
            )}
            {cacheWriteTokens > 0 && (
              <View style={styles.usageRow}>
                <Text style={[styles.usageLabel, { color: colors.muted }]}>{strings.messageActions.cacheWrite ?? '缓存写入'}</Text>
                <Text style={[styles.usageValue, { color: colors.ink }]}>
                  {cacheWriteTokens.toLocaleString()} tok
                </Text>
              </View>
            )}
            <View style={styles.usageRow}>
              <Text style={[styles.usageLabel, { color: colors.muted }]}>{strings.messageActions.output ?? '输出'}</Text>
              <Text style={[styles.usageValue, { color: colors.ink }]}>
                {outputTokens.toLocaleString()} tok
              </Text>
            </View>
            {reasoningTokens > 0 && (
              <View style={styles.usageRow}>
                <Text style={[styles.usageLabel, { color: colors.muted }]}>{strings.messageActions.reasoning ?? '推理'}</Text>
                <Text style={[styles.usageValue, { color: colors.ink }]}>
                  {reasoningTokens.toLocaleString()} tok
                </Text>
              </View>
            )}
          </View>
        </View>
      </Pressable>
    </Modal>
  )
}

/** Mutating icons only change after the official Host write has been read back. */
export const BotMessageActionsContext = createContext(false)

export const MessageActions = memo(function MessageActions({ item, hideTime }: { item: ChatMessage; hideTime?: boolean }) {
  const { colors } = useTheme()
  const { height: windowHeight } = useWindowDimensions()
  const user = item.role === 'user'
  const botConversation = useContext(BotMessageActionsContext)
  const pending = item.sendState !== undefined
  const supportsBranch = useAppStore(state => {
    if (user || botConversation || pending) return false
    const row = state.selectedSession?.sessionId === item.sessionId
      ? state.selectedSession
      : state.sessions.find(candidate => candidate.sessionId === item.sessionId)
    if (row?.backend === 'codex') return typeof item.turn === 'string' && item.turn.length > 0
    return row !== undefined && (row.backend === undefined || row.backend === 'harness')
      && item.nativeSeq !== undefined && Number.isSafeInteger(item.nativeSeq) && item.nativeSeq >= 0
  })
  const branchDisabled = useAppStore(state => (
    !supportsBranch ? false : (state.connection.phase !== 'connected' || state.busyAction !== undefined)
  ))
  const time = messageTime(item)
  const [copied, setCopied] = useState(false)
  const [selection, setSelection] = useState<'open' | 'closing'>()
  const [usageOpen, setUsageOpen] = useState(false)
  const copyOpacity = useRef(new Animated.Value(1)).current
  const copyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current)
    }
  }, [])

  const disabled = branchDisabled || item.streaming === true
  const report = () => Alert.alert(strings.messageActions.failed, useAppStore.getState().error ?? strings.messageActions.unavailable)

  const handleCopy = () => {
    if (item.text.length === 0) return
    if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current)
    Clipboard.setStringAsync(item.text)
      .then(() => {
        Animated.sequence([
          Animated.timing(copyOpacity, { toValue: 0.3, duration: 80, useNativeDriver: true }),
          Animated.timing(copyOpacity, { toValue: 1, duration: 150, useNativeDriver: true }),
        ]).start()
        setCopied(true)
        AccessibilityInfo.announceForAccessibility(strings.messageActions.copied)
        copyTimeoutRef.current = setTimeout(() => {
          Animated.sequence([
            Animated.timing(copyOpacity, { toValue: 0.3, duration: 80, useNativeDriver: true }),
            Animated.timing(copyOpacity, { toValue: 1, duration: 150, useNativeDriver: true }),
          ]).start()
          setCopied(false)
          copyTimeoutRef.current = null
        }, 1800)
      })
      .catch(report)
  }

  const branch = async () => {
    if (!supportsBranch) return
    Alert.alert(strings.messageActions.branch, undefined, [
      { text: strings.common.cancel, style: 'cancel' },
      { text: strings.messageActions.branch, onPress: () => { void useAppStore.getState().forkChatMessage(item).then(ok => { if (!ok) report() }) } },
    ])
  }

  const selectionButton = item.text.length > 0 && (
    <Pressable accessibilityRole="button" accessibilityLabel={strings.messageActions.selectText}
      hitSlop={8} style={styles.selectionButton} onPress={() => setSelection('open')}>
      <TextSelect size={14} color={colors.muted} />
      <Text style={[styles.timeText, { color: colors.muted, marginLeft: 0 }]}>{strings.messageActions.selectText}</Text>
    </Pressable>
  )
  const selectionSheet = selection && (
    <SheetModal visible={selection === 'open'} onClose={() => setSelection('closing')} onClosed={() => setSelection(undefined)}>
      <View style={{ height: Math.min(540, windowHeight * 0.6), flexShrink: 1 }}>
        <View style={styles.selectionHeader}>
          <Text style={{ color: colors.ink, fontSize: 17, fontWeight: '600', flex: 1 }}>{strings.messageActions.selectText}</Text>
          <Pressable accessibilityRole="button" onPress={handleCopy} style={styles.selectionButton}>
            <Copy size={16} color={colors.ink} />
            <Text style={{ color: colors.ink }}>{copied ? strings.messageActions.copied : strings.tools.copyContent}</Text>
          </Pressable>
          <IconButton label={strings.common.close} icon={X} onPress={() => setSelection('closing')} />
        </View>
        <TextInput
          accessibilityLabel={strings.messageActions.selectText}
          value={item.text}
          multiline
          editable={false}
          showSoftInputOnFocus={false}
          contextMenuHidden={false}
          scrollEnabled
          textAlignVertical="top"
          style={{ flex: 1, color: colors.ink, fontSize: 16, lineHeight: 24, paddingVertical: 12 }}
        />
      </View>
    </SheetModal>
  )

  if (user) {
    return (
      <>
      <View style={[styles.row, styles.userRow]}>
        {time !== undefined && !hideTime && <Text style={[styles.userTimeText, { color: colors.subtle }]}>{messageClock(time)}</Text>}
        <Animated.View style={{ opacity: copyOpacity }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={copied ? strings.messageActions.copied : strings.messageActions.copy}
            disabled={item.text.length === 0}
            hitSlop={8}
            style={styles.actionBtn}
            onPress={handleCopy}
          >
            {copied ? (
              <IconCheckOutline size={13} color={colors.muted} />
            ) : (
              <IconCopyOutline size={13} color={colors.subtle} />
            )}
          </Pressable>
        </Animated.View>
        {selectionButton}
      </View>
      {selectionSheet}
      </>
    )
  }

  const totalTokens = item.usage?.totalTokens
  const usageLabel = totalTokens !== undefined ? `${strings.messageActions.usage} ${formatTokens(totalTokens)} tok` : strings.messageActions.usage
  const usageSession = usageOpen
    ? (useAppStore.getState().sessions.find(row => row.sessionId === item.sessionId)
      ?? (useAppStore.getState().selectedSession?.sessionId === item.sessionId ? useAppStore.getState().selectedSession : undefined))
    : undefined

  return (
    <>
      <View style={[styles.assistantRow, botConversation && { justifyContent: 'flex-end' }]}>
        <Animated.View style={{ opacity: copyOpacity }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={copied ? strings.messageActions.copied : strings.messageActions.copy}
            disabled={item.text.length === 0}
            hitSlop={8}
            style={styles.actionBtn}
            onPress={handleCopy}
          >
            {copied ? (
              <IconCheckOutline size={14} color={colors.muted} />
            ) : (
              <IconCopyOutline size={14} color={colors.muted} />
            )}
          </Pressable>
        </Animated.View>
        {selectionButton}
        {supportsBranch && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.messageActions.branch}
            accessibilityState={{ disabled }}
            disabled={disabled}
            hitSlop={8}
            style={styles.actionBtn}
            onPress={() => void branch()}
          >
            <IconBranchOutline size={14} color={colors.muted} />
          </Pressable>
        )}
        {!botConversation && !pending && item.usage !== undefined && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.messageActions.usage}
            hitSlop={8}
            style={styles.usageBtn}
            onPress={() => setUsageOpen(true)}
          >
            <IconDatabaseOutline size={14} color={colors.muted} />
            <Text numberOfLines={1} style={[styles.usageText, { color: colors.muted }]}>
              {usageLabel}
            </Text>
          </Pressable>
        )}
        {time !== undefined && (
          <Text style={[styles.timeText, { color: colors.subtle }]}>
            {messageClock(time)}
          </Text>
        )}
      </View>

      {selectionSheet}
      {usageOpen && item.usage !== undefined && (
        <TurnUsageModal
          visible={usageOpen}
          onClose={() => setUsageOpen(false)}
          item={item}
          session={usageSession}
        />
      )}
    </>
  )
})

const styles = StyleSheet.create({
  selectionButton: { flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 32 },
  selectionHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', minHeight: 24 },
  userRow: { justifyContent: 'flex-end', gap: 6, paddingTop: 3, paddingRight: 2 },
  userTimeText: { fontSize: 11, fontVariant: ['tabular-nums'] },
  assistantRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 10,
    minHeight: 28,
    paddingTop: 6,
    paddingBottom: 2,
  },
  timeText: {
    fontSize: 11,
    fontVariant: ['tabular-nums'],
    marginLeft: -2,
  },
  actionBtn: {
    width: 26,
    height: 26,
    alignItems: 'center',
    justifyContent: 'center',
  },
  usageBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    height: 26,
    paddingHorizontal: 2,
  },
  usageText: {
    fontSize: 11.5,
    fontWeight: '400',
  },
  modalOverlay: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  usageCard: {
    width: '100%',
    maxWidth: 340,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.12,
    shadowRadius: 16,
    elevation: 8,
  },
  usageTitleRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  usageTitleLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  usageTitleText: {
    fontSize: 13,
    fontWeight: '600',
  },
  usageTotalText: {
    fontSize: 13,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  usageDivider: {
    height: StyleSheet.hairlineWidth,
    marginBottom: 10,
  },
  usageGrid: {
    gap: 8,
  },
  usageRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 12,
  },
  usageLabel: {
    fontSize: 12,
  },
  usageValue: {
    fontSize: 12,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
    textAlign: 'right',
    flexShrink: 1,
  },
})
