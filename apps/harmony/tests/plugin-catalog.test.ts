/**
 * Behavioral tests for HarmonyOS unified workspace plugin catalog,
 * pluginAccess parsing, readiness resolution, and adapted plugin inventory.
 */
import { build } from 'esbuild'
import { writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const etsRoot = join(here, '..', 'entry', 'src', 'main', 'ets')
const entryPath = join(here, '.plugin-catalog-entry.ts')
const bundlePath = join(here, '.plugin-catalog-bundle.mjs')

interface RemotePluginAccessEntry {
  id: string
  packageName: string
  installed: boolean
  enabled: boolean
  remoteEnabled: boolean
  status: string
  capability: string
}

interface HostPluginBundle {
  name: string
  title: string
  category: string
  role: string
  enabled: boolean
}

interface PluginCatalogModule {
  parseWorkspaceMode(value: unknown): string
  pluginIdFromWorkspaceMode(mode: string): string
  classifyAdaptedPluginRole(packageName: string): string
  isRemoteAdaptedPluginPackage(packageName: string): boolean
  parseRemotePluginAccess(raw: unknown): Map<string, RemotePluginAccessEntry> | undefined
  resolveHarmonyPluginReadiness(
    pluginId: string,
    connected: boolean,
    pluginAccess: Map<string, RemotePluginAccessEntry> | undefined,
    pluginRouteSupported: boolean,
  ): string
  readPluginInventory(
    bundlesValue: unknown,
    pluginsValue: unknown,
    settings: Map<string, unknown>,
  ): HostPluginBundle[]
}

let mod!: PluginCatalogModule

beforeAll(async () => {
  writeFileSync(
    entryPath,
    [
      `export {`,
      `  parseWorkspaceMode,`,
      `  pluginIdFromWorkspaceMode,`,
      `  classifyAdaptedPluginRole,`,
      `  isRemoteAdaptedPluginPackage,`,
      `  parseRemotePluginAccess,`,
      `  resolveHarmonyPluginReadiness,`,
      `} from ${JSON.stringify(join(etsRoot, 'net', 'PluginCatalog.ets'))}`,
      `export { readPluginInventory } from ${JSON.stringify(join(etsRoot, 'net', 'PluginInventory.ets'))}`,
    ].join('\n') + '\n',
    'utf8',
  )
  try {
    const result = await build({
      entryPoints: [entryPath],
      bundle: true,
      format: 'esm',
      write: false,
      platform: 'neutral',
      loader: { '.ets': 'ts' },
      resolveExtensions: ['.ets', '.ts', '.js'],
    })
    writeFileSync(bundlePath, result.outputFiles[0].text, 'utf8')
  } finally {
    rmSync(entryPath, { force: true })
  }
  mod = (await import(`file://${bundlePath}`)) as PluginCatalogModule
})

afterAll(() => {
  rmSync(bundlePath, { force: true })
})

describe('HarmonyOS workspace mode migration and plugin role classification', () => {
  it('migrates legacy bot mode to plugin:ds-bot and rejects unknown modes', () => {
    expect(mod.parseWorkspaceMode('agent')).toBe('agent')
    expect(mod.parseWorkspaceMode('bot')).toBe('plugin:ds-bot')
    expect(mod.parseWorkspaceMode('plugin:ds-bot')).toBe('plugin:ds-bot')
    expect(mod.parseWorkspaceMode('plugin:grind')).toBe('plugin:grind')
    expect(mod.parseWorkspaceMode('plugin:unknown')).toBe('agent')
    expect(mod.parseWorkspaceMode('__proto__')).toBe('agent')
    expect(mod.parseWorkspaceMode(undefined)).toBe('agent')

    expect(mod.pluginIdFromWorkspaceMode('agent')).toBe('')
    expect(mod.pluginIdFromWorkspaceMode('bot')).toBe('ds-bot')
    expect(mod.pluginIdFromWorkspaceMode('plugin:grind')).toBe('grind')
  })

  it('classifies workspace and inline adapted plugin packages', () => {
    expect(mod.classifyAdaptedPluginRole('ds-bot')).toBe('workspace')
    expect(mod.classifyAdaptedPluginRole('dsh-grind')).toBe('workspace')
    expect(mod.classifyAdaptedPluginRole('dsh-diagnostic-tutor')).toBe('workspace')
    expect(mod.classifyAdaptedPluginRole('deepseek-harness-intelligent-ui')).toBe('inline')
    expect(mod.classifyAdaptedPluginRole('timeline')).toBe('inline')
    expect(mod.classifyAdaptedPluginRole('unadapted-plugin')).toBe('')
    expect(mod.isRemoteAdaptedPluginPackage('dsh-grind')).toBe(true)
    expect(mod.isRemoteAdaptedPluginPackage('unadapted-plugin')).toBe(false)
  })
})

describe('HarmonyOS pluginAccess parsing and readiness resolution', () => {
  it('parses valid pluginAccess payloads and rejects prototype-polluting or oversized inputs', () => {
    const parsed = mod.parseRemotePluginAccess({
      plugins: [
        {
          id: 'ds-bot',
          packageName: 'ds-bot',
          installed: true,
          enabled: true,
          remoteEnabled: true,
          status: 'ready',
          capability: 'plugin.route.v1',
        },
        {
          id: 'grind',
          packageName: 'dsh-grind',
          installed: true,
          enabled: true,
          remoteEnabled: false,
          status: 'host-auth-required',
          capability: 'plugin.grind.v1',
        },
        {
          id: '__proto__',
          status: 'ready',
        },
        {
          id: 'grind',
          status: 'ready',
        },
        {
          id: 'bad-status',
          status: 'bogus',
        },
      ],
    })

    expect(parsed).toBeDefined()
    expect(parsed?.size).toBe(2)
    expect(parsed?.get('ds-bot')?.status).toBe('ready')
    expect(parsed?.get('grind')?.status).toBe('host-auth-required')

    const poisonedRoot = JSON.parse('{"__proto__":{"polluted":true},"plugins":[]}') as unknown
    expect(mod.parseRemotePluginAccess(poisonedRoot)).toBeUndefined()

    const oversized = {
      plugins: Array.from({ length: 33 }, (_, i) => ({ id: `p-${i}`, status: 'ready' })),
    }
    expect(mod.parseRemotePluginAccess(oversized)).toBeUndefined()
  })

  it('resolves readiness across offline, modern Host, and legacy Host scenarios', () => {
    const access = mod.parseRemotePluginAccess({
      plugins: [
        { id: 'ds-bot', installed: true, enabled: true, remoteEnabled: true, status: 'ready' },
        { id: 'grind', installed: true, enabled: true, remoteEnabled: false, status: 'host-auth-required' },
      ],
    })

    expect(mod.resolveHarmonyPluginReadiness('ds-bot', false, access, true)).toBe('offline')
    expect(mod.resolveHarmonyPluginReadiness('ds-bot', true, access, false)).toBe('ready')
    expect(mod.resolveHarmonyPluginReadiness('grind', true, access, false)).toBe('host-auth-required')
    expect(mod.resolveHarmonyPluginReadiness('other', true, access, false)).toBe('not-installed')

    // Legacy Host (pluginAccess === undefined)
    expect(mod.resolveHarmonyPluginReadiness('ds-bot', true, undefined, true)).toBe('ready')
    expect(mod.resolveHarmonyPluginReadiness('ds-bot', true, undefined, false)).toBe('not-installed')
    expect(mod.resolveHarmonyPluginReadiness('grind', true, undefined, true)).toBe('host-upgrade-required')
  })

  it('populates category and role in readPluginInventory', () => {
    const res = mod.readPluginInventory(
      [
        { name: 'ds-bot', availability: 'profile', enabled: true, meta: { title: 'DS-Bot' }, rows: [] },
        { name: 'dsh-grind', availability: 'profile', enabled: true, meta: { title: 'Grind' }, rows: [] },
        { name: 'timeline', availability: 'profile', enabled: true, meta: { title: 'Timeline' }, rows: [] },
        { name: 'custom-ext', availability: 'profile', enabled: false, meta: { title: 'Custom' }, rows: [] },
      ],
      [],
      new Map(),
    )

    expect(res.map(p => ({ name: p.name, category: p.category, role: p.role }))).toEqual([
      { name: 'ds-bot', category: 'remote', role: 'workspace' },
      { name: 'dsh-grind', category: 'remote', role: 'workspace' },
      { name: 'timeline', category: 'remote', role: 'inline' },
      { name: 'custom-ext', category: 'installed', role: '' },
    ])
  })
})
