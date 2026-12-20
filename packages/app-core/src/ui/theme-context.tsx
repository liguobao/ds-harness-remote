import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react'
import { useColorScheme } from 'react-native'
import * as SystemUI from 'expo-system-ui'
import { useAppStore } from '../state/store'
import {
  DEFAULT_CHAT_APPEARANCE,
  resolveColorScheme,
  resolveHighContrast,
  resolveThemeColors,
  resolveThemePaletteId,
  type ChatAppearance,
  type ColorScheme,
  type ThemeColors,
  type ThemePaletteId,
} from './theme'
import { useSystemHighContrast } from './use-system-high-contrast'

export interface Theme {
  colors: ThemeColors
  scheme: ColorScheme
  paletteId: ThemePaletteId
  appearance: ChatAppearance
  highContrast: boolean
  /** False until the first OS high-contrast query lands; the splash gate waits on it for `system`. */
  systemHighContrastResolved?: boolean
}

const ThemeContext = createContext<Theme>({
  colors: resolveThemeColors('light', DEFAULT_CHAT_APPEARANCE.accent),
  scheme: 'light',
  paletteId: DEFAULT_CHAT_APPEARANCE.accent,
  appearance: DEFAULT_CHAT_APPEARANCE,
  highContrast: false,
  systemHighContrastResolved: true,
})

export function ThemeProvider({ children }: { children: ReactNode }) {
  const themePreference = useAppStore(state => state.themePreference)
  const appearance = useAppStore(state => state.chatAppearance)
  const highContrastPreference = useAppStore(state => state.highContrastPreference)
  const { enabled: systemHighContrast, resolved: systemHighContrastResolved } = useSystemHighContrast()
  const highContrast = resolveHighContrast(highContrastPreference, systemHighContrast)
  const systemScheme = useColorScheme()
  const scheme = resolveColorScheme(themePreference, systemScheme === 'dark' ? 'dark' : systemScheme === 'light' ? 'light' : undefined)
  const value = useMemo<Theme>(() => {
    const paletteId = resolveThemePaletteId(appearance.accent)
    return {
      colors: resolveThemeColors(scheme, paletteId, highContrast),
      scheme,
      paletteId,
      appearance,
      highContrast,
      systemHighContrastResolved,
    }
  }, [scheme, appearance, highContrast, systemHighContrastResolved])

  useEffect(() => {
    if (typeof SystemUI?.setBackgroundColorAsync === 'function') {
      void SystemUI.setBackgroundColorAsync(value.colors.background).catch(() => {})
    }
  }, [value.colors.background])

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useTheme(): Theme {
  return useContext(ThemeContext)
}

export type { ChatAppearance, ThemeColors } from './theme'
