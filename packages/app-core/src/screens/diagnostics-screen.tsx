import { useEffect, useRef, useState } from 'react'
import * as Application from 'expo-application'
import * as Clipboard from 'expo-clipboard'
import { ActivityIndicator, Platform, ScrollView, StyleSheet, Text, View } from 'react-native'
import { AlertTriangle, Check, Copy, Download, Globe, Laptop, Route, UserRound } from 'lucide-react-native'
import appPackage from '../../package.json'
import { connectionLogEntries, connectionLogText, subscribeConnectionLog } from '../services/connection-log'
import { exportConnectionLog } from '../services/export-connection-log'
import { useAppStore } from '../state/store'
import { Alert } from '../ui/alert'
import { BlurHeaderFrame, GroupCard, GroupRow, Screen, SectionTitle, TopBar } from '../ui/components'
import { monoFontFamily, tabularNumsStyle } from '../ui/platform-style'
import { SETTINGS_DETAIL_MAX_WIDTH, useResponsiveLayout } from '../ui/responsive'
import { buildThemeFromPalette, radius, spacing, type } from '../ui/theme'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'
import { strings as zhCN } from '../locales/i18n'

function classifyLogLineColor(line: string, palette: ThemeColors): string {
  if (/ (disconnect|fallback|stream-failed|health-failed|secure-send-failed|secure-receive-failed) /.test(line)
    || /"keyMismatch":[1-9]|"lookupFailed":[1-9]|"status":[45]\d\d/.test(line)) {
    return palette.danger
  }
  if (/ selected-path |"(?:phase|connectionState)":"(?:ready|secure|connected)"/.test(line)) {
    return palette.success
  }
  return palette.ink
}

export function DiagnosticsScreen({ onBack, embedded = false }: { onBack: () => void; embedded?: boolean }) {
  useAppStore(state => state.language)
  const config = useAppStore(state => state.config)
  const account = useAppStore(state => state.account)
  const devices = useAppStore(state => state.devices)
  const selectedDevice = useAppStore(state => state.selectedDevice)
  const connection = useAppStore(state => state.connection)
  const error = useAppStore(state => state.error)
  const { colors, paletteId, highContrast } = useTheme()
  const terminalPalette = buildThemeFromPalette(paletteId, 'dark', highContrast)
  const styles = useThemedStyles(createStyles)
  const { contentMaxWidth, landscape } = useResponsiveLayout()
  const appVersion = Application.nativeApplicationVersion ?? appPackage.version

  const [lines, setLines] = useState<readonly string[]>(() => connectionLogEntries())
  const [exportingLog, setExportingLog] = useState(false)
  const [copied, setCopied] = useState(false)
  const logScrollRef = useRef<ScrollView>(null)
  const stickToEndRef = useRef(true)

  useEffect(() => {
    setLines(connectionLogEntries())
    return subscribeConnectionLog(() => setLines(connectionLogEntries()))
  }, [])

  const copyLog = async () => {
    try {
      await Clipboard.setStringAsync(connectionLogText(appVersion))
      setCopied(true)
      Alert.alert(zhCN.settings.logCopied)
    } catch {
      Alert.alert(zhCN.settings.identityCopyFailed)
    }
  }

  const exportLog = async () => {
    if (exportingLog) return
    setExportingLog(true)
    try {
      if (await exportConnectionLog()) Alert.alert(zhCN.settings.logExported)
    } catch {
      Alert.alert(zhCN.settings.logExportFailed, zhCN.settings.logExportRetry)
    } finally {
      setExportingLog(false)
    }
  }

  const onlineCount = devices.filter(item => item.online).length
  const deviceSummary = selectedDevice !== undefined
    ? `${selectedDevice.name} · ${connection.phase === 'connected' ? zhCN.status.online : connection.phase === 'connecting' || connection.phase === 'reconnecting' ? zhCN.status.waiting : zhCN.status.offline}`
    : zhCN.devices.summary(devices.length, onlineCount)

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame inset={embedded} header={<TopBar title={embedded ? zhCN.settings.connectionLog : zhCN.settings.diagnostics} onBack={embedded ? undefined : onBack} />}>
        <Screen>
          <View style={[styles.contentColumn, embedded ? styles.settingsDetailColumn : landscape && { maxWidth: contentMaxWidth }]}>
            <SectionTitle>{zhCN.devices.secureConnection}</SectionTitle>
            <GroupCard>
              <GroupRow
                first
                icon={Globe}
                label={zhCN.settings.server}
                value={config?.baseUrl?.replace(/^https?:\/\//, '') ?? zhCN.settings.notConfigured}
              />
              <GroupRow
                icon={UserRound}
                label={zhCN.settings.account}
                value={account ?? zhCN.settings.notSignedIn}
              />
              <GroupRow
                icon={Laptop}
                label={zhCN.devices.title}
                value={deviceSummary}
              />
              <GroupRow
                icon={Route}
                label={zhCN.settings.transport}
                value={connection.stats.mode}
              />
              {error !== undefined && (
                <GroupRow
                  icon={AlertTriangle}
                  label={zhCN.devices.connectionInterrupted}
                  detail={error}
                  danger
                  chevron={false}
                />
              )}
            </GroupCard>

            <SectionTitle action={<Text style={styles.logCountMeta}>{zhCN.settings.logLineCount(lines.length)}</Text>}>
              {zhCN.settings.connectionLog}
            </SectionTitle>
            <View style={[styles.terminalCard, { backgroundColor: terminalPalette.codeSurface ?? terminalPalette.background, borderColor: terminalPalette.border }]}>
              {lines.length === 0 ? (
                <View style={styles.terminalEmpty}>
                  <Text style={[styles.terminalEmptyText, { color: terminalPalette.muted }]}>{zhCN.settings.logEmpty}</Text>
                </View>
              ) : (
                <ScrollView
                  ref={logScrollRef}
                  style={styles.terminalScroll}
                  contentContainerStyle={styles.terminalScrollContent}
                  nestedScrollEnabled
                  scrollEventThrottle={16}
                  onScroll={event => {
                    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent
                    stickToEndRef.current = contentSize.height - layoutMeasurement.height - contentOffset.y <= 32
                  }}
                  onContentSizeChange={() => {
                    if (stickToEndRef.current) logScrollRef.current?.scrollToEnd({ animated: false })
                  }}
                >
                  {lines.map((line, index) => (
                    <Text
                      key={`${index}-${line.slice(0, 24)}`}
                      selectable
                      selectionColor={highContrast ? colors.selectionBg : undefined}
                      style={[styles.terminalLine, { color: classifyLogLineColor(line, terminalPalette) }]}
                    >
                      {line}
                    </Text>
                  ))}
                </ScrollView>
              )}
            </View>

            <GroupCard style={styles.settingsGap}>
              <GroupRow
                first
                icon={copied ? Check : Copy}
                label={zhCN.settings.copyLog}
                detail={zhCN.settings.copyLogNote}
                chevron={!copied}
                accessory={copied ? <Check size={18} color={colors.success} strokeWidth={2.2} /> : undefined}
                onPress={() => void copyLog()}
              />
              {Platform.OS === 'android' && (
                <GroupRow
                  icon={Download}
                  label={exportingLog ? zhCN.settings.logExporting : zhCN.settings.exportLog}
                  detail={zhCN.settings.exportLogNote}
                  disabled={exportingLog}
                  accessory={exportingLog ? <ActivityIndicator size="small" color={colors.muted} /> : undefined}
                  chevron={!exportingLog}
                  onPress={() => void exportLog()}
                />
              )}
            </GroupCard>
          </View>
        </Screen>
      </BlurHeaderFrame>
    </View>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    flex: { flex: 1, backgroundColor: colors.background },
    contentColumn: { width: '100%', alignSelf: 'center' },
    settingsDetailColumn: { width: '100%', maxWidth: SETTINGS_DETAIL_MAX_WIDTH, alignSelf: 'center' },
    settingsGap: { marginTop: spacing.sm },
    logCountMeta: { ...type.caption, fontSize: 13, color: colors.muted, paddingRight: spacing.md, ...tabularNumsStyle },
    terminalCard: {
      borderRadius: radius.xl,
      backgroundColor: colors.codeSurface ?? colors.background,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      overflow: 'hidden',
    },
    terminalScroll: { maxHeight: 320 },
    terminalScrollContent: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm, gap: 4 },
    terminalLine: { fontFamily: monoFontFamily, fontSize: 12, lineHeight: 18 },
    terminalEmpty: { height: 160, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.lg },
    terminalEmptyText: { fontFamily: monoFontFamily, fontSize: 12, lineHeight: 18, color: colors.muted, textAlign: 'center' },
  })
}
