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

export function continuousRadius(borderRadius: number): ViewStyle {
  return getPlatform()?.OS === 'ios'
    ? { borderRadius, borderCurve: 'continuous' }
    : { borderRadius }
}

export function elevationStyle(colors: { shadow: string; outline?: string; outlineWidth?: number }, level: 0 | 1 | 2 | 3): ViewStyle {
  // In high contrast the flat canvas swallows shadows; draw the outline instead.
  const outline = (colors.outlineWidth ?? 0) > 0 && colors.outline !== undefined
    ? { borderWidth: colors.outlineWidth, borderColor: colors.outline }
    : {}
  switch (level) {
    case 0:
      return { elevation: 0, shadowOpacity: 0, ...outline }
    case 1:
      return {
        shadowColor: colors.shadow,
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.06,
        shadowRadius: 4,
        elevation: 1,
        ...outline,
      }
    case 2:
      return {
        shadowColor: colors.shadow,
        shadowOffset: { width: 0, height: 3 },
        shadowOpacity: 0.09,
        shadowRadius: 10,
        elevation: 3,
        ...outline,
      }
    case 3:
      return {
        shadowColor: colors.shadow,
        shadowOffset: { width: 0, height: 8 },
        shadowOpacity: 0.14,
        shadowRadius: 20,
        elevation: 8,
        ...outline,
      }
  }
}
