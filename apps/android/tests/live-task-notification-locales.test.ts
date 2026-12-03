// Validates the Android notification string resources and strings.xml writer
// exported by the real plugins/with-remote-foreground-service.js config plugin.
//
// The shared live-task logic (backendBadge, pickActiveLiveTask, and
// foregroundService fallbacks) is tested in
// packages/app-core/tests/live-task-notification.test.ts.
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

type LocaleResourceMap = Record<string, Record<string, string>>

interface ForegroundServicePlugin {
  stringLocales: LocaleResourceMap
  writeStringResources: (resDir: string, locales?: LocaleResourceMap) => void
}

interface ParsedXmlStringNode {
  _?: string
  $?: { name?: string }
}

interface ParsedStringsXml {
  resources?: {
    string?: ParsedXmlStringNode[] | ParsedXmlStringNode
  }
}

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

function loadForegroundServicePlugin(): ForegroundServicePlugin {
  const pluginPath = path.resolve(__dirname, '../plugins/with-remote-foreground-service.js')
  const source = fs.readFileSync(pluginPath, 'utf8')
  const wrapped = `(function (exports, require, module, __filename, __dirname) {\n${source}\n})`
  const fn = vm.runInThisContext(wrapped, { filename: pluginPath }) as (
    exports: Record<string, unknown>,
    require: NodeRequire,
    module: { exports: unknown },
    filename: string,
    dirname: string,
  ) => void
  const mod: { exports: Record<string, unknown> } = { exports: {} }
  const pluginRequire = createRequire(pluginPath)
  fn(mod.exports, pluginRequire, mod, pluginPath, path.dirname(pluginPath))
  return mod.exports as unknown as ForegroundServicePlugin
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
    const { stringLocales } = loadForegroundServicePlugin()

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
    const { stringLocales } = loadForegroundServicePlugin()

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
    const { stringLocales } = loadForegroundServicePlugin()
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

  it('writes valid, idempotent strings.xml files via writeStringResources and preserves existing entries', async () => {
    const plugin = loadForegroundServicePlugin()
    const req = createRequire(import.meta.url)
    const { XML } = req('@expo/config-plugins') as {
      XML: { parseXMLAsync: (xml: string) => Promise<ParsedStringsXml> }
    }
    const tmpResDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-android-strings-'))

    try {
      const defaultValuesDir = path.join(tmpResDir, 'values')
      fs.mkdirSync(defaultValuesDir, { recursive: true })
      fs.writeFileSync(
        path.join(defaultValuesDir, 'strings.xml'),
        '<resources>\n  <string name="app_name">DSH Remote</string>\n  <string name="live_task_status_running">Stale</string>\n</resources>\n',
        'utf8',
      )

      plugin.writeStringResources(tmpResDir)
      // Second pass must remain idempotent without duplicating string nodes.
      plugin.writeStringResources(tmpResDir)

      for (const locale of EXPECTED_LOCALES) {
        const xmlPath = path.join(tmpResDir, locale, 'strings.xml')
        expect(fs.existsSync(xmlPath), `missing generated ${locale}/strings.xml`).toBe(true)
        const parsed = await XML.parseXMLAsync(fs.readFileSync(xmlPath, 'utf8'))
        const rawNodes = parsed.resources?.string ?? []
        const nodes = Array.isArray(rawNodes) ? rawNodes : [rawNodes]

        const seen = new Map<string, number>()
        const byName = new Map<string, string>()
        for (const node of nodes) {
          const name = node.$?.name
          expect(name).toBeTruthy()
          if (!name) continue
          seen.set(name, (seen.get(name) ?? 0) + 1)
          byName.set(name, node._ ?? '')
        }

        const expectedMap = plugin.stringLocales[locale]
        expect(expectedMap).toBeDefined()
        if (!expectedMap) continue

        for (const key of REQUIRED_KEYS) {
          expect(seen.get(key), `duplicate or missing ${key} in ${locale}`).toBe(1)
          expect(byName.get(key), `value mismatch for ${key} in ${locale}`).toBe(expectedMap[key])
        }

        if (locale === 'values') {
          expect(seen.get('app_name')).toBe(1)
          expect(byName.get('app_name')).toBe('DSH Remote')
        }
      }
    } finally {
      fs.rmSync(tmpResDir, { recursive: true, force: true })
    }
  })
})
