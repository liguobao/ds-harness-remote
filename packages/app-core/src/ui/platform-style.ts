import { Platform, type TextStyle, type ViewStyle } from 'react-native'

function getPlatform(): typeof Platform | undefined {
  try {
    return Platform
  } catch {
    return undefined
  }
}

// Android must not rely on the generic `monospace` family: some vendor skins
// (ColorOS) replace every Java-side Typeface with the theme font, so code blocks
// silently render proportional (see upstream issue #741). Bundled JetBrains Mono
// is copied into native assets by apps/android/plugins/with-markdown-link-font.js.
export const monoFontFamily: string = (() => {
  const platform = getPlatform()
  return typeof platform?.select === 'function'
    ? platform.select({ ios: 'Menlo', android: 'JetBrainsMono', default: 'monospace' })
    : 'monospace'
})()

export const tabularNumsStyle: Pick<TextStyle, 'fontVariant'> = {
  fontVariant: ['tabular-nums'],
}

export function continuousRadius(borderRadius: number): Pick<ViewStyle, 'borderRadius' | 'borderCurve'> {
  return getPlatform()?.OS === 'ios'
    ? { borderRadius, borderCurve: 'continuous' }
    : { borderRadius }
}

export function continuousTopRadius(
  borderRadius: number,
): Pick<ViewStyle, 'borderTopLeftRadius' | 'borderTopRightRadius' | 'borderCurve'> {
  return getPlatform()?.OS === 'ios'
    ? { borderTopLeftRadius: borderRadius, borderTopRightRadius: borderRadius, borderCurve: 'continuous' }
    : { borderTopLeftRadius: borderRadius, borderTopRightRadius: borderRadius }
}

export function elevationStyle(colors: { shadow: string }, level: 0 | 1 | 2 | 3): ViewStyle {
  switch (level) {
    case 0:
      return { elevation: 0, shadowOpacity: 0 }
    case 1:
      return {
        shadowColor: colors.shadow,
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.06,
        shadowRadius: 4,
        elevation: 1,
      }
    case 2:
      return {
        shadowColor: colors.shadow,
        shadowOffset: { width: 0, height: 3 },
        shadowOpacity: 0.09,
        shadowRadius: 10,
        elevation: 3,
      }
    case 3:
      return {
        shadowColor: colors.shadow,
        shadowOffset: { width: 0, height: 8 },
        shadowOpacity: 0.14,
        shadowRadius: 20,
        elevation: 8,
      }
  }
}
