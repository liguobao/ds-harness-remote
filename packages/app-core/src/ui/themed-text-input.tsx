import { useState } from 'react'
import { TextInput, type TextInputProps } from 'react-native'
import { useTheme } from './theme-context'

type InputFocusOptions = Pick<TextInputProps, 'onFocus' | 'onBlur' | 'cursorColor'> & { invalid?: boolean }

/** Put the focus ring on the whole control when the input shares a frame with actions. */
export function useInputFocus({ onFocus, onBlur, invalid, cursorColor }: InputFocusOptions = {}) {
  const { colors, highContrast } = useTheme()
  const [focused, setFocused] = useState(false)
  // Reserve the same width on blur so wrapping and IME layout stay stable.
  const focusColor = colors.focusRing ?? colors.primary
  const frameStyle = highContrast
    ? { borderWidth: 2, borderColor: invalid ? colors.danger : focused ? focusColor : colors.border }
    : invalid ? { borderColor: colors.danger } : undefined
  const inputProps: Pick<TextInputProps, 'onFocus' | 'onBlur' | 'selectionColor' | 'cursorColor'> = {
    selectionColor: colors.selectionBg,
    cursorColor: highContrast ? focusColor : cursorColor,
    onFocus: event => {
      setFocused(true)
      onFocus?.(event)
    },
    onBlur: event => {
      setFocused(false)
      onBlur?.(event)
    },
  }
  return { frameStyle, inputProps }
}

export function ThemedTextInput({ style, onFocus, onBlur, invalid, cursorColor, ...props }: TextInputProps & InputFocusOptions) {
  const { frameStyle, inputProps } = useInputFocus({ onFocus, onBlur, invalid, cursorColor })
  return <TextInput {...inputProps} {...props} style={[style, frameStyle]} />
}
