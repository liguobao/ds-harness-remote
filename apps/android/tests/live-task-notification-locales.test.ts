// Validates the Android notification string resources loaded from
// plugins/remote-foreground-service-locales.json and written into native
// strings.xml by plugins/with-remote-foreground-service.js.
//
// The shared live-task logic (backendBadge, pickActiveLiveTask, and
// foregroundService fallbacks) is tested in
// packages/app-core/tests/live-task-notification.test.ts.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

type LocaleResourceMap = Record<string, Record<string, string>>

const EXPECTED_LOCALES = [
  'values',
  'values-zh',
  'values-zh-rCN',
  'values-zh-rTW',
  'values-zh-rHK',
  'values-ja',
  'values-es',
  'values-fr',
  'values-de',
  'values-ru',
  'values-uk',
] as const

const INTEGER_FORMAT_KEYS = [
  'live_task_time_minutes_ago',
  'live_task_time_hours_ago',
  'live_task_time_days_ago',
] as const

const STRING_FORMAT_KEYS = ['remote_status_connected_named'] as const

const NO_FORMAT_KEYS = [
  'ask_agent_process_text',
  'live_task_time_just_now',
  'remote_status_connected',
  'remote_status_reconnecting',
  'remote_status_connecting',
  'live_task_status_running',
  'live_task_status_waiting',
] as const

const REQUIRED_KEYS = [
  ...NO_FORMAT_KEYS,
  ...INTEGER_FORMAT_KEYS,
  ...STRING_FORMAT_KEYS,
] as const

function loadLocales(): LocaleResourceMap {
  const filePath = path.resolve(__dirname, '../plugins/remote-foreground-service-locales.json')
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as LocaleResourceMap
}

function extractFormatSpecifiers(value: string): string[] {
  return value.match(/%(?!%)(?:\d+\$)?[a-zA-Z]/g) ?? []
}

function hasStrayPercent(value: string): boolean {
  const withoutValid = value.replaceAll('%%', '').replace(/%(?:\d+\$)?[a-zA-Z]/g, '')
  return withoutValid.includes('%')
}

describe('live task notification locale resources', () => {
  it('defines all required string resources for every supported Android locale folder', () => {
    const stringLocales = loadLocales()

    expect(Object.keys(stringLocales).sort()).toEqual([...EXPECTED_LOCALES].sort())

    for (const locale of EXPECTED_LOCALES) {
      const localeMap = stringLocales[locale]
      expect(localeMap, `missing locale ${locale}`).toBeDefined()
      if (!localeMap) continue
      expect(Object.keys(localeMap).sort()).toEqual([...REQUIRED_KEYS].sort())
      for (const key of REQUIRED_KEYS) {
        const val = localeMap[key]
        expect(val, `missing ${key} in ${locale}`).toBeDefined()
        expect(typeof val).toBe('string')
        expect(val?.trim().length).toBeGreaterThan(0)
      }
    }
  })

  it('uses exact format specifiers matching RemoteForegroundService.kt getString calls', () => {
    const stringLocales = loadLocales()

    for (const [locale, stringsMap] of Object.entries(stringLocales)) {
      for (const key of INTEGER_FORMAT_KEYS) {
        const val = stringsMap[key] ?? ''
        expect(hasStrayPercent(val), `stray % in ${locale}.${key}: ${val}`).toBe(false)
        const specs = extractFormatSpecifiers(val)
        expect(specs, `unexpected specifiers in ${locale}.${key}: ${val}`).toHaveLength(1)
        expect(specs[0], `invalid integer specifier in ${locale}.${key}: ${val}`).toMatch(/^%(?:1\$)?d$/)
      }

      for (const key of STRING_FORMAT_KEYS) {
        const val = stringsMap[key] ?? ''
        expect(hasStrayPercent(val), `stray % in ${locale}.${key}: ${val}`).toBe(false)
        const specs = extractFormatSpecifiers(val)
        expect(specs, `unexpected specifiers in ${locale}.${key}: ${val}`).toHaveLength(1)
        expect(specs[0], `invalid string specifier in ${locale}.${key}: ${val}`).toMatch(/^%(?:1\$)?s$/)
      }

      for (const key of NO_FORMAT_KEYS) {
        const val = stringsMap[key] ?? ''
        expect(hasStrayPercent(val), `stray % in ${locale}.${key}: ${val}`).toBe(false)
        expect(extractFormatSpecifiers(val), `unexpected specifier in ${locale}.${key}: ${val}`).toEqual([])
      }
    }
  })

  it('ensures Android strings.xml escaping safety across all entries', () => {
    const stringLocales = loadLocales()
    const unescapedAmp = /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[\da-fA-F]+;)/

    for (const [locale, stringsMap] of Object.entries(stringLocales)) {
      for (const [key, value] of Object.entries(stringsMap)) {
        expect(value, `raw < or > in ${locale}.${key}`).not.toMatch(/[<>]/)
        expect(value, `unescaped & in ${locale}.${key}`).not.toMatch(unescapedAmp)

        if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
          const inner = value.slice(1, -1)
          expect(inner, `unescaped " inside quoted ${locale}.${key}`).not.toMatch(/(?<!\\)"/)
        } else {
          expect(value, `unescaped ' in ${locale}.${key}`).not.toMatch(/(?<!\\)'/)
          expect(value, `unescaped " in ${locale}.${key}`).not.toMatch(/(?<!\\)"/)
        }
      }
    }
  })
})
