import { expect, it } from 'vitest'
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
