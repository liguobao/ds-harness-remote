import { createContext, useContext, useRef, useState, type ComponentType, type ReactNode, type RefObject } from 'react'
import {
  ActivityIndicator,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  type StyleProp,
  type TextInputProps,
  View,
  type ViewStyle,
} from 'react-native'
import { BlurTargetView, BlurView } from 'expo-blur'
import { AlertCircle, ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, RefreshCw, WifiOff, type LucideIcon } from 'lucide-react-native'
import { floatingShadow, hexToRgba, radius, spacing, type } from './theme'
import { continuousRadius, elevationStyle, monoFontFamily } from './platform-style'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useTheme, type ThemeColors } from './theme-context'
import { useThemedStyles } from './use-themed-styles'
import { resolveTopInset } from './responsive'
import { strings as zhCN } from '../locales/i18n'
import { AnimatedEllipsisLabel } from './animated-ellipsis'

export function Screen({ children, scroll = true, refreshing = false, onRefresh, scrollRef, fill = false }: {
  children: ReactNode
  scroll?: boolean
  fill?: boolean
  refreshing?: boolean
  onRefresh?: () => void
  scrollRef?: RefObject<ScrollView | null>
}) {
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  const styles = useThemedStyles(createStyles)
  const inset = useHeaderInset()
  if (!scroll) return <View style={[styles.screen, { paddingTop: inset, paddingBottom: insets.bottom }]}>{children}</View>
  return (
    <ScrollView
      ref={scrollRef}
      style={styles.screen}
      contentContainerStyle={[
        styles.screenContent,
        fill && { flexGrow: 1 },
        { paddingTop: inset, paddingBottom: styles.screenContent.paddingBottom + insets.bottom },
      ]}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
      refreshControl={onRefresh === undefined
        ? undefined
        : (
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            progressViewOffset={inset}
            colors={[colors.muted]}
            progressBackgroundColor={colors.surface}
            tintColor={colors.muted}
          />
        )}
    >
      {children}
    </ScrollView>
  )
}

const HeaderBlurTargetContext = createContext<RefObject<View | null> | undefined>(undefined)
/**
 * True inside a `HeaderBlurSuppressor`: the subtree is being recorded by an outer
 * glass overlay, so headers keep only their scrim. Deriving this from position in
 * the tree (rather than a per-call-site prop) means a new screen added inside the
 * recorded subtree suspends automatically instead of silently adding a second
 * recording source.
 */
const HeaderBlurSuspendedContext = createContext(false)
const HeaderInsetContext = createContext(0)
/** Set inside the TopBar's floating chips so icon buttons size themselves to the chip. */
const FloatingChipContext = createContext(false)
const FLOATING_CHIP_HEIGHT = 44

/**
 * Wrap the contents of a `BlurTargetView` that a full-screen glass overlay samples.
 * While `active`, every `BlurHeaderFrame` header inside suspends its `BlurView` and
 * keeps only the scrim, so the overlay records exactly one source. Suppression only
 * accumulates: a nested frame can never re-enable a suspended header.
 */
export function HeaderBlurSuppressor({ active, children }: {
  active: boolean
  children: ReactNode
}) {
  const inherited = useContext(HeaderBlurSuspendedContext)
  return (
    <HeaderBlurSuspendedContext.Provider value={active || inherited}>
      {children}
    </HeaderBlurSuspendedContext.Provider>
  )
}

/** Frosted backdrop shared by overlaid headers inside `BlurHeaderFrame`. */
export function HeaderBlurBackdrop() {
  const { colors, scheme, highContrast } = useTheme()
  const blurTarget = useContext(HeaderBlurTargetContext)
  const suspended = useContext(HeaderBlurSuspendedContext)
  if (blurTarget === undefined) return null
  return (
    <>
      {/* High contrast bakes the backdrop opaque: translucent scrims over scrolling
          content cannot guarantee the canvas-flat contrast the theme promises. */}
      {!suspended && !highContrast && (
        <BlurView
          blurTarget={blurTarget}
          blurMethod="dimezisBlurViewSdk31Plus"
          intensity={50}
          tint={scheme === 'dark' ? 'dark' : 'light'}
          style={[StyleSheet.absoluteFill, { overflow: 'hidden' }]}
          pointerEvents="none"
        />
      )}
      <View
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: highContrast ? colors.background : hexToRgba(colors.background, scheme === 'dark' ? 0.76 : 0.86) },
        ]}
        pointerEvents="none"
      />
    </>
  )
}

/**
 * Frosted glass backdrop for in-screen floating surfaces (drawer overlays,
 * trajectory veil, floating chips). Renders a `BlurView` recording `blurTarget`
 * plus the familiar translucent scrim, mirroring `HeaderBlurBackdrop` but with
 * a lighter default scrim so layered content stays readable. Android 11 and
 * below degrade to the scrim alone (no blur), same as the header path.
 * The `BlurView` must stay a sibling of — never inside — its blur target.
 * Without a `blurTarget` (e.g. the target view is not mounted in the current
 * mode) only the scrim renders, never a BlurView with nothing to sample.
 */
export function GlassBackdrop({ blurTarget, intensity = 40, style }: {
  blurTarget?: RefObject<View | null>
  intensity?: number
  style?: StyleProp<ViewStyle>
}) {
  const { colors, scheme, highContrast } = useTheme()
  return (
    <>
      {blurTarget !== undefined && !highContrast && (
        <BlurView
          blurTarget={blurTarget}
          blurMethod="dimezisBlurViewSdk31Plus"
          intensity={intensity}
          tint={scheme === 'dark' ? 'dark' : 'light'}
          style={[StyleSheet.absoluteFill, { overflow: 'hidden' }, style]}
          pointerEvents="none"
        />
      )}
      <View
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: highContrast ? colors.background : hexToRgba(colors.background, scheme === 'dark' ? 0.55 : 0.68) },
          style,
        ]}
        pointerEvents="none"
      />
    </>
  )
}

/** Height of the overlaid header that scrollable content must pad its top by; 0 outside a `BlurHeaderFrame`. */
export function useHeaderInset(): number {
  return useContext(HeaderInsetContext)
}

/**
 * Overlays `header` (normally a `TopBar`) on `children`, which scroll beneath
 * it and show through frosted. Scrollable children pad their content by
 * `useHeaderInset()` (or the render-prop argument); with `inset`, fixed
 * content is pushed below the header instead.
 */
export function BlurHeaderFrame({ header, children, inset = false, hasHeaderChip = false }: {
  header: ReactNode
  children: ReactNode | ((headerHeight: number) => ReactNode)
  inset?: boolean
  hasHeaderChip?: boolean
}) {
  const insets = useSafeAreaInsets()
  const styles = useThemedStyles(createStyles)
  const blurTarget = useRef<View>(null)
  // Seeded with the single-line TopBar minimum until the header measures.
  const [height, setHeight] = useState((hasHeaderChip ? FLOATING_CHIP_HEIGHT + 2 * spacing.xs : 56) + resolveTopInset(insets.top))
  const contentInset = inset ? 0 : height
  return (
    <View style={styles.screen}>
      <BlurTargetView ref={blurTarget} style={styles.frameContent}>
        {/* The blur records the target's inner native view, so the opaque background must live inside it. */}
        <View style={[styles.screen, inset && { paddingTop: height }]}>
          <HeaderInsetContext.Provider value={contentInset}>
            {typeof children === 'function' ? children(contentInset) : children}
          </HeaderInsetContext.Provider>
        </View>
      </BlurTargetView>
      <View style={styles.frameHeader} onLayout={event => setHeight(event.nativeEvent.layout.height)}>
        <HeaderBlurTargetContext.Provider value={blurTarget}>{header}</HeaderBlurTargetContext.Provider>
      </View>
    </View>
  )
}

export function TopBar({
  title,
  subtitle,
  reserveSubtitle = false,
  subtitleLabel,
  subtitleAccessory,
  onSubtitlePress,
  onTitlePress,
  onBack,
  backIcon,
  backLabel,
  backAccessory,
  action,
  titleLines = 1,
  titleAccessory,
  titleAlign = 'center',
  centered = false,
}: {
  title: string
  titleAccessory?: ReactNode
  titleAlign?: 'center' | 'left' | 'between'
  centered?: boolean | number
  subtitle?: string
  reserveSubtitle?: boolean
  subtitleLabel?: string
  subtitleAccessory?: ReactNode
  onSubtitlePress?: () => void
  onTitlePress?: () => void
  onBack?: () => void
  backIcon?: ComponentType<{ size?: number; color?: string; fill?: string; strokeWidth?: number }>
  backLabel?: string
  backAccessory?: ReactNode
  action?: ReactNode
  /** Set above 1 when the title carries structured text that may not fit one line. */
  titleLines?: number
}) {
  const insets = useSafeAreaInsets()
  const topInset = resolveTopInset(insets.top)
  const { colors, scheme, highContrast } = useTheme()
  // Inside a BlurHeaderFrame the bar frosts the content beneath it instead of painting a surface.
  const blurTarget = useContext(HeaderBlurTargetContext)
  const blurSuspended = useContext(HeaderBlurSuspendedContext)
  const styles = useThemedStyles(createStyles)
  const hasSubtitle = reserveSubtitle || (subtitle !== undefined && subtitle.length > 0)
  const leftAligned = titleAlign === 'left'
  const betweenAligned = titleAlign === 'between'
  const compactHeader = leftAligned || betweenAligned
  const tallerBar = (!compactHeader && hasSubtitle) || titleLines > 1
  const showLeadingSide = !compactHeader || onBack !== undefined
  const showTrailingSide = !compactHeader || (action !== undefined && action !== null)
  const titleRowHitSlop = compactHeader && hasSubtitle ? { top: 10, bottom: 2, left: 6, right: 6 } : 4
  const subtitleRowHitSlop = compactHeader ? { top: 2, bottom: 10, left: 6, right: 6 } : 4
  return (
    <View
      style={[
        styles.topBar,
        { paddingTop: topInset + spacing.xs, minHeight: 56 + topInset },
        tallerBar && styles.topBarWithSubtitle,
        blurTarget !== undefined && styles.topBarBlurred,
      ]}
    >
      {blurTarget !== undefined && !blurSuspended && !highContrast && (
        <BlurView
          blurTarget={blurTarget}
          blurMethod="dimezisBlurViewSdk31Plus"
          intensity={50}
          tint={scheme === 'dark' ? 'dark' : 'light'}
          style={[StyleSheet.absoluteFill, { overflow: 'hidden' }]}
          pointerEvents="none"
        />
      )}
      {/* Frosted translucent backdrop (~60% opacity) matching modern iOS/assistant styling */}
      {blurTarget !== undefined && (
        <View
          style={[
            StyleSheet.absoluteFill,
            { backgroundColor: highContrast ? colors.background : hexToRgba(colors.background, scheme === 'dark' ? 0.76 : 0.86) }
          ]}
          pointerEvents="none"
        />
      )}
      {showLeadingSide && (
        <View style={[styles.topBarSide, !compactHeader && !!centered && { width: typeof centered === 'number' ? centered : 48 }]}>
          {onBack !== undefined && (
            <View style={styles.floatingChip}>
              <FloatingChipContext.Provider value>
                <IconButton label={backLabel ?? zhCN.common.back} icon={backIcon ?? (Platform.OS === 'ios' ? ChevronLeft : ArrowLeft)} onPress={onBack} hitSlop={backAccessory ? 0 : 8} />
                {backAccessory}
              </FloatingChipContext.Provider>
            </View>
          )}
        </View>
      )}
      <View
        style={[
          styles.topBarTitles,
          compactHeader && styles.topBarTitlesCompact,
          leftAligned && styles.topBarTitlesLeft,
          leftAligned && !showLeadingSide && { paddingLeft: 0 },
          betweenAligned && styles.topBarTitlesBetween,
        ]}
      >
        {onTitlePress === undefined
          ? (
            titleAccessory === undefined
              ? <Text style={[styles.topBarTitle, compactHeader && styles.topBarTitleCompact, leftAligned && styles.topBarTitleLeft]} numberOfLines={titleLines} ellipsizeMode="tail">{title}</Text>
              : (
                <View
                  style={[
                    compactHeader ? styles.topBarTitleRowCompact : styles.topBarTitleRow,
                    betweenAligned && styles.topBarTitleRowBetween,
                    compactHeader && !hasSubtitle && styles.topBarTitleRowCompactSingle,
                  ]}
                >
                  <Text style={[styles.topBarTitle, compactHeader && styles.topBarTitleCompact, leftAligned && styles.topBarTitleLeft, { flexShrink: 1 }]} numberOfLines={titleLines} ellipsizeMode="tail">{title}</Text>
                  {titleAccessory}
                </View>
              )
          )
          : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={title}
              onPress={onTitlePress}
              hitSlop={titleRowHitSlop}
              style={({ pressed }) => [
                compactHeader ? styles.topBarTitleRowCompact : styles.topBarTitleRow,
                betweenAligned && styles.topBarTitleRowBetween,
                compactHeader && !hasSubtitle && styles.topBarTitleRowCompactSingle,
                pressed && styles.iconButtonPressed,
              ]}
            >
              <Text style={[styles.topBarTitle, compactHeader && styles.topBarTitleCompact, leftAligned && styles.topBarTitleLeft, titleAccessory === undefined && styles.topBarTitleLink, { flexShrink: 1 }]} numberOfLines={titleLines} ellipsizeMode="tail">{title}</Text>
              {titleAccessory}
            </Pressable>
          )}
        {hasSubtitle && (
          onSubtitlePress === undefined && subtitleAccessory === undefined
            ? <Text
                accessible={!!subtitle}
                style={[styles.topBarSubtitle, compactHeader && styles.topBarSubtitleCompact, leftAligned && styles.topBarSubtitleLeft]}
                numberOfLines={1}
                ellipsizeMode="tail"
              >{subtitle || '\u00a0'}</Text>
            : (
              <Pressable
                disabled={onSubtitlePress === undefined}
                accessibilityRole={onSubtitlePress === undefined ? 'text' : 'button'}
                accessibilityLabel={subtitleLabel ?? subtitle}
                onPress={onSubtitlePress}
                hitSlop={subtitleRowHitSlop}
                style={({ pressed }) => [
                  compactHeader ? styles.topBarSubtitleRowCompact : styles.topBarSubtitleRow,
                  betweenAligned && styles.topBarSubtitleRowBetween,
                  pressed && styles.iconButtonPressed,
                ]}
              >
                <Text style={[styles.topBarSubtitle, compactHeader && styles.topBarSubtitleCompact, leftAligned && styles.topBarSubtitleLeft]} numberOfLines={1} ellipsizeMode="tail">{subtitle}</Text>
                {subtitleAccessory ?? (compactHeader ? <ChevronDown size={13} color={colors.muted} /> : <ChevronRight size={14} color={colors.subtle} />)}
              </Pressable>
            )
        )}
      </View>
      {showTrailingSide && (
        <View style={[styles.topBarSide, styles.topBarTrailing, !compactHeader && !!centered && { width: typeof centered === 'number' ? centered : 48 }]}>
          {action !== undefined && action !== null && (
            <View style={[styles.floatingChip, styles.topBarActions]}>
              <FloatingChipContext.Provider value>{action}</FloatingChipContext.Provider>
            </View>
          )}
        </View>
      )}
    </View>
  )
}

export function IconButton({ label, icon: Icon, onPress, disabled = false, tint, fill, dense = false, hitSlop, filled = false, large = false, round = false }: {
  label: string
  icon: ComponentType<{ size?: number; color?: string; fill?: string; strokeWidth?: number }>
  onPress: () => void
  disabled?: boolean
  /** Overrides the default `ink` glyph color, e.g. to mark an active toggle. */
  tint?: string
  /**
   * Fills closed icon paths; defaults to `none`. Passing an undefined `fill`
   * through to lucide would clobber its `fill: none` default, and
   * `react-native-svg` then falls back to the SVG spec default of black, which
   * paints solid interiors in the light theme.
   */
  fill?: string
  /** Tighter 40dp box for rows with several trailing actions; hitSlop keeps a 48dp target. */
  dense?: boolean
  /** Larger 56dp controls for touch-first toolbars. */
  large?: boolean
  /** Optional larger touch expansion for controls placed at screen edges. */
  hitSlop?: number
  /** Solid accent disc for the screen's primary action (e.g. create). */
  filled?: boolean
  /** Elevated circular surface for standalone header controls that need a visible container. */
  round?: boolean
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const inChip = useContext(FloatingChipContext)
  // A custom tint may belong to an inverse or solid bubble. Keep it on
  // unfilled buttons where the app's neutral disabled ink could disappear.
  const tokenDisabled = disabled && colors.outlineWidth > 0 && (filled || tint === undefined)
  const iconColor = tokenDisabled ? colors.disabled : filled ? (colors.onPrimary ?? colors.white) : tint ?? colors.ink
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={hitSlop ?? (dense ? 4 : 8)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.iconButton,
        dense && styles.iconButtonDense,
        inChip && styles.iconButtonInChip,
        large && styles.iconButtonLarge,
        round && styles.iconButtonRound,
        filled && styles.iconButtonFilled,
        pressed && (filled ? styles.iconButtonFilledPressed : styles.iconButtonPressed),
        tokenDisabled ? filled && styles.buttonDisabledHighContrast : disabled && styles.disabled,
      ]}
    >
      <Icon size={large ? 25 : dense || inChip ? 20 : 21} color={iconColor} fill={tokenDisabled && fill && fill !== 'none' ? iconColor : fill ?? 'none'} strokeWidth={filled ? 2.2 : 1.9} />
    </Pressable>
  )
}

export function Button({ label, onPress, icon: Icon, variant = 'primary', loading = false, loadingLabel, disabled = false }: {
  label: string
  onPress: () => void
  icon?: LucideIcon
  variant?: 'primary' | 'secondary' | 'tinted' | 'danger' | 'quiet' | 'inverse'
  loading?: boolean
  /** Show this label in place of the spinner. Keep iOS text fixed while progress updates. */
  loadingLabel?: string
  disabled?: boolean
}) {
  const { colors, highContrast } = useTheme()
  const styles = useThemedStyles(createStyles)
  const isDisabled = disabled || loading
  const showLoadingLabel = loading && !!loadingLabel
  const tokenDisabled = disabled && !loading && highContrast
  const variantStyle = {
    primary: styles.buttonPrimary,
    secondary: styles.buttonSecondary,
    tinted: styles.buttonTinted,
    danger: styles.buttonDanger,
    inverse: styles.buttonInverse,
    quiet: styles.buttonQuiet,
  }[variant]
  const foregroundColor =
    tokenDisabled ? colors.disabled
      : variant === 'inverse' ? colors.onInverse
      : variant === 'primary' ? (colors.onPrimary ?? colors.white)
        : variant === 'danger' ? colors.danger
          : variant === 'tinted' ? colors.primary : colors.ink
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={showLoadingLabel ? loadingLabel : label}
      accessibilityState={{ disabled: isDisabled, busy: loading }}
      disabled={isDisabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        variantStyle,
        pressed && !isDisabled && (highContrast ? styles.buttonPressedHighContrast : styles.buttonPressed),
        tokenDisabled ? styles.buttonDisabledHighContrast : disabled && !loading && styles.disabled,
      ]}
    >
      {loading && !showLoadingLabel
        ? <ActivityIndicator size="small" color={foregroundColor} />
        : Icon !== undefined && <Icon size={19} color={showLoadingLabel ? 'transparent' : foregroundColor} />}
      <Text style={[styles.buttonText, { color: foregroundColor }, showLoadingLabel && styles.hiddenLabel]}>{label}</Text>
      {showLoadingLabel && (
        <View style={styles.loadingLabel}>
          <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.buttonText, { color: foregroundColor }]}>
            {Platform.OS === 'ios' ? loadingLabel : <AnimatedEllipsisLabel label={loadingLabel} />}
          </Text>
        </View>
      )}
    </Pressable>
  )
}

export function Field({ label, hint, error, ...props }: TextInputProps & { label: string; hint?: string; error?: string }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const [focused, setFocused] = useState(false)
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput
        {...props}
        accessibilityLabel={label}
        placeholderTextColor={colors.muted}
        selectionColor={colors.selectionBg}
        cursorColor={colors.focusRing ?? colors.primary}
        onFocus={event => {
          setFocused(true)
          props.onFocus?.(event)
        }}
        onBlur={event => {
          setFocused(false)
          props.onBlur?.(event)
        }}
        style={[styles.input, focused && styles.inputFocused, props.multiline && styles.inputMultiline, error !== undefined && styles.inputError, props.style]}
      />
      {error !== undefined
        ? <Text style={styles.fieldError}>{error}</Text>
        : hint !== undefined && <Text style={styles.fieldHint}>{hint}</Text>}
    </View>
  )
}

export function StatusBadge({ status, label }: {
  status: 'online' | 'offline' | 'lan' | 'relay' | 'p2p' | 'turn' | 'waiting' | 'running'
  label?: string
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const badge = statusBadgeStyles(colors)[status]
  return (
    <View style={[styles.badge, { backgroundColor: badge.background }]} accessibilityLabel={label ?? badge.label}>
      <View style={[styles.badgeDot, { backgroundColor: status === 'online' ? colors.onlineDot : badge.foreground }]} />
      <Text style={[styles.badgeText, { color: badge.foreground }]}>{label ?? badge.label}</Text>
    </View>
  )
}

/**
 * Inline alert banner with optional Retry and Dismiss actions. Two-action
 * banners place actions on a trailing row so multi-line errors keep full width.
 */
export function ErrorBanner({
  message,
  onDismiss,
  onRetry,
  style,
}: {
  message: string
  onDismiss?: () => void
  onRetry?: () => void
  style?: StyleProp<ViewStyle>
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const hasBothActions = onRetry !== undefined && onDismiss !== undefined

  const renderAction = (kind: 'retry' | 'dismiss', onPress: () => void, compact: boolean) => {
    const isRetry = kind === 'retry'
    const label = isRetry ? zhCN.common.retry : zhCN.common.close
    return (
      <Pressable
        key={kind}
        accessibilityRole="button"
        accessibilityLabel={label}
        hitSlop={6}
        onPress={onPress}
        style={({ pressed }) => [
          styles.errorActionButton,
          compact && styles.errorActionButtonCompact,
          isRetry ? styles.errorRetryButton : styles.errorDismissButton,
          pressed && styles.buttonPressed,
        ]}
      >
        <Text style={isRetry ? styles.errorRetryText : styles.errorDismissText}>{label}</Text>
      </Pressable>
    )
  }

  return (
    <View accessibilityRole="alert" style={[styles.errorBanner, !hasBothActions && styles.errorBannerInline, style]}>
      <View style={hasBothActions ? styles.errorBannerContent : styles.errorBannerContentInline}>
        <View style={hasBothActions ? styles.errorBannerIconTop : undefined}>
          <AlertCircle size={18} color={colors.danger} />
        </View>
        <Text style={styles.errorBannerText}>{message}</Text>
      </View>
      {hasBothActions ? (
        <View style={styles.errorBannerActions}>
          {renderAction('dismiss', onDismiss, false)}
          {renderAction('retry', onRetry, false)}
        </View>
      ) : (
        <>
          {onRetry !== undefined && renderAction('retry', onRetry, true)}
          {onDismiss !== undefined && renderAction('dismiss', onDismiss, true)}
        </>
      )}
    </View>
  )
}

export function EmptyState({ icon: Icon = WifiOff, title, body, action }: {
  icon?: LucideIcon
  title: ReactNode
  body: string
  action?: ReactNode
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  return (
    <View style={styles.emptyState}>
      <View style={styles.emptyIcon}><Icon size={25} color={colors.muted} /></View>
      <Text style={styles.emptyTitle}>{title}</Text>
      <Text style={styles.emptyBody}>{body}</Text>
      {action !== undefined && <View style={styles.emptyAction}>{action}</View>}
    </View>
  )
}

/** Settings pages use full-width dividers. Only the split detail pane uses compact rows. */
export const SettingsLayoutContext = createContext<'page' | 'pane' | null>(null)

export function SectionTitle({ children, action, density }: {
  children: ReactNode
  action?: ReactNode
  density?: 'compact' | 'short'
}) {
  const styles = useThemedStyles(createStyles)
  const inSettingsDetail = useContext(SettingsLayoutContext) === 'pane'
  return (
    <View style={[
      styles.sectionTitleRow,
      (inSettingsDetail || density !== undefined) && styles.compactSectionTitleRow,
      density === 'short' && styles.shortSectionTitleRow,
    ]}>
      <Text accessibilityRole="header" style={styles.sectionTitle}>{children}</Text>
      {action}
    </View>
  )
}

export function SectionFooter({ children }: { children: ReactNode }) {
  const styles = useThemedStyles(createStyles)
  return <Text style={styles.sectionFooter}>{children}</Text>
}

export function KeyValue({ label, value, mono = false, onPress, expanded }: { label: string; value: string; mono?: boolean; onPress?: () => void; expanded?: boolean }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  return (
    <View style={styles.keyValue}>
      <Text style={styles.keyLabel}>{label}</Text>
      {onPress === undefined
        ? <Text style={[styles.keyValueText, mono && styles.mono]} selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} selectable={mono}>{value}</Text>
        : <Pressable accessibilityRole="link" accessibilityLabel={`${label}: ${value}`} accessibilityState={expanded === undefined ? undefined : { expanded }} onPress={onPress} hitSlop={8} style={styles.keyValueLinkTarget}>
            {({ pressed }) => <Text style={[styles.keyValueText, styles.keyValueLink, pressed && styles.keyValueLinkPressed]}>{value}</Text>}
          </Pressable>}
    </View>
  )
}

export function RefreshAction({ refreshing, onPress }: { refreshing: boolean; onPress: () => void }) {
  return <IconButton label={zhCN.common.refresh} icon={RefreshCw} onPress={onPress} disabled={refreshing} />
}

/** Rounded inset section, the settings-style container used across screens. */
export function GroupCard({ children, style, raised = false }: { children: ReactNode; style?: StyleProp<ViewStyle>; raised?: boolean }) {
  const styles = useThemedStyles(createStyles)
  // A raised card casts its shadow from an unclipped shell and clips rows in an inner layer.
  if (raised) return <View style={[styles.groupCardRaised, style]}><View style={styles.groupCardClip}>{children}</View></View>
  return <View style={[styles.groupCard, style]}>{children}</View>
}

/**
 * One row of a `GroupCard`: leading line icon, label, optional trailing value
 * or accessory and a chevron when pressable. Rows after the first draw an
 * inset separator aligned with the label by default.
 */
export function GroupRow({ icon: Icon, iconSpace = false, label, detail, value, accessory, onPress, first = false, danger = false, chevron, selected = false, sidebar = false, accessibilityLabel, disabled = false }: {
  /** Compact navigation row with a spoken summary and persistent selection. */
  sidebar?: boolean
  icon?: ComponentType<{ size?: number; color?: string; strokeWidth?: number }>
  /** Keep the icon column empty so the label lines up with iconed sibling rows. */
  iconSpace?: boolean
  label: string
  detail?: string
  value?: string
  accessory?: ReactNode
  onPress?: () => void
  first?: boolean
  danger?: boolean
  chevron?: boolean
  selected?: boolean
  accessibilityLabel?: string
  disabled?: boolean
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const settingsLayout = useContext(SettingsLayoutContext)
  const fullWidthDivider = settingsLayout !== null
  const inSettingsDetail = settingsLayout === 'pane'
  const compact = inSettingsDetail || sidebar
  const highlighted = sidebar && selected
  const iconColor = danger ? colors.danger : highlighted ? colors.primary : colors.ink
  const showChevron = chevron ?? (onPress !== undefined && accessory === undefined)
  const content = ({ pressed }: { pressed: boolean }) => (
    <View style={[
      styles.groupRow,
      compact && styles.compactRow,
      !first && fullWidthDivider && styles.groupRowDivider,
      sidebar && styles.sidebarRow,
      highlighted && styles.sidebarRowSelected,
      pressed && styles.groupRowPressed,
    ]}>
      {Icon !== undefined
        ? <View style={styles.groupRowIcon}><Icon size={21} color={iconColor} strokeWidth={highlighted ? 2.2 : 1.8} /></View>
        : iconSpace && <View style={styles.groupRowIcon} />}
      <View style={[styles.groupRowBody, compact && styles.compactRow, !first && !fullWidthDivider && styles.groupRowDivider]}>
        <View style={styles.groupRowCopy}>
          <Text style={[styles.groupRowLabel, danger && { color: colors.danger }, selected && { fontWeight: '600' }, highlighted && styles.sidebarLabelSelected]} numberOfLines={sidebar ? undefined : inSettingsDetail ? 2 : 1}>{label}</Text>
          {detail !== undefined && <Text style={styles.groupRowDetail} numberOfLines={3}>{detail}</Text>}
        </View>
        {!sidebar && value !== undefined && <Text style={[styles.groupRowValue, inSettingsDetail && styles.detailValue]} numberOfLines={inSettingsDetail ? 2 : 1}>{value}</Text>}
        {accessory}
        {showChevron && <ChevronRight size={19} color={colors.subtle} />}
      </View>
    </View>
  )
  if (onPress === undefined) return content({ pressed: false })
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityValue={sidebar && value ? { text: value } : undefined}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={disabled ? styles.disabled : undefined}
    >
      {({ pressed }) => content({ pressed })}
    </Pressable>
  )
}

function statusBadgeStyles(colors: ThemeColors) {
  return {
    online: { label: zhCN.status.online, background: colors.successSoft, foreground: colors.success },
    offline: { label: zhCN.status.offline, background: colors.surfaceStrong, foreground: colors.muted },
    lan: { label: zhCN.status.lan, background: colors.successSoft, foreground: colors.success },
    relay: { label: zhCN.status.relay, background: colors.warningSoft, foreground: colors.warning },
    p2p: { label: zhCN.status.p2p, background: colors.surfaceStrong, foreground: colors.muted },
    turn: { label: zhCN.status.turn, background: colors.warningSoft, foreground: colors.warning },
    waiting: { label: zhCN.status.waiting, background: colors.warningSoft, foreground: colors.warning },
    running: { label: zhCN.status.running, background: colors.surfaceStrong, foreground: colors.muted },
  } as const
}

function createStyles(colors: ThemeColors) {
  const raisedLight = colors.card === colors.cardOpaque
  const highContrast = colors.outlineWidth > 0
  const boundaryWidth = highContrast ? colors.outlineWidth : StyleSheet.hairlineWidth
  const boundaryColor = highContrast ? colors.outline : colors.separator
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    screenContent: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xxxl },
    topBar: { minHeight: 60, paddingHorizontal: spacing.md, paddingVertical: spacing.xs, flexDirection: 'row', alignItems: 'center', backgroundColor: colors.background },
    frameContent: { flex: 1 },
    frameHeader: { position: 'absolute', top: 0, left: 0, right: 0, zIndex: 10 },
    topBarBlurred: { backgroundColor: 'transparent', borderBottomWidth: 0 },
    topBarWithSubtitle: { minHeight: 68, paddingVertical: spacing.sm },
    topBarSide: { minWidth: 44, flexDirection: 'row', alignItems: 'center' },
    // Floating chip: a white disc for one control, a capsule for several.
    floatingChip: { minWidth: 44, height: FLOATING_CHIP_HEIGHT, ...continuousRadius(radius.pill), backgroundColor: colors.elevated, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', borderWidth: boundaryWidth, borderColor: boundaryColor, ...floatingShadow(colors) },
    topBarTrailing: { justifyContent: 'flex-end' },
    topBarActions: { paddingHorizontal: 2, gap: 0 },
    topBarTitles: { flex: 1, minWidth: 0, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.xs, gap: 1 },
    topBarTitlesCompact: { gap: 2 },
    topBarTitlesLeft: { alignItems: 'flex-start', paddingLeft: spacing.sm, paddingRight: spacing.xs },
    topBarTitlesBetween: { alignItems: 'center', paddingHorizontal: spacing.sm },
    topBarTitle: {
      ...type.heading,
      fontSize: 17,
      lineHeight: 22,
      textAlign: 'center',
      color: colors.ink,
      fontWeight: '700',
      letterSpacing: -0.2,
    },
    topBarTitleCompact: { fontSize: 15.5, lineHeight: 20 },
    topBarTitleLeft: { textAlign: 'left' },
    topBarTitleLink: { flexShrink: 1 },
    topBarTitleRow: { alignSelf: 'stretch', minHeight: 48, maxWidth: '100%', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingHorizontal: spacing.xs, borderRadius: radius.pill },
    topBarTitleRowCompact: { alignSelf: 'flex-start', maxWidth: '100%', flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-start', gap: 6, borderRadius: radius.sm },
    topBarTitleRowBetween: { alignSelf: 'center', justifyContent: 'center' },
    topBarTitleRowCompactSingle: { minHeight: 40 },
    topBarSubtitleRow: { maxWidth: '100%', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 1, paddingHorizontal: spacing.xs, borderRadius: radius.pill },
    topBarSubtitleRowCompact: { alignSelf: 'flex-start', maxWidth: '100%', flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-start', gap: 3, borderRadius: radius.sm },
    topBarSubtitleRowBetween: { alignSelf: 'center', justifyContent: 'center', paddingLeft: 13 },
    topBarSubtitle: { ...type.caption, color: colors.muted, textAlign: 'center', flexShrink: 1 },
    topBarSubtitleCompact: { fontSize: 12, lineHeight: 16 },
    topBarSubtitleLeft: { textAlign: 'left' },
    iconButton: { width: 48, height: 48, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
    iconButtonDense: { width: 40, height: 40 },
    iconButtonInChip: { width: 40, height: 40 },
    iconButtonLarge: { width: 56, height: 56 },
    iconButtonRound: { backgroundColor: colors.elevated, borderWidth: boundaryWidth, borderColor: boundaryColor, ...floatingShadow(colors) },
    iconButtonPressed: { backgroundColor: colors.surfaceStrong },
    iconButtonFilled: { backgroundColor: colors.primary },
    iconButtonFilledPressed: { backgroundColor: colors.primaryPressed },
    button: { minHeight: 50, paddingHorizontal: spacing.xl, ...continuousRadius(radius.pill), flexDirection: 'row', gap: spacing.xs, alignItems: 'center', justifyContent: 'center', borderWidth: 0, overflow: 'hidden' },
    buttonPrimary: { backgroundColor: colors.primary },
    buttonTinted: { backgroundColor: colors.primarySoft, borderWidth: colors.outlineWidth, borderColor: colors.outline },
    buttonSecondary: { backgroundColor: colors.surfaceStrong, borderWidth: colors.outlineWidth, borderColor: colors.outline },
    buttonDanger: { backgroundColor: colors.dangerSoft, borderWidth: 1, borderColor: colors.dangerBorder ?? hexToRgba(colors.danger, 0.65) },
    buttonQuiet: { backgroundColor: 'transparent' },
    buttonInverse: { backgroundColor: colors.inverse },
    buttonPressed: { opacity: 0.82 },
    buttonPressedHighContrast: { opacity: 0.92, borderWidth: colors.outlineWidth, borderColor: colors.outline },
    buttonText: { ...type.bodyStrong, color: colors.ink },
    hiddenLabel: { opacity: 0 },
    loadingLabel: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.sm },
    buttonTextOnColor: { color: colors.white },
    disabled: { opacity: highContrast ? 0.8 : 0.52 },
    // High-contrast disabled state: opaque token surface + dimmed text instead
    // of an opacity wash, which would undo the contrast the theme just added.
    buttonDisabledHighContrast: { backgroundColor: colors.surfaceStrong, borderWidth: colors.outlineWidth, borderColor: colors.outline },
    field: { gap: 7 },
    fieldLabel: { ...type.smallStrong, color: colors.ink },
    input: { minHeight: 52, ...continuousRadius(radius.lg), borderWidth: highContrast ? 2 : 1, borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border, paddingHorizontal: spacing.md, backgroundColor: colors.surface, ...type.body, color: colors.ink },
    inputFocused: { borderColor: colors.focusRing ?? colors.primary },
    inputMultiline: { minHeight: 104, paddingTop: spacing.sm, textAlignVertical: 'top' },
    inputError: { borderColor: colors.danger },
    fieldHint: { ...type.small, color: colors.muted },
    fieldError: { ...type.small, color: colors.danger },
    badge: { height: 28, paddingHorizontal: 10, borderRadius: radius.pill, flexDirection: 'row', alignItems: 'center', gap: 6 },
    badgeDot: { width: 7, height: 7, borderRadius: radius.pill },
    badgeText: { ...type.caption },
    errorBanner: {
      ...continuousRadius(radius.lg),
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      backgroundColor: colors.dangerSoft,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.dangerBorder ?? colors.danger,
    },
    errorBannerInline: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    errorBannerContent: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing.xs,
    },
    errorBannerContentInline: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    errorBannerIconTop: {
      marginTop: 1,
      flexShrink: 0,
    },
    errorBannerText: { ...type.small, lineHeight: 20, color: colors.ink, flex: 1, minWidth: 0 },
    errorBannerActions: {
      flexDirection: 'row',
      justifyContent: 'flex-end',
      alignItems: 'center',
      gap: spacing.xs,
      marginTop: spacing.sm,
    },
    errorActionButton: {
      minHeight: 32,
      paddingHorizontal: spacing.md,
      borderRadius: radius.pill,
      flexShrink: 0,
      alignItems: 'center',
      justifyContent: 'center',
    },
    errorActionButtonCompact: {
      minHeight: 30,
      paddingHorizontal: spacing.sm,
    },
    errorRetryButton: {
      backgroundColor: colors.surface,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.dangerBorder ?? colors.danger,
    },
    errorDismissButton: {
      paddingHorizontal: spacing.sm,
    },
    errorRetryText: { ...type.smallStrong, color: colors.danger },
    errorDismissText: { ...type.smallStrong, color: colors.muted },
    emptyState: { paddingVertical: 56, alignItems: 'center', paddingHorizontal: spacing.xl },
    emptyIcon: { width: 56, height: 56, borderRadius: radius.xl, backgroundColor: colors.surfaceStrong, alignItems: 'center', justifyContent: 'center', marginBottom: spacing.md },
    emptyTitle: { ...type.heading, color: colors.ink, textAlign: 'center' },
    emptyBody: { ...type.body, color: colors.muted, textAlign: 'center', marginTop: spacing.xs, maxWidth: 320 },
    emptyAction: { marginTop: spacing.xl, alignSelf: 'stretch' },
    compactSectionTitleRow: { minHeight: 26, marginTop: spacing.md },
    shortSectionTitleRow: { marginTop: spacing.sm },
    compactRow: { minHeight: 52 },
    // Keep an explicit background for Android redraws. The card and dividers own the borders.
    sidebarRow: { backgroundColor: colors.card },
    sidebarRowSelected: { backgroundColor: colors.primarySoft },
    sidebarLabelSelected: { color: colors.primary },
    detailValue: { textAlign: 'right' },
    sectionTitleRow: { minHeight: 36, marginTop: spacing.xl, marginBottom: spacing.xs, paddingLeft: spacing.md, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
    sectionTitle: { ...type.small, fontSize: 15, lineHeight: 20, fontWeight: '600', color: colors.muted },
    sectionFooter: { ...type.caption, fontSize: 13, lineHeight: 18, color: colors.muted, marginTop: spacing.xs, paddingHorizontal: spacing.md },
    keyValue: { paddingVertical: spacing.sm, flexDirection: 'row', gap: spacing.md, borderBottomWidth: boundaryWidth, borderBottomColor: boundaryColor },
    keyLabel: { ...type.small, color: colors.muted, maxWidth: '40%' },
    keyValueText: { ...type.smallStrong, color: colors.ink, flex: 1, textAlign: 'right' },
    keyValueLinkTarget: { flex: 1 },
    keyValueLink: { color: colors.primary },
    keyValueLinkPressed: { opacity: colors.outlineWidth > 0 ? 0.92 : 0.65 },
    mono: { fontFamily: monoFontFamily, fontWeight: '500' },
    groupCard: { ...continuousRadius(radius.xl), backgroundColor: colors.card, borderWidth: boundaryWidth, borderColor: boundaryColor, overflow: 'hidden' },
    groupCardRaised: { ...continuousRadius(radius.xl), backgroundColor: colors.cardOpaque, borderWidth: boundaryWidth, borderColor: boundaryColor, ...(raisedLight ? elevationStyle(colors, 1) : elevationStyle(colors, 0)) },
    groupCardClip: { ...continuousRadius(radius.xl), overflow: 'hidden' },
    groupRow: { minHeight: 58, paddingLeft: spacing.md, flexDirection: 'row', alignItems: 'center' },
    groupRowPressed: { backgroundColor: colors.surfaceStrong },
    groupRowIcon: { width: 28, marginRight: spacing.sm, alignItems: 'center', justifyContent: 'center' },
    groupRowBody: { flex: 1, minWidth: 0, minHeight: 58, paddingRight: spacing.md, paddingVertical: spacing.sm, flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    groupRowDivider: { borderTopWidth: boundaryWidth, borderTopColor: highContrast ? colors.outline : colors.border },
    groupRowCopy: { flex: 1, minWidth: 0, gap: 2 },
    groupRowLabel: { ...type.body, fontSize: 16, color: colors.ink },
    groupRowDetail: { ...type.small, fontSize: 13, lineHeight: 18, color: colors.muted },
    groupRowValue: { ...type.small, fontSize: 15, color: colors.muted, maxWidth: '45%' },
  })
}
