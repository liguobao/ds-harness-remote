import { useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import { Check, Copy, Download, RefreshCw } from 'lucide-react-native'
import { strings as s } from '../locales/i18n'
import { GroupCard, GroupRow } from '../ui/components'
import { copyText } from '../ui/copy-text'
import { radius, spacing, type } from '../ui/theme'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'

export function PluginInstallCard({ packageName, github, status, retryDetail, loading = false, onRetry }: {
  packageName: string
  github: string
  status: string
  retryDetail?: string
  loading?: boolean
  onRetry: () => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const rows = [
    { label: s.plugins.installDesktop, value: packageName },
    { label: s.plugins.installCli, value: `dsh plugin --profile web add -w ${packageName}` },
    { label: s.plugins.installGithub, value: github },
  ]
  return (
    <View style={styles.sectionBlock}>
      <GroupCard>
        <View style={styles.installCardBody}>
          <View style={styles.installHeaderRow}>
            <View style={styles.installIconBadge}>
              <Download size={18} color={colors.ink} />
            </View>
            <View style={styles.grow}>
              <Text style={styles.installTitle}>{s.plugins.installTitle}</Text>
              <Text style={styles.installStatusText}>{status}</Text>
            </View>
          </View>
          <Text style={styles.installDescription}>{s.plugins.installHint}</Text>
          <View style={styles.installCopyList}>
            {rows.map(row => (
              <InstallCopyRow key={row.value} label={row.label} value={row.value} />
            ))}
          </View>
        </View>
        <GroupRow
          icon={RefreshCw}
          label={s.plugins.retry}
          detail={retryDetail}
          onPress={onRetry}
          disabled={loading}
          accessory={loading ? <ActivityIndicator size="small" color={colors.muted} /> : undefined}
        />
      </GroupCard>
    </View>
  )
}

function InstallCopyRow({ label, value }: { label: string; value: string }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <View style={styles.installCopyRow}>
      <Text style={styles.installCopyLabel}>{label}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${s.plugins.copy}: ${value}`}
        onPress={() => {
          void copyText(value).then(() => setCopied(true)).catch(() => undefined)
        }}
        style={({ pressed }) => [styles.installCodeBox, pressed && styles.rowPressed]}
      >
        <Text style={styles.installCodeText} selectable selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined}>{value}</Text>
        <View style={styles.installCopyAction}>
          {copied ? <Check size={15} color={colors.success} /> : <Copy size={15} color={colors.muted} />}
          {!copied && <Text style={styles.installCopyActionText}>{s.plugins.copy}</Text>}
        </View>
      </Pressable>
    </View>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    sectionBlock: { gap: 4, marginTop: 4, paddingHorizontal: 6 },
    grow: { flex: 1, minWidth: 0 },
    rowPressed: { backgroundColor: colors.grouped },
    installCardBody: {
      paddingHorizontal: spacing.md,
      paddingTop: spacing.md,
      paddingBottom: spacing.md,
      gap: spacing.sm,
    },
    installHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    installIconBadge: {
      width: 36,
      height: 36,
      borderRadius: radius.lg,
      backgroundColor: colors.surfaceStrong,
      alignItems: 'center',
      justifyContent: 'center',
    },
    installTitle: {
      ...type.bodyStrong,
      fontSize: 15,
      color: colors.ink,
    },
    installStatusText: {
      ...type.caption,
      color: colors.muted,
      marginTop: 1,
    },
    installDescription: {
      ...type.small,
      fontSize: 13,
      lineHeight: 19,
      color: colors.muted,
    },
    installCopyList: {
      gap: spacing.xs,
      marginTop: 2,
    },
    installCopyRow: {
      gap: 4,
    },
    installCopyLabel: {
      ...type.caption,
      fontSize: 12,
      color: colors.muted,
    },
    installCodeBox: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
      paddingHorizontal: spacing.sm,
      paddingVertical: 8,
      borderRadius: radius.lg,
      backgroundColor: colors.surfaceStrong,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    installCodeText: {
      flex: 1,
      ...type.small,
      fontSize: 12.5,
      color: colors.ink,
    },
    installCopyAction: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      flexShrink: 0,
    },
    installCopyActionText: {
      ...type.caption,
      fontSize: 12,
      color: colors.ink,
      fontWeight: '600',
    },
  })
}
