import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { XML } from '@expo/config-plugins'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const resources = require('../plugins/remote-notification-strings.cjs') as {
  writeStringResources: (directory: string) => void
}

const expectedLocales = [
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

const requiredKeys = [
  'ask_agent_process_text',
  'live_task_time_just_now',
  'live_task_time_minutes_ago',
  'live_task_time_hours_ago',
  'live_task_time_days_ago',
  'live_task_status_running',
  'live_task_status_waiting',
  'remote_status_connected_named',
  'remote_status_connected',
  'remote_status_reconnecting',
  'remote_status_connecting',
].sort()

const timeKeys = [
  'live_task_time_minutes_ago',
  'live_task_time_hours_ago',
  'live_task_time_days_ago',
] as const

describe('live task notification locale resources', () => {
  let resourceDirectory: string

  beforeAll(() => {
    resourceDirectory = mkdtempSync(join(tmpdir(), 'dsh-android-resources-'))
    resources.writeStringResources(resourceDirectory)
  })

  afterAll(() => {
    if (resourceDirectory) rmSync(resourceDirectory, { recursive: true, force: true })
  })

  async function readLocale(locale: string): Promise<Record<string, string>> {
    const xml = readFileSync(join(resourceDirectory, locale, 'strings.xml'), 'utf8')
    const parsed = await XML.parseXMLAsync(xml) as {
      resources?: { string?: Array<{ _: string; $: { name: string } }> }
    }
    const strings = parsed.resources?.string
    expect(strings, `${locale} has no string resources`).toBeDefined()
    return Object.fromEntries((strings ?? []).map(item => [item.$.name, item._]))
  }

  it('writes every required resource to every supported locale', async () => {
    const locales = readdirSync(resourceDirectory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith('values'))
      .map(entry => entry.name)
      .sort()
    expect(locales).toEqual(expectedLocales)

    for (const locale of expectedLocales) {
      const strings = await readLocale(locale)
      expect(Object.keys(strings).sort(), locale).toEqual(requiredKeys)
      for (const key of requiredKeys) {
        expect(strings[key]?.trim().length, `${locale}.${key}`).toBeGreaterThan(0)
      }
    }
  })

  it('writes one indexed integer placeholder for each relative time resource', async () => {
    for (const locale of expectedLocales) {
      const strings = await readLocale(locale)
      for (const key of timeKeys) {
        const value = strings[key]
        expect(value, `${locale}.${key}`).toBeDefined()
        expect(value?.match(/%/gu), `${locale}.${key}`).toHaveLength(1)
        expect(value, `${locale}.${key}`).toContain('%1$d')
      }
    }
  })
})
