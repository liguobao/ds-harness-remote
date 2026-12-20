import type { ReactNode } from 'react'
import { Pressable, Text, type StyleProp, type TextStyle, type ViewStyle } from 'react-native'

export interface MenuActionRowProps {
  label: string
  accessibilityLabel?: string
  icon?: ReactNode
  trailing?: ReactNode
  danger?: boolean
  selected?: boolean
  /** Logical disabled state (disables interaction and applies `disabledStyle`). */
  disabled?: boolean
  /** When false, disables interaction without applying `disabledStyle` (e.g. while dismissing). */
  interactive?: boolean
  onPress: () => void
  style?: StyleProp<ViewStyle>
  selectedStyle?: StyleProp<ViewStyle>
  pressedStyle?: StyleProp<ViewStyle>
  disabledStyle?: StyleProp<ViewStyle>
  labelStyle?: StyleProp<TextStyle>
  dangerLabelStyle?: StyleProp<TextStyle>
  numberOfLines?: number
  ellipsizeMode?: 'head' | 'middle' | 'tail' | 'clip'
}

/**
 * Shared menu action row `<Pressable accessibilityRole="menuitem">` with
 * consistent disabled, pressed, danger, and selected accessibility semantics.
 */
export function MenuActionRow({
  label,
  accessibilityLabel,
  icon,
  trailing,
  danger = false,
  selected,
  disabled = false,
  interactive = true,
  onPress,
  style,
  selectedStyle,
  pressedStyle,
  disabledStyle,
  labelStyle,
  dangerLabelStyle,
  numberOfLines,
  ellipsizeMode,
}: MenuActionRowProps) {
  const pressableDisabled = disabled || !interactive
  const accessibilityState =
    selected === undefined
      ? { disabled: pressableDisabled }
      : { disabled: pressableDisabled, selected }

  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={accessibilityState}
      disabled={pressableDisabled}
      onPress={onPress}
      style={({ pressed }) => [
        style,
        selected && selectedStyle,
        pressed && !pressableDisabled && pressedStyle,
        disabled && disabledStyle,
      ]}
    >
      {icon}
      <Text
        numberOfLines={numberOfLines}
        ellipsizeMode={ellipsizeMode}
        style={[labelStyle, danger && dangerLabelStyle]}
      >
        {label}
      </Text>
      {trailing}
    </Pressable>
  )
}
