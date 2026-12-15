import type { ColorScheme } from '../ui/theme'

/** Theme payload the PDF viewer receives; the legacy string form means normal contrast. */
export interface PdfThemeSelection {
  scheme: ColorScheme
  highContrast: boolean
}

/**
 * Normalizes both bridge forms so old string callers stay valid while new callers can
 * add high contrast. Anything malformed falls back to the historical light default.
 */
export function normalizePdfTheme(theme: unknown): PdfThemeSelection {
  if (theme === 'light' || theme === 'dark') return { scheme: theme, highContrast: false }
  if (typeof theme === 'object' && theme !== null) {
    const candidate = theme as { scheme?: unknown; highContrast?: unknown }
    return {
      scheme: candidate.scheme === 'dark' ? 'dark' : 'light',
      highContrast: candidate.highContrast === true,
    }
  }
  return { scheme: 'light', highContrast: false }
}

export function pdfThemeMessage(scheme: ColorScheme, highContrast: boolean): string {
  return JSON.stringify(normalizePdfTheme({ scheme, highContrast }))
}

export function pdfThemeScript(scheme: ColorScheme, highContrast: boolean): string {
  return `window.setPdfTheme(${pdfThemeMessage(scheme, highContrast)});`
}
