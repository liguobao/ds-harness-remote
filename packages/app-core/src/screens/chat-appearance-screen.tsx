import { useEffect, useRef, useState } from 'react'
import { BackHandler, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { Check, ChevronDown, ChevronUp, Code2, MessageSquare, Palette, RotateCcw, Type as TypeIcon, X } from 'lucide-react-native'
import Svg, { Polygon } from 'react-native-svg'
import { strings as zhCN } from '../locales/i18n'
import { useAppStore } from '../state/store'
import { BlurHeaderFrame, GroupCard, GroupRow, IconButton, TopBar } from '../ui/components'
import { NativeMarkdown } from '../ui/markdown'
import { androidRipple, continuousRadius, tabularNumsStyle } from '../ui/platform-style'
import { useResponsiveLayout } from '../ui/responsive'
import { SheetModal } from '../ui/sheet'
import {
  COLOR_PALETTES,
  DEFAULT_CHAT_APPEARANCE,
  PALETTE_STOPS,
  THEME_PALETTE_IDS,
  TYPOGRAPHY_PRESETS,
  getUserBubblePalettes,
  hexToRgba,
  radius,
  resolveChatMetrics,
  resolveThemeColors,
  spacing,
  type,
  type ChatAppearance,
  type ChatBubbleStyle,
  type ChatCodeTheme,
  type ChatFontScale,
  type ThemePaletteId,
  type ThemePreference,
} from '../ui/theme'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

type AppearancePickerKey = 'accent' | 'bubble' | 'codeTheme'

const TYPOGRAPHY_BADGE_FONT_SIZE: Readonly<Record<ChatFontScale, number>> = {
  sm: 13,
  md: 15,
  lg: 17,
  xl: 19,
}

function themeOptions(): Array<{ value: ThemePreference; name: string }> {
  return [
    { value: 'light', name: zhCN.settings.themeLight },
    { value: 'dark', name: zhCN.settings.themeDark },
    { value: 'system', name: zhCN.settings.themeSystem },
  ]
}

function ThemeTile({ value, paletteId, label, selected, onPress }: {
  value: ThemePreference
  paletteId: ThemePaletteId
  label: string
  selected: boolean
  onPress: () => void
}) {
  const styles = useThemedStyles(createStyles)
  const light = resolveThemeColors('light', paletteId)
  const dark = resolveThemeColors('dark', paletteId)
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

export function ChatAppearanceScreen({ active = true, onBack }: { active?: boolean; onBack: () => void }) {
  const { colors, appearance } = useTheme()
  const themePreference = useAppStore(state => state.themePreference)
  const setThemePreference = useAppStore(state => state.setThemePreference)
  const setChatAppearance = useAppStore(state => state.setChatAppearance)
  const resetChatAppearance = useAppStore(state => state.resetChatAppearance)
  const styles = useThemedStyles(createStyles)
  const insets = useSafeAreaInsets()
  const { contentMaxWidth, landscape, compactHeight, sheetMaxHeight } = useResponsiveLayout()
  const [activePicker, setActivePicker] = useState<AppearancePickerKey | undefined>(undefined)
  const [typographyExpanded, setTypographyExpanded] = useState(false)
  const [scrolled, setScrolled] = useState(false)
  const scrolledRef = useRef(false)
  const scrollViewRef = useRef<ScrollView>(null)
  const backStateRef = useRef({ active, activePicker, onBack })
  backStateRef.current = { active, activePicker, onBack }

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!backStateRef.current.active) return false
      if (backStateRef.current.activePicker !== undefined) {
        setActivePicker(undefined)
        return true
      }
      backStateRef.current.onBack()
      return true
    })
    return () => subscription.remove()
  }, [])

  const isDefault =
    themePreference === 'system'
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
  const userPalettes = getUserBubblePalettes(colors)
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
  const activeTypographySummary = `${activeTypographyLabel} · ${metrics.bodyFontSize} pt`

  const update = (patch: Partial<ChatAppearance>) => {
    void setChatAppearance(patch)
  }

  const toggleTypographyDropdown = () => {
    setTypographyExpanded(prev => {
      const next = !prev
      if (next) {
        setTimeout(() => scrollViewRef.current?.scrollToEnd({ animated: true }), 48)
      }
      return next
    })
  }

  const closePicker = () => setActivePicker(undefined)

  const pickerTitle =
    activePicker === 'accent' ? zhCN.settings.accentColor
      : activePicker === 'bubble' ? zhCN.settings.bubbleStyle
        : activePicker === 'codeTheme' ? zhCN.settings.codeTheme
          : ''

  const pickerListOptions: readonly { value: string; label: string; chosen: boolean; onSelect: () => void }[] =
    activePicker === 'bubble'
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

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame
        inset
        header={(
          <TopBar
            title={zhCN.settings.appearance}
            centered={48}
            onBack={onBack}
            action={(
              <IconButton
                label={zhCN.settings.chatAppearanceReset}
                icon={RotateCcw}
                dense
                disabled={isDefault}
                onPress={() => {
                  void Promise.all([setThemePreference('system'), resetChatAppearance()])
                }}
              />
            )}
          />
        )}
      >
        <View style={[styles.stickyPreviewArea, scrolled && styles.stickyPreviewAreaScrolled]}>
          <View style={[styles.column, landscape && { maxWidth: contentMaxWidth }]}>
            <View style={styles.previewCanvas}>
              <ScrollView
                style={(landscape || compactHeight) ? styles.previewScrollCompact : styles.previewScroll}
                contentContainerStyle={styles.previewScrollContent}
                nestedScrollEnabled
                showsVerticalScrollIndicator={false}
              >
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
              </ScrollView>
            </View>
          </View>
        </View>

        <ScrollView
          ref={scrollViewRef}
          style={styles.flex}
          contentContainerStyle={[
            styles.scrollContent,
            { paddingTop: 4, paddingBottom: spacing.xxxl + insets.bottom },
          ]}
          scrollEventThrottle={16}
          onScroll={event => {
            const next = event.nativeEvent.contentOffset.y > 2
            if (next !== scrolledRef.current) {
              scrolledRef.current = next
              setScrolled(next)
            }
          }}
          showsVerticalScrollIndicator={false}
        >
          <View style={[styles.column, landscape && { maxWidth: contentMaxWidth }]}>
            <Text style={styles.sectionLabelFirst}>{zhCN.settings.themeAndColor}</Text>
            <GroupCard>
              <View style={styles.themeTilesWrap}>
                <View style={styles.themeTiles} accessibilityRole="radiogroup">
                  {themeOptions().map(option => (
                    <ThemeTile
                      key={option.value}
                      value={option.value}
                      paletteId={appearance.accent}
                      label={option.name}
                      selected={option.value === themePreference}
                      onPress={() => void setThemePreference(option.value)}
                    />
                  ))}
                </View>
              </View>
              <GroupRow
                icon={Palette}
                label={zhCN.settings.accentColor}
                value={COLOR_PALETTES[appearance.accent].name}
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
                chevron={false}
                accessory={typographyExpanded
                  ? <ChevronUp size={18} color={colors.subtle} />
                  : <ChevronDown size={18} color={colors.subtle} />}
                onPress={toggleTypographyDropdown}
              />
              {typographyExpanded && (
                <View
                  style={styles.dropdownList}
                  accessibilityRole="radiogroup"
                  accessibilityLabel={zhCN.settings.typographyPreset}
                >
                  {typographyOptions.map(option => {
                    const chosen = option.value === appearance.fontScale
                    const preset = TYPOGRAPHY_PRESETS[option.value]
                    const trackingText = preset.letterSpacing === 0 ? '0' : `+${preset.letterSpacing}`
                    const specText = zhCN.settings.typographySpec(preset.bodyFontSize, preset.bodyLineHeight, trackingText)
                    return (
                      <Pressable
                        key={option.value}
                        accessibilityRole="radio"
                        accessibilityLabel={`${option.label} ${specText}`}
                        accessibilityState={{ checked: chosen }}
                        android_ripple={androidRipple(colors)}
                        onPress={() => update({ fontScale: option.value })}
                        style={({ pressed }) => [
                          styles.dropdownOption,
                          chosen && styles.dropdownOptionSelected,
                          pressed && styles.dropdownOptionPressed,
                        ]}
                      >
                        <View
                          style={[
                            styles.dropdownSpecimenBadge,
                            chosen && styles.dropdownSpecimenBadgeSelected,
                          ]}
                        >
                          <Text
                            style={[
                              styles.dropdownSpecimenText,
                              { fontSize: TYPOGRAPHY_BADGE_FONT_SIZE[option.value] },
                              chosen && styles.dropdownSpecimenTextSelected,
                            ]}
                          >
                            Aa
                          </Text>
                        </View>
                        <View style={styles.dropdownOptionCopy}>
                          <Text
                            style={[
                              styles.dropdownOptionLabel,
                              chosen && styles.dropdownOptionLabelSelected,
                            ]}
                            numberOfLines={1}
                          >
                            {option.label}
                          </Text>
                          <Text style={styles.dropdownOptionSpec} numberOfLines={1}>
                            {specText}
                          </Text>
                        </View>
                        <View style={styles.dropdownCheckSlot}>
                          {chosen && <Check size={18} color={colors.primary} strokeWidth={2.2} />}
                        </View>
                      </Pressable>
                    )
                  })}
                </View>
              )}
            </GroupCard>
          </View>
        </ScrollView>
      </BlurHeaderFrame>

      <SheetModal
        visible={activePicker !== undefined}
        onClose={closePicker}
        sheetStyle={[styles.pickerDialog, { maxHeight: sheetMaxHeight }]}
      >
        <View style={styles.pickerHeader}>
          <Text style={styles.pickerTitle} accessibilityRole="header">{pickerTitle}</Text>
          <IconButton label={zhCN.common.close} icon={X} onPress={closePicker} />
        </View>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.pickerList}>
          {activePicker === 'accent'
            ? (
              <View style={styles.paletteGrid} accessibilityRole="radiogroup">
                {THEME_PALETTE_IDS.map(id => {
                  const def = COLOR_PALETTES[id]
                  const chosen = id === appearance.accent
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
                        {PALETTE_STOPS.map(stop => (
                          <View key={stop} style={[styles.paletteStripStop, { backgroundColor: def.scale[stop] }]} />
                        ))}
                      </View>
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
            )}
        </ScrollView>
      </SheetModal>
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
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: 'transparent',
    },
    stickyPreviewAreaScrolled: {
      borderBottomColor: colors.separator,
    },
    previewCanvas: {
      ...continuousRadius(radius.xl),
      backgroundColor: colors.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.separator,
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
    previewUserWrap: {
      alignSelf: 'flex-end',
      maxWidth: '88%',
    },
    previewUserBubble: {
      borderTopRightRadius: 6,
    },
    previewBubbleSoft: {
      backgroundColor: colors.userBubble ?? colors.surfaceStrong,
    },
    previewBubbleTinted: {
      backgroundColor: colors.primarySoft,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    previewBubbleSolid: {
      backgroundColor: colors.primary,
    },
    previewBubbleMinimal: {
      backgroundColor: 'transparent',
      borderWidth: 1,
      borderColor: colors.border,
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
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    dropdownList: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.separator,
      paddingVertical: 6,
      gap: 2,
    },
    dropdownOption: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      marginHorizontal: 6,
      paddingHorizontal: 8,
      paddingVertical: 9,
      minHeight: 54,
      borderRadius: radius.md,
    },
    dropdownOptionSelected: {
      backgroundColor: hexToRgba(colors.primary, 0.08),
    },
    dropdownOptionPressed: {
      backgroundColor: colors.surfaceStrong,
    },
    dropdownSpecimenBadge: {
      width: 32,
      height: 32,
      borderRadius: radius.sm,
      backgroundColor: colors.surfaceStrong,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    dropdownSpecimenBadgeSelected: {
      backgroundColor: colors.primarySoft,
      borderColor: colors.primary,
    },
    dropdownSpecimenText: {
      fontWeight: '700',
      color: colors.ink,
      includeFontPadding: false,
    },
    dropdownSpecimenTextSelected: {
      color: colors.primary,
    },
    dropdownOptionCopy: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    dropdownOptionLabel: {
      ...type.bodyStrong,
      fontSize: 15,
      lineHeight: 20,
      color: colors.ink,
    },
    dropdownOptionLabelSelected: {
      color: colors.primary,
    },
    dropdownOptionSpec: {
      ...type.caption,
      fontSize: 12.5,
      lineHeight: 17,
      color: colors.muted,
      ...tabularNumsStyle,
    },
    dropdownCheckSlot: {
      width: 24,
      alignItems: 'flex-end',
      justifyContent: 'center',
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
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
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
      borderColor: colors.border,
      backgroundColor: colors.surfaceStrong,
      gap: 7,
    },
    paletteCardSelected: {
      borderColor: colors.primary,
      backgroundColor: colors.primarySoft,
    },
    paletteCardPressed: {
      opacity: 0.82,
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
      height: 9,
      borderRadius: 5,
      overflow: 'hidden',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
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
