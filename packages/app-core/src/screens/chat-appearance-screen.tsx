import { useEffect, useRef, useState, type ReactNode } from 'react'
import { BackHandler, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { Code2, Contrast, MessageSquare, Palette, PanelTop, RotateCcw, Type as TypeIcon } from 'lucide-react-native'
import Svg, { Polygon } from 'react-native-svg'
import { strings as zhCN } from '../locales/i18n'
import { useAppStore } from '../state/store'
import { Alert } from '../ui/alert'
import { BlurHeaderFrame, GroupCard, GroupRow, IconButton, TopBar } from '../ui/components'
import { NativeMarkdown } from '../ui/markdown'
import { continuousRadius } from '../ui/platform-style'
import { SETTINGS_DETAIL_MAX_WIDTH, useResponsiveLayout } from '../ui/responsive'
import {
  COLOR_PALETTES,
  DEFAULT_CHAT_APPEARANCE,
  getUserBubblePalettes,
  radius,
  resolveChatMetrics,
  resolveThemeColors,
  resolveThemePaletteId,
  spacing,
  type,
  type ChatBubbleStyle,
  type ChatCodeTheme,
  type ChatFontScale,
  type HighContrastPreference,
  type ThemePaletteId,
  type ThemePreference,
} from '../ui/theme'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { Toggle } from '../ui/toggle'
import { useThemedStyles } from '../ui/use-themed-styles'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

export type AppearancePickerKey = 'accent' | 'bubble' | 'codeTheme' | 'fontScale' | 'contrast'

function themeOptions(): Array<{ value: ThemePreference; name: string }> {
  return [
    { value: 'light', name: zhCN.settings.themeLight },
    { value: 'dark', name: zhCN.settings.themeDark },
    { value: 'system', name: zhCN.settings.themeSystem },
  ]
}

function ThemeTile({ embedded, value, paletteId, highContrast, label, selected, onPress }: {
  embedded: boolean
  value: ThemePreference
  paletteId: ThemePaletteId
  highContrast: boolean
  label: string
  selected: boolean
  onPress: () => void
}) {
  const styles = useThemedStyles(createStyles)
  const light = resolveThemeColors('light', paletteId, highContrast)
  const dark = resolveThemeColors('dark', paletteId, highContrast)
  const page = (palette: ThemeColors) => (
    <View style={[StyleSheet.absoluteFill, styles.themeTilePage]}>
      <View style={[styles.themeTileLine, { width: '58%', backgroundColor: palette.subtle }]} />
      <View style={[styles.themeTileLine, { width: '38%', backgroundColor: palette.subtle, opacity: 0.6 }]} />
      <View style={[styles.themeTileDot, { backgroundColor: palette.primary }]} />
    </View>
  )
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={{ checked: selected }}
      onPress={onPress}
      style={({ pressed }) => [styles.themeTile, pressed && { opacity: 0.8 }]}
    >
      <View style={[styles.themeTileFrame, selected && styles.themeTileFrameSelected]}>
        <View style={[styles.themeTileScreen, embedded && styles.themeTileWide, { backgroundColor: value === 'dark' ? dark.background : light.background }]}>
          {value !== 'system' && page(value === 'dark' ? dark : light)}
          {value === 'system' && <>
            {page(light)}
            <Svg style={StyleSheet.absoluteFill} viewBox="0 0 100 64" preserveAspectRatio="none">
              <Polygon points="100,0 100,64 0,64" fill={dark.background} />
            </Svg>
            <View style={[styles.themeTileDot, { backgroundColor: dark.primary }]} />
          </>}
        </View>
      </View>
      <Text style={[styles.themeTileLabel, selected && styles.themeTileLabelSelected]} numberOfLines={embedded ? 2 : 1}>{label}</Text>
    </Pressable>
  )
}

export function ChatAppearanceScreen({ active = true, onBack, onOpenPicker, embeddedTitle, children }: {
  active?: boolean
  onBack: () => void
  onOpenPicker?: (picker: AppearancePickerKey) => void
  embeddedTitle?: string
  children?: ReactNode
}) {
  const { colors, appearance, highContrast } = useTheme()
  const themePreference = useAppStore(state => state.themePreference)
  const setThemePreference = useAppStore(state => state.setThemePreference)
  const highContrastPreference = useAppStore(state => state.highContrastPreference)
  const setHighContrastPreference = useAppStore(state => state.setHighContrastPreference)
  const resetChatAppearance = useAppStore(state => state.resetChatAppearance)
  const statusBarVisible = useAppStore(state => state.statusBarVisible)
  const setStatusBarVisible = useAppStore(state => state.setStatusBarVisible)
  const [statusBarSaving, setStatusBarSaving] = useState(false)
  const styles = useThemedStyles(createStyles)
  const insets = useSafeAreaInsets()
  const { contentMaxWidth, landscape, compactHeight } = useResponsiveLayout()
  const embedded = embeddedTitle !== undefined
  const columnWidth = embedded ? SETTINGS_DETAIL_MAX_WIDTH : contentMaxWidth
  const [scrolled, setScrolled] = useState(false)
  const scrolledRef = useRef(false)
  const backStateRef = useRef({ active, embedded, onBack })
  backStateRef.current = { active, embedded, onBack }

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!backStateRef.current.active) return false
      if (backStateRef.current.embedded) return false
      backStateRef.current.onBack()
      return true
    })
    return () => subscription.remove()
  }, [])

  const toggleStatusBar = async (visible: boolean) => {
    if (statusBarSaving) return
    setStatusBarSaving(true)
    try {
      await setStatusBarVisible(visible)
    } catch {
      Alert.alert(zhCN.settings.statusBarSaveFailed, zhCN.settings.statusBarSaveFailedBody)
    } finally {
      setStatusBarSaving(false)
    }
  }

  const isDefault =
    themePreference === 'system'
    && highContrastPreference === 'system'
    && appearance.fontScale === DEFAULT_CHAT_APPEARANCE.fontScale
    && appearance.accent === DEFAULT_CHAT_APPEARANCE.accent
    && appearance.bubbleStyle === DEFAULT_CHAT_APPEARANCE.bubbleStyle
    && appearance.codeTheme === DEFAULT_CHAT_APPEARANCE.codeTheme

  const metrics = resolveChatMetrics(appearance)
  const isSolid = appearance.bubbleStyle === 'solid'
  const bubbleContainerStyle =
    appearance.bubbleStyle === 'tinted'
      ? styles.previewBubbleTinted
      : appearance.bubbleStyle === 'solid'
        ? styles.previewBubbleSolid
        : appearance.bubbleStyle === 'minimal'
          ? styles.previewBubbleMinimal
          : styles.previewBubbleSoft
  const userPalettes = getUserBubblePalettes(colors, highContrast)
  const bubblePalette = isSolid ? userPalettes.solid : userPalettes.soft

  const bubbleOptions: { value: ChatBubbleStyle; label: string }[] = [
    { value: 'soft', label: zhCN.settings.bubbleSoft },
    { value: 'tinted', label: zhCN.settings.bubbleTinted },
    { value: 'solid', label: zhCN.settings.bubbleSolid },
    { value: 'minimal', label: zhCN.settings.bubbleMinimal },
  ]

  const typographyOptions: { value: ChatFontScale; label: string }[] = [
    { value: 'sm', label: zhCN.settings.fontSizeSm },
    { value: 'md', label: zhCN.settings.fontSizeMd },
    { value: 'lg', label: zhCN.settings.fontSizeLg },
    { value: 'xl', label: zhCN.settings.fontSizeXl },
  ]

  const codeThemeOptions: { value: ChatCodeTheme; label: string }[] = [
    { value: 'auto', label: zhCN.settings.codeThemeAuto },
    { value: 'dark', label: zhCN.settings.codeThemeDark },
    { value: 'light', label: zhCN.settings.codeThemeLight },
  ]

  const activeBubbleLabel = bubbleOptions.find(o => o.value === appearance.bubbleStyle)?.label ?? zhCN.settings.bubbleSoft
  const activeCodeThemeLabel = codeThemeOptions.find(o => o.value === appearance.codeTheme)?.label ?? zhCN.settings.codeThemeAuto
  const activeTypographyLabel = typographyOptions.find(o => o.value === appearance.fontScale)?.label ?? zhCN.settings.fontSizeMd
  const contrastOptions: { value: HighContrastPreference; label: string }[] = [
    { value: 'system', label: zhCN.settings.highContrastFollowSystem },
    { value: 'on', label: zhCN.settings.highContrastOn },
    { value: 'off', label: zhCN.settings.highContrastOff },
  ]
  const activeContrastLabel = contrastOptions.find(o => o.value === highContrastPreference)?.label ?? zhCN.settings.highContrastFollowSystem
  const activeTypographySummary = `${activeTypographyLabel} · ${metrics.bodyFontSize} pt`
  const switchColors = { trackColor: { false: colors.disabled, true: colors.primary }, thumbColor: colors.white } as const

  const previewMessages = (
    <View pointerEvents="none">
      <View style={[styles.previewUserWrap, { marginBottom: Math.max(8, metrics.turnBottomGap - 2) }]}>
        <View
          style={[
            styles.previewUserBubble,
            {
              paddingHorizontal: metrics.bubblePaddingH,
              paddingVertical: metrics.bubblePaddingV,
              borderRadius: metrics.bubbleRadius,
            },
            bubbleContainerStyle,
          ]}
        >
          <View style={{ marginBottom: -metrics.paragraphGap }}>
            <NativeMarkdown text={zhCN.settings.chatAppearancePreviewUser} colors={bubblePalette} />
          </View>
        </View>
      </View>
      <View style={[styles.previewAssistantWrap, { marginBottom: -metrics.paragraphGap }]}>
        <NativeMarkdown text={zhCN.settings.chatAppearancePreviewAssistant} />
      </View>
    </View>
  )

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame
        inset
        hasHeaderChip
        header={(
          <TopBar
            title={embeddedTitle ?? zhCN.settings.appearance}
            centered={48}
            onBack={embedded ? undefined : onBack}
            action={(
              <IconButton
                label={zhCN.settings.chatAppearanceReset}
                icon={RotateCcw}
                dense
                disabled={isDefault}
                onPress={() => {
                  void Promise.all([setThemePreference('system'), setHighContrastPreference('system'), resetChatAppearance()])
                }}
              />
            )}
          />
        )}
      >
        {!embedded && (
          <View style={[styles.stickyPreviewArea, scrolled && styles.stickyPreviewAreaScrolled]}>
            <View style={[styles.column, { maxWidth: columnWidth }]}>
              <View style={styles.previewCanvas}>
                <ScrollView
                  style={(landscape || compactHeight) ? styles.previewScrollCompact : styles.previewScroll}
                  contentContainerStyle={styles.previewScrollContent}
                  nestedScrollEnabled
                  showsVerticalScrollIndicator={false}
                >
                  {previewMessages}
                </ScrollView>
              </View>
            </View>
          </View>
        )}

        <ScrollView
          style={styles.flex}
          contentContainerStyle={[
            styles.scrollContent,
            { paddingTop: 4, paddingBottom: spacing.xxxl + insets.bottom },
          ]}
          scrollEventThrottle={16}
          onScroll={embedded ? undefined : event => {
            const next = event.nativeEvent.contentOffset.y > 2
            if (next !== scrolledRef.current) {
              scrolledRef.current = next
              setScrolled(next)
            }
          }}
          showsVerticalScrollIndicator={false}
        >
          <View style={[styles.column, { maxWidth: columnWidth }]}>
            {embedded && (
              <View style={[styles.previewCanvas, styles.previewScrollContent, styles.inlinePreview]}>
                {previewMessages}
              </View>
            )}
            {children}
            <Text style={styles.sectionLabelFirst}>{zhCN.settings.themeAndColor}</Text>
            <GroupCard>
              <View style={styles.themeTilesWrap}>
                <View style={styles.themeTiles} accessibilityRole="radiogroup">
                  {themeOptions().map(option => (
                    <ThemeTile
                      embedded={embedded}
                      key={option.value}
                      value={option.value}
                      paletteId={appearance.accent}
                      highContrast={highContrast}
                      label={option.name}
                      selected={option.value === themePreference}
                      onPress={() => void setThemePreference(option.value)}
                    />
                  ))}
                </View>
              </View>
              <GroupRow
                icon={Contrast}
                label={zhCN.settings.highContrast}
                value={activeContrastLabel}
                accessibilityLabel={`${zhCN.settings.highContrast}: ${activeContrastLabel}`}
                chevron
                onPress={() => onOpenPicker?.('contrast')}
              />
              <GroupRow
                icon={Palette}
                label={zhCN.settings.accentColor}
                value={COLOR_PALETTES[resolveThemePaletteId(appearance.accent)].name}
                accessory={<View style={[styles.accentDot, { backgroundColor: colors.primary }]} />}
                chevron
                onPress={() => onOpenPicker?.('accent')}
              />
            </GroupCard>

            <Text style={styles.sectionLabel}>{zhCN.settings.chat}</Text>
            <GroupCard>
              <GroupRow
                first
                icon={MessageSquare}
                label={zhCN.settings.bubbleStyle}
                value={activeBubbleLabel}
                chevron
                onPress={() => onOpenPicker?.('bubble')}
              />
              <GroupRow
                icon={Code2}
                label={zhCN.settings.codeTheme}
                value={activeCodeThemeLabel}
                chevron
                onPress={() => onOpenPicker?.('codeTheme')}
              />
              <GroupRow
                icon={TypeIcon}
                label={zhCN.settings.typographyPreset}
                value={activeTypographySummary}
                chevron
                onPress={() => onOpenPicker?.('fontScale')}
              />
            </GroupCard>

            {Platform.OS === 'android' && (
              <>
                <Text style={styles.sectionLabel}>{zhCN.settings.sectionSystemUi}</Text>
                <GroupCard>
                  <GroupRow
                    first
                    icon={PanelTop}
                    label={zhCN.settings.statusBar}
                    accessory={<Toggle accessibilityLabel={zhCN.settings.statusBar} value={statusBarVisible} disabled={statusBarSaving}
                      onValueChange={visible => void toggleStatusBar(visible)} {...switchColors} />}
                  />
                </GroupCard>
              </>
            )}
          </View>
        </ScrollView>
      </BlurHeaderFrame>
    </View>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    flex: { flex: 1, backgroundColor: colors.background },
    scrollContent: { paddingHorizontal: spacing.lg },
    column: { width: '100%', alignSelf: 'center' },
    stickyPreviewArea: {
      backgroundColor: colors.background,
      paddingHorizontal: spacing.lg,
      paddingTop: 2,
      paddingBottom: 10,
      borderBottomWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderBottomColor: 'transparent',
    },
    stickyPreviewAreaScrolled: {
      borderBottomColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    previewCanvas: {
      ...continuousRadius(radius.xl),
      backgroundColor: colors.card,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
      overflow: 'hidden',
    },
    previewScroll: {
      maxHeight: 268,
    },
    previewScrollCompact: {
      maxHeight: 164,
    },
    previewScrollContent: {
      paddingHorizontal: 14,
      paddingVertical: 12,
    },
    inlinePreview: { marginBottom: spacing.lg },
    previewUserWrap: {
      alignSelf: 'flex-end',
      maxWidth: '88%',
    },
    previewUserBubble: {
      borderTopRightRadius: 6,
    },
    previewBubbleSoft: {
      backgroundColor: colors.userBubble ?? colors.surfaceStrong,
      borderWidth: colors.outlineWidth,
      borderColor: colors.outline,
    },
    previewBubbleTinted: {
      backgroundColor: colors.primarySoft,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
    },
    previewBubbleSolid: {
      backgroundColor: colors.primary,
    },
    previewBubbleMinimal: {
      backgroundColor: 'transparent',
      borderWidth: 1,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
    },
    previewAssistantWrap: {
      alignSelf: 'stretch',
    },
    sectionLabelFirst: {
      ...type.small,
      fontSize: 15,
      lineHeight: 20,
      fontWeight: '600',
      color: colors.muted,
      marginTop: 6,
      marginBottom: spacing.xs,
      paddingLeft: spacing.md,
    },
    sectionLabel: {
      ...type.small,
      fontSize: 15,
      lineHeight: 20,
      fontWeight: '600',
      color: colors.muted,
      marginTop: spacing.xl,
      marginBottom: spacing.xs,
      paddingLeft: spacing.md,
    },
    themeTilesWrap: {
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.md,
    },
    accentDot: {
      width: 12,
      height: 12,
      borderRadius: 6,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
    },
    themeTiles: {
      flexDirection: 'row',
      gap: spacing.sm,
    },
    themeTile: {
      flex: 1,
      alignItems: 'center',
      gap: spacing.xs,
    },
    themeTileFrame: {
      alignSelf: 'stretch',
      padding: 3,
      borderRadius: radius.lg + 2,
      borderWidth: 2,
      borderColor: 'transparent',
    },
    themeTileFrameSelected: {
      borderColor: colors.primary,
    },
    themeTileWide: { aspectRatio: 2.2 },
    themeTileScreen: {
      aspectRatio: 1.55,
      borderRadius: radius.md,
      overflow: 'hidden',
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
    },
    themeTilePage: {
      padding: 10,
      gap: 5,
    },
    themeTileLine: {
      height: 4,
      borderRadius: 2,
    },
    themeTileDot: {
      position: 'absolute',
      right: 10,
      bottom: 10,
      width: 12,
      height: 12,
      borderRadius: 6,
    },
    themeTileLabel: {
      ...type.small,
      fontSize: 15,
      color: colors.ink,
    },
    themeTileLabelSelected: {
      color: colors.primary,
      fontWeight: '600',
    },
  })
}
