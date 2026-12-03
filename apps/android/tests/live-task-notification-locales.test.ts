// Validates the Android notification string resources that
// plugins/with-remote-foreground-service.js writes into the native project.
//
// This lives with the Android app rather than in packages/app-core because it
// executes that CommonJS config plugin module directly inside an ESM workspace package.
// The shared live-task logic is tested in packages/app-core/tests/live-task-notification.test.ts.
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

interface ForegroundServicePluginModule {
  stringLocales?: Record<string, Record<string, string>>
}

function loadStringLocales(): Record<string, Record<string, string>> {
  const pluginDir = path.resolve(__dirname, '../plugins')
  const pluginFile = path.join(pluginDir, 'with-remote-foreground-service.js')
  const source = fs.readFileSync(pluginFile, 'utf8')
  const mod = { exports: {} as ForegroundServicePluginModule & { stringLocales?: Record<string, Record<string, string>> } }
  const localRequire = createRequire(pluginFile)
  const wrapper = vm.runInThisContext(
    `(function(exports, require, module, __filename, __dirname) {\n${source}\n})`,
    { filename: pluginFile },
  ) as (
    exports: unknown,
    require: NodeRequire,
    module: typeof mod,
    filename: string,
    dirname: string,
  ) => void
  wrapper(mod.exports, localRequire, mod, pluginFile, pluginDir)
  const exported = mod.exports as unknown as { stringLocales?: Record<string, Record<string, string>> }
  if (!exported?.stringLocales || typeof exported.stringLocales !== 'object') {
    throw new Error('with-remote-foreground-service.js must export stringLocales')
  }
  return exported.stringLocales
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
] as const

describe('live task notification locale resources', () => {
  it('defines all required string resources for every supported Android locale folder', () => {
    const stringLocales = loadStringLocales()
    expect(Object.keys(stringLocales).sort()).toEqual([...EXPECTED_LOCALES].sort())

    for (const locale of EXPECTED_LOCALES) {
      const localeMap = stringLocales[locale]
      expect(localeMap, `missing locale ${locale}`).toBeDefined()
      if (!localeMap) continue
      for (const key of REQUIRED_KEYS) {
        const val = localeMap[key]
        expect(val, `missing ${key} in ${locale}`).toBeDefined()
        expect(typeof val).toBe('string')
        expect(val?.trim().length).toBeGreaterThan(0)
      }
    }
  })

  it('contains valid Android format specifiers for relative time and named host strings', () => {
    const extractFormatSpecifiers = (template: string) =>
      template.replace(/%%/g, '').match(/%(?:\d+\$)?[a-zA-Z]/g) ?? []

    const stringLocales = loadStringLocales()
    for (const locale of Object.keys(stringLocales)) {
      const stringsMap = stringLocales[locale]
      expect(stringsMap, `missing locale ${locale}`).toBeDefined()
      if (!stringsMap) continue
      for (const key of ['live_task_time_minutes_ago', 'live_task_time_hours_ago', 'live_task_time_days_ago'] as const) {
        const specs = extractFormatSpecifiers(stringsMap[key]!)
        expect(specs, `${locale}.${key}`).toHaveLength(1)
        expect(specs[0], `${locale}.${key}`).toMatch(/^%(?:1\$)?d$/)
      }
      const hostSpecs = extractFormatSpecifiers(stringsMap.remote_status_connected_named!)
      expect(hostSpecs, `${locale}.remote_status_connected_named`).toHaveLength(1)
      expect(hostSpecs[0], `${locale}.remote_status_connected_named`).toMatch(/^%(?:1\$)?s$/)
    }
  })

  it('does not leak untranslated Chinese text into non-CJK Android locales', () => {
    const stringLocales = loadStringLocales()
    const chinesePattern = /[\u4e00-\u9fff]/
    const nonCjkLocales = ['values', 'values-es', 'values-fr', 'values-de', 'values-ru', 'values-uk']
    for (const locale of nonCjkLocales) {
      const map = stringLocales[locale]
      expect(map, `missing locale ${locale}`).toBeDefined()
      if (!map) continue
      for (const [key, value] of Object.entries(map)) {
        expect(chinesePattern.test(value), `${locale}.${key} contains Chinese fallback text: ${value}`).toBe(false)
      }
    }
  })
})
