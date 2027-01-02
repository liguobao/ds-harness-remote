import { expect, it } from 'vitest'
import ukUA from '../src/locales/uk-UA'
import {
  applyLanguagePreference,
  getActiveLanguage,
  isLanguagePreference,
  messageCatalogs,
  remoteHostVisibilityCatalogs,
  remoteHostVisibilityStrings,
  strings,
  updateSystemLocales,
} from '../src/locales/i18n'

it.each([
  { locale: 'pt-BR', variant: 'pt-PT', base: 'pt' },
  { locale: 'vi-VN', variant: 'vi_VN', base: 'vi' },
] as const)('resolves $locale and keeps both catalogs in sync across preference changes', ({ locale, variant, base }) => {
  expect(isLanguagePreference(locale)).toBe(true)
  expect(applyLanguagePreference('system', [locale])).toBe(locale)
  expect(updateSystemLocales([variant])).toBe(locale)
  expect(updateSystemLocales([base])).toBe(locale)
  expect(updateSystemLocales(['en-US', locale])).toBe('en-US')
  expect(applyLanguagePreference(locale, ['en-US'])).toBe(locale)
  expect(updateSystemLocales(['fr-FR'])).toBe(locale)
  expect(getActiveLanguage()).toBe(locale)
  expect(strings).toBe(messageCatalogs[locale])
  expect(strings.time.locale).toBe(locale)
  expect(remoteHostVisibilityStrings).toBe(remoteHostVisibilityCatalogs[locale])
  expect(applyLanguagePreference('system')).toBe('fr-FR')
  expect(strings).toBe(messageCatalogs['fr-FR'])
  expect(remoteHostVisibilityStrings).toBe(remoteHostVisibilityCatalogs['fr-FR'])
})

it('selects Ukrainian one, few and many forms including teen exceptions', () => {
  for (const format of [ukUA.chatProcess.toolCallCount, ukUA.chatProcess.failedCount]) {
    const form = (count: number) => format(count).replace(/^\d+\s+/, '')
    expect(new Set([form(1), form(2), form(5)]).size).toBe(3)
    expect(form(21)).toBe(form(1))
    expect(form(3)).toBe(form(2))
    expect(form(22)).toBe(form(2))
    expect(form(12)).toBe(form(5))
  }
})
