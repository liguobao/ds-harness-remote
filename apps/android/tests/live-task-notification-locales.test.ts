// Validates the generated Android strings.xml notification resources produced by
// plugins/remote-notification-strings.cjs (invoked by with-remote-foreground-service.js),
// parsing the written XML via @expo/config-plugins and verifying format specifiers,
// aapt2 apostrophe escaping, existing-file updates, and non-CJK translation integrity.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { XML } from '@expo/config-plugins'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const resources = require('../plugins/remote-notification-strings.cjs') as {
  stringLocales: Record<string, Record<string, string>>
  writeStringResources: (directory: string) => void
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
].sort()

const REQUIRED_KEYS = [
  'ask_agent_process_text',
  'live_task_time_just_now',
  'live_task_time_minutes_ago',
  'live_task_time_hours_ago',
  'live_task_time_days_ago',
  'remote_status_connected_named',
  'remote_status_connected',
  'remote_status_reconnecting',
  'remote_status_connecting',
  'live_task_status_running',
  'live_task_status_waiting',
].sort()

const TIME_KEYS = [
  'live_task_time_minutes_ago',
  'live_task_time_hours_ago',
  'live_task_time_days_ago',
] as const

const HOST_FORMAT_KEYS = ['remote_status_connected_named'] as const

const NO_FORMAT_KEYS = REQUIRED_KEYS.filter(
  key => !TIME_KEYS.includes(key as (typeof TIME_KEYS)[number]) && !HOST_FORMAT_KEYS.includes(key as (typeof HOST_FORMAT_KEYS)[number]),
)

const NON_CJK_LOCALES = ['values', 'values-es', 'values-fr', 'values-de', 'values-ru', 'values-uk'] as const

function extractUnescapedFormatSpecifiers(template: string): string[] {
  const withoutEscapedPercent = template.replace(/%%/gu, '')
  const matched = withoutEscapedPercent.match(/%(?:\d+\$)?[a-zA-Z]/gu) ?? []
  const residual = withoutEscapedPercent.replace(/%(?:\d+\$)?[a-zA-Z]/gu, '')
  expect(residual.includes('%'), `Stray unescaped % in template: ${template}`).toBe(false)
  return matched
}

function hasValidAndroidApostropheEscaping(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return !/(?<!\\)"/u.test(trimmed.slice(1, -1))
  }
  return !/(^|[^\\])'/u.test(value) && !/(?<!\\)"/u.test(value)
}

function extractRawXmlStrings(xml: string, locale: string): Record<string, string> {
  const unescapedAmp = /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[\da-fA-F]+;)/u
  const rawStrings: Record<string, string> = {}
  for (const match of xml.matchAll(/<string\b[^>]*\bname="([^"]+)"[^>]*>(.*?)<\/string>/gsu)) {
    const name = match[1] ?? ''
    const rawBody = match[2] ?? ''
    expect(/[<>]/u.test(rawBody), `${locale}.${name} raw XML contains unescaped < or >`).toBe(false)
    expect(unescapedAmp.test(rawBody), `${locale}.${name} raw XML contains unescaped &`).toBe(false)
    rawStrings[name] = rawBody
  }
  return rawStrings
}

interface ParsedLocaleXml {
  strings: Record<string, string>
  rawStrings: Record<string, string>
  attributes: Record<string, Record<string, string>>
  rawXml: string
}

async function readParsedLocaleXml(resDir: string, locale: string): Promise<ParsedLocaleXml> {
  const xml = readFileSync(join(resDir, locale, 'strings.xml'), 'utf8')
  const rawStrings = extractRawXmlStrings(xml, locale)
  const parsed = await XML.parseXMLAsync(xml) as {
    resources?: { string?: Array<{ _: string; $: Record<string, string> & { name: string } }> }
  }
  const items = parsed.resources?.string
  expect(items, `${locale} has no string resources`).toBeDefined()
  const names = (items ?? []).map(item => item.$.name)
  expect(new Set(names).size, `${locale} contains duplicate string resource names`).toBe(names.length)
  return {
    strings: Object.fromEntries((items ?? []).map(item => [item.$.name, item._])),
    rawStrings,
    attributes: Object.fromEntries((items ?? []).map(item => [item.$.name, item.$])),
    rawXml: xml,
  }
}

describe('live task notification locale resources (real XML output)', () => {
  let resourceDirectory: string

  beforeAll(() => {
    resourceDirectory = mkdtempSync(join(tmpdir(), 'dsh-android-resources-'))
    resources.writeStringResources(resourceDirectory)
  })

  afterAll(() => {
    if (resourceDirectory) rmSync(resourceDirectory, { recursive: true, force: true })
  })

  it('writes valid parseable strings.xml for every supported locale folder and required key', async () => {
    const locales = readdirSync(resourceDirectory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith('values'))
      .map(entry => entry.name)
      .sort()
    expect(locales).toEqual(EXPECTED_LOCALES)

    for (const locale of EXPECTED_LOCALES) {
      const { strings: stringsMap } = await readParsedLocaleXml(resourceDirectory, locale)
      expect(Object.keys(stringsMap).sort(), locale).toEqual(REQUIRED_KEYS)
      for (const key of REQUIRED_KEYS) {
        const value = stringsMap[key]
        expect(value, `${locale}.${key}`).toBeDefined()
        expect(value?.trim().length, `${locale}.${key}`).toBeGreaterThan(0)
        expect(hasValidAndroidApostropheEscaping(value!), `${locale}.${key} unescaped apostrophe: ${value}`).toBe(true)
      }
    }
  })

  it('writes exactly one valid Android format specifier for time and named host XML resources', async () => {
    for (const locale of EXPECTED_LOCALES) {
      const { strings: stringsMap } = await readParsedLocaleXml(resourceDirectory, locale)
      for (const key of TIME_KEYS) {
        const specs = extractUnescapedFormatSpecifiers(stringsMap[key]!)
        expect(specs, `${locale}.${key}`).toHaveLength(1)
        expect(specs[0], `${locale}.${key}`).toMatch(/^%(?:1\$)?d$/u)
      }
      const hostSpecs = extractUnescapedFormatSpecifiers(stringsMap.remote_status_connected_named!)
      expect(hostSpecs, `${locale}.remote_status_connected_named`).toHaveLength(1)
      expect(hostSpecs[0], `${locale}.remote_status_connected_named`).toMatch(/^%(?:1\$)?s$/u)

      for (const key of NO_FORMAT_KEYS) {
        const specs = extractUnescapedFormatSpecifiers(stringsMap[key]!)
        expect(specs, `${locale}.${key} should not contain format specifiers`).toEqual([])
      }
    }
  })

  it('writes idempotent XML resources and preserves unrelated entries on repeated runs', async () => {
    const updateDir = mkdtempSync(join(tmpdir(), 'dsh-android-update-'))
    try {
      const enDir = join(updateDir, 'values')
      mkdirSync(enDir, { recursive: true })
      writeFileSync(
        join(enDir, 'strings.xml'),
        '<resources>\n  <string name="app_name">KeepMe</string>\n  <string name="remote_status_connected" translatable="true">StaleText</string>\n  <string name="remote_status_connected">DuplicateStale</string>\n</resources>\n',
        'utf8',
      )
      resources.writeStringResources(updateDir)
      const firstPass = Object.fromEntries(
        EXPECTED_LOCALES.map(locale => [locale, readFileSync(join(updateDir, locale, 'strings.xml'), 'utf8')]),
      )

      resources.writeStringResources(updateDir)

      for (const locale of EXPECTED_LOCALES) {
        const parsed = await readParsedLocaleXml(updateDir, locale)
        expect(parsed.rawXml, `${locale} second run should be byte-identical`).toBe(firstPass[locale])
        const expected = resources.stringLocales[locale]!
        for (const key of REQUIRED_KEYS) {
          expect(parsed.rawStrings[key], `${locale}.${key}`).toBe(expected[key])
          expect(parsed.attributes[key], `${locale}.${key} attributes`).toEqual({ name: key })
        }
        if (locale === 'values') {
          expect(parsed.strings.app_name).toBe('KeepMe')
        }
      }
    } finally {
      rmSync(updateDir, { recursive: true, force: true })
    }
  })

  it('does not leak untranslated Chinese text into non-CJK Android XML resources', async () => {
    const chinesePattern = /[\u4e00-\u9fff]/u
    for (const locale of NON_CJK_LOCALES) {
      const { strings: stringsMap } = await readParsedLocaleXml(resourceDirectory, locale)
      for (const [key, value] of Object.entries(stringsMap)) {
        expect(chinesePattern.test(value), `${locale}.${key} contains Chinese fallback text: ${value}`).toBe(false)
      }
    }
  })
})
