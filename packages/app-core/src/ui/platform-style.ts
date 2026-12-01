import { Platform, type PressableAndroidRippleConfig, type TextStyle, type ViewStyle } from 'react-native'
import { hexToRgba, surfaceShadow } from './theme'

function getPlatform(): typeof Platform | undefined {
  try {
    return Platform
  } catch {
    return undefined
  }
}

export const monoFontFamily: string = (() => {
  const platform = getPlatform()
  return typeof platform?.select === 'function'
    ? platform.select({ ios: 'Menlo', default: 'monospace' })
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

export function elevationStyle(colors: { shadow: string }, level: 0 | 1 | 2 | 3): ViewStyle {
  return surfaceShadow(colors, level)
}

export function androidRipple(
  colors: { ink: string },
  borderless = false,
): PressableAndroidRippleConfig | undefined {
  if (getPlatform()?.OS !== 'android') return undefined
  return {
    color: hexToRgba(colors.ink, 0.11),
    borderless,
  }
}
