import { useEffect, useRef, useState, type ReactNode } from 'react'
import { BackHandler, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { Check, Code2, Contrast, MessageSquare, Palette, RotateCcw, Type as TypeIcon, X } from 'lucide-react-native'
import Svg, { Polygon } from 'react-native-svg'
import { strings as zhCN } from '../locales/i18n'
import { useAppStore } from '../state/store'
import { BlurHeaderFrame, GroupCard, GroupRow, IconButton, TopBar } from '../ui/components'
import { NativeMarkdown } from '../ui/markdown'
import { continuousRadius, tabularNumsStyle } from '../ui/platform-style'
import { SETTINGS_DETAIL_MAX_WIDTH, useResponsiveLayout } from '../ui/responsive'
import { SheetModal } from '../ui/sheet'
import {
  COLOR_PALETTES,
  DEFAULT_CHAT_APPEARANCE,
  THEME_PALETTE_IDS,
  TYPOGRAPHY_PRESETS,
  getUserBubblePalettes,
  radius,
  resolveChatMetrics,
  resolveThemeColors,
  resolveThemePaletteId,
  spacing,
  type,
  type ChatAppearance,
  type ChatBubbleStyle,
  type ChatCodeTheme,
  type ChatFontScale,
  type HighContrastPreference,
  type ThemePaletteId,
  type ThemePreference,
} from '../ui/theme'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

type AppearancePickerKey = 'accent' | 'bubble' | 'codeTheme' | 'typography' | 'contrast'

const TYPOGRAPHY_SPECIMEN_FONT_SIZE: Readonly<Record<ChatFontScale, number>> = {
  sm: 14,
  md: 16,
  lg: 18,
  xl: 20,
}

const TYPOGRAPHY_SPECIMEN_BAR_GAP: Readonly<Record<ChatFontScale, number>> = {
  sm: 2,
  md: 3,
  lg: 4,
  xl: 5,
}

function themeOptions(): Array<{ value: ThemePreference; name: string }> {
  return [
    { value: 'light', name: zhCN.settings.themeLight },
    { value: 'dark', name: zhCN.settings.themeDark },
    { value: 'system', name: zhCN.settings.themeSystem },
  ]
}

function ThemeTile({ value, paletteId, highContrast, label, selected, onPress }: {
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
        <View style={[styles.themeTileScreen, { backgroundColor: value === 'dark' ? dark.background : light.background }]}>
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
      <Text style={[styles.themeTileLabel, selected && styles.themeTileLabelSelected]} numberOfLines={1}>{label}</Text>
    </Pressable>
  )
}

export function ChatAppearanceScreen({ active = true, onBack, embeddedTitle, sectionResetKey = 0, children }: {
  active?: boolean
  onBack: () => void
  embeddedTitle?: string
  sectionResetKey?: number
  children?: ReactNode
}) {
  const { colors, scheme, appearance, highContrast } = useTheme()
  const themePreference = useAppStore(state => state.themePreference)
  const setThemePreference = useAppStore(state => state.setThemePreference)
  const highContrastPreference = useAppStore(state => state.highContrastPreference)
  const setHighContrastPreference = useAppStore(state => state.setHighContrastPreference)
  const setChatAppearance = useAppStore(state => state.setChatAppearance)
  const resetChatAppearance = useAppStore(state => state.resetChatAppearance)
  const styles = useThemedStyles(createStyles)
  const insets = useSafeAreaInsets()
  const { contentMaxWidth, landscape, compactHeight, sheetMaxHeight } = useResponsiveLayout()
  const embedded = embeddedTitle !== undefined
  const columnWidth = embedded ? SETTINGS_DETAIL_MAX_WIDTH : contentMaxWidth
  const [activePicker, setActivePicker] = useState<AppearancePickerKey | undefined>(undefined)
  const [scrolled, setScrolled] = useState(false)
  const scrolledRef = useRef(false)
  const backStateRef = useRef({ active, activePicker, embedded, onBack })
  backStateRef.current = { active, activePicker, embedded, onBack }

  useEffect(() => {
    if (embedded) setActivePicker(undefined)
  }, [embedded, sectionResetKey])

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!backStateRef.current.active) return false
      if (backStateRef.current.activePicker !== undefined) {
        setActivePicker(undefined)
        return true
      }
      if (backStateRef.current.embedded) return false
      backStateRef.current.onBack()
      return true
    })
    return () => subscription.remove()
  }, [])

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

  const update = (patch: Partial<ChatAppearance>) => {
    void setChatAppearance(patch)
  }

  const showDetail = embedded && activePicker !== undefined
  const closePicker = () => setActivePicker(undefined)

  const pickerTitle =
    activePicker === 'accent' ? zhCN.settings.accentColor
      : activePicker === 'bubble' ? zhCN.settings.bubbleStyle
        : activePicker === 'codeTheme' ? zhCN.settings.codeTheme
          : activePicker === 'contrast' ? zhCN.settings.highContrast
            : activePicker === 'typography' ? zhCN.settings.typographyPreset
            : ''

  const pickerListOptions: readonly { value: string; label: string; chosen: boolean; onSelect: () => void }[] =
    activePicker === 'contrast'
      ? contrastOptions.map(o => ({
          value: o.value,
          label: o.label,
          chosen: o.value === highContrastPreference,
          onSelect: () => {
            closePicker()
            void setHighContrastPreference(o.value)
          },
        }))
      : activePicker === 'bubble'
      ? bubbleOptions.map(o => ({
          value: o.value,
          label: o.label,
          chosen: o.value === appearance.bubbleStyle,
          onSelect: () => {
            closePicker()
            update({ bubbleStyle: o.value })
          },
        }))
      : activePicker === 'codeTheme'
        ? codeThemeOptions.map(o => ({
            value: o.value,
            label: o.label,
            chosen: o.value === appearance.codeTheme,
            onSelect: () => {
              closePicker()
              update({ codeTheme: o.value })
            },
          }))
        : []

  const pickerBody = activePicker === 'accent'
        ? (
          <View style={styles.paletteGrid} accessibilityRole="radiogroup">
            {THEME_PALETTE_IDS.map(id => {
              const def = COLOR_PALETTES[id]
              const chosen = id === resolveThemePaletteId(appearance.accent)
              const { scale } = def
              const resolved = resolveThemeColors(scheme, id, highContrast)
              const swatches = highContrast
                ? [resolved.primarySoft, resolved.primary, resolved.primaryStrong ?? resolved.primary]
                : scheme === 'dark'
                  ? [scale[900], scale[700], scale[400]]
                  : [scale[50], scale[300], scale[600]]
              return (
                <Pressable
                  key={id}
                  accessibilityRole="radio"
                  accessibilityLabel={def.name}
                  accessibilityState={{ checked: chosen }}
                  onPress={() => {
                    closePicker()
                    update({ accent: id })
                  }}
                  style={({ pressed }) => [
                    styles.paletteCard,
                    chosen && styles.paletteCardSelected,
                    pressed && styles.paletteCardPressed,
                  ]}
                >
                  <View style={styles.paletteCardHeader}>
                    <Text style={[styles.paletteCardName, chosen && styles.paletteCardNameSelected]} numberOfLines={1}>
                      {def.name}
                    </Text>
                    {chosen && <Check size={14} color={colors.primary} strokeWidth={2.5} />}
                  </View>
                  <View style={styles.paletteStrip}>
                    {swatches.map((swatch, swatchIdx) => (
                      <View key={swatchIdx} style={[styles.paletteStripStop, { backgroundColor: swatch }]} />
                    ))}
                  </View>
                </Pressable>
              )
            })}
          </View>
        )
        : activePicker === 'typography'
          ? (
            <View style={styles.paletteGrid} accessibilityRole="radiogroup" accessibilityLabel={zhCN.settings.typographyPreset}>
              {typographyOptions.map(option => {
                const chosen = option.value === appearance.fontScale
                const preset = TYPOGRAPHY_PRESETS[option.value]
                const trackingText = preset.letterSpacing === 0 ? '0' : `+${preset.letterSpacing}`
                const specText = zhCN.settings.typographySpec(preset.bodyFontSize, preset.bodyLineHeight, trackingText)
                const barColor = chosen ? colors.primary : colors.subtle
                return (
                  <Pressable
                    key={option.value}
                    accessibilityRole="radio"
                    accessibilityLabel={`${option.label} ${specText}`}
                    accessibilityState={{ checked: chosen }}
                    onPress={() => {
                      closePicker()
                      update({ fontScale: option.value })
                    }}
                    style={({ pressed }) => [
                      styles.paletteCard,
                      chosen && styles.paletteCardSelected,
                      pressed && styles.paletteCardPressed,
                    ]}
                  >
                    <View style={styles.paletteCardHeader}>
                      <Text style={[styles.paletteCardName, chosen && styles.paletteCardNameSelected]} numberOfLines={1}>
                        {option.label}
                      </Text>
                      {chosen && <Check size={14} color={colors.primary} strokeWidth={2.5} />}
                    </View>
                    <View style={[styles.typographyCardSpecimen, chosen && styles.typographyCardSpecimenSelected]}>
                      <Text
                        style={[
                          styles.typographyCardAa,
                          { fontSize: TYPOGRAPHY_SPECIMEN_FONT_SIZE[option.value], letterSpacing: preset.letterSpacing },
                          chosen && styles.typographyCardAaSelected,
                        ]}
                      >
                        Aa
                      </Text>
                      <View style={[styles.typographyCardBars, { gap: TYPOGRAPHY_SPECIMEN_BAR_GAP[option.value] }]}>
                        <View style={[styles.typographyCardBar, { width: '100%', backgroundColor: barColor }]} />
                        <View style={[styles.typographyCardBar, { width: '74%', backgroundColor: barColor, opacity: 0.72 }]} />
                      </View>
                    </View>
                    <Text style={[styles.typographyCardMeta, chosen && styles.typographyCardMetaSelected]} numberOfLines={1}>
                      {specText}
                    </Text>
                  </Pressable>
                )
              })}
            </View>
          )
          : (
            <GroupCard>
              {pickerListOptions.map((option, index) => (
                <GroupRow
                  key={option.value}
                  first={index === 0}
                  label={option.label}
                  selected={option.chosen}
                  chevron={false}
                  accessory={option.chosen ? <Check size={19} color={colors.primary} strokeWidth={2.2} /> : undefined}
                  onPress={option.onSelect}
                />
              ))}
            </GroupCard>
          )

  const pickerContent = (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={embedded
        ? [styles.scrollContent, { alignItems: 'center', paddingBottom: spacing.xxxl + insets.bottom }]
        : styles.pickerList}>
      {embedded ? <View style={[styles.column, { maxWidth: columnWidth }]}>{pickerBody}</View> : pickerBody}
    </ScrollView>
  )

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
      <View style={styles.flex} pointerEvents={showDetail ? 'none' : 'auto'}
        accessibilityElementsHidden={showDetail} importantForAccessibility={showDetail ? 'no-hide-descendants' : 'auto'}>
        <BlurHeaderFrame
          inset
          hasHeaderChip={embedded}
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
                  onPress={() => setActivePicker('contrast')}
                />
                <GroupRow
                  icon={Palette}
                  label={zhCN.settings.accentColor}
                  value={COLOR_PALETTES[resolveThemePaletteId(appearance.accent)].name}
                  accessory={<View style={[styles.accentDot, { backgroundColor: colors.primary }]} />}
                  chevron
                  onPress={() => setActivePicker('accent')}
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
                  onPress={() => setActivePicker('bubble')}
                />
                <GroupRow
                  icon={Code2}
                  label={zhCN.settings.codeTheme}
                  value={activeCodeThemeLabel}
                  chevron
                  onPress={() => setActivePicker('codeTheme')}
                />
              </GroupCard>

              <Text style={styles.sectionLabel}>{zhCN.bots.layoutLabel}</Text>
              <GroupCard>
                <GroupRow
                  first
                  icon={TypeIcon}
                  label={zhCN.settings.typographyPreset}
                  value={activeTypographySummary}
                  chevron
                  onPress={() => setActivePicker('typography')}
                />
              </GroupCard>
            </View>
          </ScrollView>
        </BlurHeaderFrame>
      </View>

      {embedded ? (
        activePicker !== undefined && (
          <View style={[StyleSheet.absoluteFill, styles.flex]}>
            <BlurHeaderFrame inset hasHeaderChip header={<TopBar title={pickerTitle} onBack={closePicker} />}>
              {pickerContent}
            </BlurHeaderFrame>
          </View>
        )
      ) : (
        <SheetModal
          visible={activePicker !== undefined}
          onClose={closePicker}
          sheetStyle={[styles.pickerDialog, { maxHeight: sheetMaxHeight }]}
        >
          <View style={styles.pickerHeader}>
            <Text style={styles.pickerTitle} accessibilityRole="header">{pickerTitle}</Text>
            <IconButton label={zhCN.common.close} icon={X} onPress={closePicker} />
          </View>
          {pickerContent}
        </SheetModal>
      )}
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
    typographyCardSpecimen: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      height: 36,
      paddingHorizontal: 9,
      borderRadius: radius.sm,
      backgroundColor: colors.card,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    typographyCardSpecimenSelected: {
      borderColor: colors.primary,
    },
    typographyCardAa: {
      fontWeight: '700',
      color: colors.ink,
      includeFontPadding: false,
    },
    typographyCardAaSelected: {
      color: colors.primary,
    },
    typographyCardBars: {
      flex: 1,
      minWidth: 0,
    },
    typographyCardBar: {
      height: 2.5,
      borderRadius: 2,
    },
    typographyCardMeta: {
      ...type.caption,
      fontSize: 11.5,
      lineHeight: 15,
      color: colors.muted,
      ...tabularNumsStyle,
    },
    typographyCardMetaSelected: {
      color: colors.primary,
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
    paletteGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.xs,
    },
    paletteCard: {
      width: '48.6%',
      flexGrow: 1,
      paddingHorizontal: 10,
      paddingVertical: 9,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      backgroundColor: colors.surfaceStrong,
      gap: 7,
    },
    paletteCardSelected: {
      borderColor: colors.primary,
      backgroundColor: colors.primarySoft,
    },
    paletteCardPressed: {
      opacity: colors.outlineWidth > 0 ? 0.92 : 0.82,
    },
    paletteCardHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 6,
    },
    paletteCardName: {
      ...type.smallStrong,
      fontSize: 13.5,
      color: colors.ink,
      flexShrink: 1,
    },
    paletteCardNameSelected: {
      color: colors.primary,
    },
    paletteStrip: {
      flexDirection: 'row',
      height: 11,
      borderRadius: 5.5,
      overflow: 'hidden',
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
    },
    paletteStripStop: {
      flex: 1,
    },
    pickerDialog: {
      paddingHorizontal: spacing.lg,
      paddingTop: 0,
      gap: spacing.md,
    },
    pickerHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingLeft: spacing.xs,
    },
    pickerTitle: {
      ...type.heading,
      fontSize: 18,
      color: colors.ink,
      fontWeight: '700',
    },
    pickerList: {
      paddingBottom: spacing.md,
    },
  })
}
