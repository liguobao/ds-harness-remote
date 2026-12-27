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

it('resolves Portuguese system locales and keeps both catalogs in sync across preference changes', () => {
  expect(isLanguagePreference('pt-BR')).toBe(true)
  expect(applyLanguagePreference('system', ['pt-BR'])).toBe('pt-BR')
  expect(updateSystemLocales(['pt-PT'])).toBe('pt-BR')
  expect(updateSystemLocales(['pt'])).toBe('pt-BR')
  expect(updateSystemLocales(['en-US', 'pt-BR'])).toBe('en-US')
  expect(applyLanguagePreference('pt-BR', ['en-US'])).toBe('pt-BR')
  expect(updateSystemLocales(['fr-FR'])).toBe('pt-BR')
  expect(getActiveLanguage()).toBe('pt-BR')
  expect(strings).toBe(messageCatalogs['pt-BR'])
  expect(strings.time.locale).toBe('pt-BR')
  expect(remoteHostVisibilityStrings).toBe(remoteHostVisibilityCatalogs['pt-BR'])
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
