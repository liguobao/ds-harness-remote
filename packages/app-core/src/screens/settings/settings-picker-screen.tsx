import { Pressable, StyleSheet, Text, View } from 'react-native'
import { Check } from 'lucide-react-native'
import { strings as zhCN, type LanguagePreference } from '../../locales/i18n'
import { useAppStore } from '../../state/store'
import { BlurHeaderFrame, GroupCard, GroupRow, Screen, SectionFooter, TopBar } from '../../ui/components'
import { tabularNumsStyle } from '../../ui/platform-style'
import { SETTINGS_DETAIL_MAX_WIDTH, useResponsiveLayout } from '../../ui/responsive'
import {
  COLOR_PALETTES,
  THEME_PALETTE_IDS,
  TYPOGRAPHY_PRESETS,
  radius,
  resolveThemeColors,
  resolveThemePaletteId,
  spacing,
  type,
  type ChatFontScale,
} from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import type { SettingsPickerOption } from './types'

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

export function languageOptions(): Array<{ value: LanguagePreference; name: string }> {
  return [
    { value: 'system', name: zhCN.settings.languageSystem },
    { value: 'zh-CN', name: zhCN.settings.languageChinese },
    { value: 'en-US', name: zhCN.settings.languageEnglish },
    { value: 'ja-JP', name: '日本語' },
    { value: 'zh-TW', name: '繁體中文' },
    { value: 'es-ES', name: 'Español' },
    { value: 'de-DE', name: 'Deutsch' },
    { value: 'fr-FR', name: 'Français' },
    { value: 'ru-RU', name: 'Русский' },
    { value: 'uk-UA', name: 'Українська' },
    { value: 'pt-BR', name: 'Português (Brasil)' },
    { value: 'vi-VN', name: 'Tiếng Việt' },
  ]
}

export function SettingsPickerScreen<Value extends string>({
  title,
  options,
  value,
  footer,
  disabled = false,
  embedded = false,
  onBack,
  onSelect,
}: {
  title: string
  options: ReadonlyArray<SettingsPickerOption<Value>>
  value: Value
  footer?: string
  disabled?: boolean
  embedded?: boolean
  onBack?: () => void
  onSelect: (value: Value) => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const { contentMaxWidth } = useResponsiveLayout()

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame inset={embedded} hasHeaderChip header={<TopBar title={title} onBack={onBack} />}>
        <Screen>
          <View style={[styles.column, embedded ? styles.detailColumn : { maxWidth: contentMaxWidth }]}>
            <GroupCard style={styles.firstCard}>
              <View accessibilityRole="radiogroup">
                {options.map((option, index) => {
                  const chosen = option.value === value
                  return (
                    <GroupRow
                      key={option.value}
                      first={index === 0}
                      label={option.name}
                      detail={option.detail}
                      selected={chosen}
                      disabled={disabled}
                      chevron={false}
                      accessory={chosen ? <Check size={19} color={colors.primary} strokeWidth={2.2} /> : undefined}
                      onPress={() => onSelect(option.value)}
                    />
                  )
                })}
              </View>
            </GroupCard>
            {footer !== undefined && <SectionFooter>{footer}</SectionFooter>}
          </View>
        </Screen>
      </BlurHeaderFrame>
    </View>
  )
}

export function AppearanceAccentPickerScreen({
  embedded = false,
  onBack,
}: {
  embedded?: boolean
  onBack: () => void
}) {
  const { colors, scheme, appearance, highContrast } = useTheme()
  const setChatAppearance = useAppStore(state => state.setChatAppearance)
  const styles = useThemedStyles(createStyles)
  const { contentMaxWidth } = useResponsiveLayout()

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame inset={embedded} hasHeaderChip header={<TopBar title={zhCN.settings.accentColor} onBack={onBack} />}>
        <Screen>
          <View style={[styles.column, embedded ? styles.detailColumn : { maxWidth: contentMaxWidth }]}>
            <View style={[styles.paletteGrid, styles.firstCard, embedded && styles.widePaletteGrid]} accessibilityRole="radiogroup">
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
                    onPress={() => void setChatAppearance({ accent: id })}
                    style={({ pressed }) => [
                      styles.paletteCard,
                      embedded && styles.widePaletteCard,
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
          </View>
        </Screen>
      </BlurHeaderFrame>
    </View>
  )
}

export function AppearanceTypographyPickerScreen({
  embedded = false,
  onBack,
}: {
  embedded?: boolean
  onBack: () => void
}) {
  const { colors, appearance } = useTheme()
  const setChatAppearance = useAppStore(state => state.setChatAppearance)
  const styles = useThemedStyles(createStyles)
  const { contentMaxWidth } = useResponsiveLayout()
  const options: Array<{ value: ChatFontScale; label: string }> = [
    { value: 'sm', label: zhCN.settings.fontSizeSm },
    { value: 'md', label: zhCN.settings.fontSizeMd },
    { value: 'lg', label: zhCN.settings.fontSizeLg },
    { value: 'xl', label: zhCN.settings.fontSizeXl },
  ]

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame inset={embedded} hasHeaderChip header={<TopBar title={zhCN.settings.typographyPreset} onBack={onBack} />}>
        <Screen>
          <View style={[styles.column, embedded ? styles.detailColumn : { maxWidth: contentMaxWidth }]}>
            <View style={[styles.paletteGrid, styles.firstCard]} accessibilityRole="radiogroup" accessibilityLabel={zhCN.settings.typographyPreset}>
              {options.map(option => {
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
                    onPress={() => void setChatAppearance({ fontScale: option.value })}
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
                    <Text style={[styles.typographyCardMeta, chosen && styles.typographyCardMetaSelected]} numberOfLines={embedded ? 2 : 1}>
                      {specText}
                    </Text>
                  </Pressable>
                )
              })}
            </View>
          </View>
        </Screen>
      </BlurHeaderFrame>
    </View>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    flex: { flex: 1, backgroundColor: colors.background },
    column: { width: '100%', alignSelf: 'center' },
    detailColumn: { width: '100%', maxWidth: SETTINGS_DETAIL_MAX_WIDTH, alignSelf: 'center' },
    firstCard: { marginTop: spacing.sm },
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
    widePaletteGrid: { columnGap: '2%' },
    widePaletteCard: { width: '32%', flexGrow: 0 },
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
  })
}
