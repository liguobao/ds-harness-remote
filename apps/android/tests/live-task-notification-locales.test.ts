// Validates the Android notification string resources and strings.xml writer
// exported by plugins/remote-notification-strings.cjs (used by
// plugins/with-remote-foreground-service.js).
//
// The shared live-task logic (pickActiveLiveTask and foregroundService
// fallbacks) is tested in packages/app-core/tests/live-task-notification.test.ts.
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

type LocaleResourceMap = Record<string, Record<string, string>>

interface NotificationStringsModule {
  stringLocales: LocaleResourceMap
  writeStringResources: (resDir: string, locales?: LocaleResourceMap) => void
}

interface ParsedXmlStringNode {
  _?: string
  $?: Record<string, string> & { name?: string }
}

interface ParsedStringsXml {
  resources?: {
    string?: ParsedXmlStringNode[] | ParsedXmlStringNode
  }
}

const require = createRequire(import.meta.url)
const resources = require('../plugins/remote-notification-strings.cjs') as NotificationStringsModule
const { XML } = require('@expo/config-plugins') as {
  XML: { parseXMLAsync: (xml: string) => Promise<ParsedStringsXml> }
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
  'values-pt',
  'values-uk',
  'values-vi',
] as const

const INTEGER_FORMAT_KEYS = [
  'live_task_time_minutes_ago',
  'live_task_time_hours_ago',
  'live_task_time_days_ago',
] as const

const STRING_FORMAT_KEYS = ['remote_status_connected_named'] as const

const NO_FORMAT_KEYS = [
  'ask_agent_process_text',
  'expand_selection_action',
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

interface ParsedLocaleXml {
  strings: Record<string, string>
  rawStrings: Record<string, string>
  attributes: Record<string, Record<string, string>>
  rawXml: string
}

function extractFormatSpecifiers(value: string): string[] {
  return value.match(/%(?!%)(?:\d+\$)?[a-zA-Z]/g) ?? []
}

function hasStrayPercent(value: string): boolean {
  const withoutValid = value.replaceAll('%%', '').replace(/%(?:\d+\$)?[a-zA-Z]/g, '')
  return withoutValid.includes('%')
}

function extractRawXmlStrings(xml: string, locale: string): Record<string, string> {
  const unescapedAmp = /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[\da-fA-F]+;)/
  const rawStrings: Record<string, string> = {}
  for (const match of xml.matchAll(/<string\b[^>]*\bname="([^"]+)"[^>]*>(.*?)<\/string>/gs)) {
    const name = match[1] ?? ''
    const rawBody = match[2] ?? ''
    expect(rawBody, `raw < or > in ${locale}.${name}`).not.toMatch(/[<>]/)
    expect(rawBody, `unescaped & in ${locale}.${name}`).not.toMatch(unescapedAmp)
    rawStrings[name] = rawBody
  }
  return rawStrings
}

async function readParsedLocaleXml(resDir: string, locale: string): Promise<ParsedLocaleXml> {
  const xmlPath = path.join(resDir, locale, 'strings.xml')
  expect(fs.existsSync(xmlPath), `missing generated ${locale}/strings.xml`).toBe(true)
  const rawXml = fs.readFileSync(xmlPath, 'utf8')
  const rawStrings = extractRawXmlStrings(rawXml, locale)
  const parsed = await XML.parseXMLAsync(rawXml)
  const rawNodes = parsed.resources?.string ?? []
  const nodes = Array.isArray(rawNodes) ? rawNodes : [rawNodes]

  const seen = new Set<string>()
  const strings: Record<string, string> = {}
  const attributes: Record<string, Record<string, string>> = {}
  for (const node of nodes) {
    const name = node.$?.name
    expect(name, `missing string name attribute in ${locale}`).toBeTruthy()
    if (!name) continue
    expect(seen.has(name), `duplicate string name ${name} in ${locale}`).toBe(false)
    seen.add(name)
    strings[name] = node._ ?? ''
    attributes[name] = node.$ ?? {}
  }

  return { strings, rawStrings, attributes, rawXml }
}

describe('live task notification locale resources', () => {
  let generatedResDir = ''
  const parsedByLocale = new Map<string, ParsedLocaleXml>()

  beforeAll(async () => {
    generatedResDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-android-strings-'))
    resources.writeStringResources(generatedResDir)
    for (const locale of EXPECTED_LOCALES) {
      parsedByLocale.set(locale, await readParsedLocaleXml(generatedResDir, locale))
    }
  })

  afterAll(() => {
    if (generatedResDir) {
      fs.rmSync(generatedResDir, { recursive: true, force: true })
    }
  })

  it('writes valid strings.xml with every required key across all supported locales', () => {
    const writtenLocales = fs
      .readdirSync(generatedResDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith('values'))
      .map(entry => entry.name)
      .sort()
    expect(writtenLocales).toEqual([...EXPECTED_LOCALES].sort())

    for (const locale of EXPECTED_LOCALES) {
      const parsed = parsedByLocale.get(locale)
      expect(parsed, `missing parsed XML for ${locale}`).toBeDefined()
      if (!parsed) continue
      expect(Object.keys(parsed.strings).sort()).toEqual([...REQUIRED_KEYS].sort())

      const expectedMap = resources.stringLocales[locale]
      expect(expectedMap, `missing locale ${locale} in stringLocales`).toBeDefined()
      if (!expectedMap) continue

      for (const key of REQUIRED_KEYS) {
        const val = parsed.strings[key]
        expect(val, `missing ${key} in ${locale}`).toBeDefined()
        expect(val?.trim().length, `empty ${key} in ${locale}`).toBeGreaterThan(0)
        expect(val, `value mismatch for ${key} in ${locale}`).toBe(expectedMap[key])
      }
    }
  })

  it('uses exact format specifiers in generated XML matching RemoteForegroundService.kt getString calls', () => {
    for (const locale of EXPECTED_LOCALES) {
      const parsed = parsedByLocale.get(locale)
      expect(parsed).toBeDefined()
      if (!parsed) continue

      for (const key of INTEGER_FORMAT_KEYS) {
        const val = parsed.strings[key] ?? ''
        expect(hasStrayPercent(val), `stray % in ${locale}.${key}: ${val}`).toBe(false)
        const specs = extractFormatSpecifiers(val)
        expect(specs, `unexpected specifiers in ${locale}.${key}: ${val}`).toHaveLength(1)
        expect(specs[0], `invalid integer specifier in ${locale}.${key}: ${val}`).toBe('%1$d')
      }

      for (const key of STRING_FORMAT_KEYS) {
        const val = parsed.strings[key] ?? ''
        expect(hasStrayPercent(val), `stray % in ${locale}.${key}: ${val}`).toBe(false)
        const specs = extractFormatSpecifiers(val)
        expect(specs, `unexpected specifiers in ${locale}.${key}: ${val}`).toHaveLength(1)
        expect(specs[0], `invalid string specifier in ${locale}.${key}: ${val}`).toBe('%1$s')
      }

      for (const key of NO_FORMAT_KEYS) {
        const val = parsed.strings[key] ?? ''
        expect(hasStrayPercent(val), `stray % in ${locale}.${key}: ${val}`).toBe(false)
        expect(extractFormatSpecifiers(val), `unexpected specifier in ${locale}.${key}: ${val}`).toEqual([])
      }
    }
  })

  it('ensures generated strings.xml satisfies raw XML and Android aapt2 escaping rules', () => {
    for (const locale of EXPECTED_LOCALES) {
      const parsed = parsedByLocale.get(locale)
      expect(parsed).toBeDefined()
      if (!parsed) continue

      for (const key of REQUIRED_KEYS) {
        const rawValue = parsed.rawStrings[key]
        expect(rawValue, `missing raw XML string ${locale}.${key}`).toBeDefined()
        if (rawValue === undefined) continue

        if (rawValue.startsWith('"') && rawValue.endsWith('"') && rawValue.length >= 2) {
          const inner = rawValue.slice(1, -1)
          expect(inner, `unescaped " inside quoted ${locale}.${key}`).not.toMatch(/(?<!\\)"/)
        } else {
          expect(rawValue, `unescaped ' in ${locale}.${key}`).not.toMatch(/(?<!\\)'/)
          expect(rawValue, `unescaped " in ${locale}.${key}`).not.toMatch(/(?<!\\)"/)
        }
      }
    }
  })

  it('replaces attributed/duplicate entries, preserves existing strings, and stays byte-idempotent', async () => {
    const tmpResDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-android-strings-update-'))

    try {
      const defaultValuesDir = path.join(tmpResDir, 'values')
      fs.mkdirSync(defaultValuesDir, { recursive: true })
      fs.writeFileSync(
        path.join(defaultValuesDir, 'strings.xml'),
        [
          '<resources>',
          '  <string name="app_name">DSH Remote</string>',
          '  <string name="live_task_status_running" translatable="false">Stale</string>',
          '  <string name="live_task_status_running">Duplicate Stale</string>',
          '</resources>',
          '',
        ].join('\n'),
        'utf8',
      )

      resources.writeStringResources(tmpResDir)

      const firstPassValues = await readParsedLocaleXml(tmpResDir, 'values')
      expect(firstPassValues.strings.app_name).toBe('DSH Remote')
      expect(firstPassValues.strings.live_task_status_running).toBe(resources.stringLocales.values?.live_task_status_running)
      expect(firstPassValues.attributes.live_task_status_running).toEqual({ name: 'live_task_status_running' })

      const snapshotAfterFirstPass = new Map<string, string>()
      for (const locale of EXPECTED_LOCALES) {
        snapshotAfterFirstPass.set(
          locale,
          fs.readFileSync(path.join(tmpResDir, locale, 'strings.xml'), 'utf8'),
        )
      }

      resources.writeStringResources(tmpResDir)

      for (const locale of EXPECTED_LOCALES) {
        const afterSecondPass = fs.readFileSync(path.join(tmpResDir, locale, 'strings.xml'), 'utf8')
        expect(afterSecondPass, `non-idempotent output for ${locale}`).toBe(snapshotAfterFirstPass.get(locale))
      }
    } finally {
      fs.rmSync(tmpResDir, { recursive: true, force: true })
    }
  })
})
