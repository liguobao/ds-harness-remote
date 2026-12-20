/**
 * Conformance tests for the HarmonyOS bot avatar path scaler.
 *
 * Bot characters are 100x100 SVG paths; ArkUI's Path component takes absolute
 * vp coordinates and has no viewBox, so the path is scaled by hand. The scaler
 * must split numbers correctly — `l1.5-.4` is two numbers, 1.5 and -0.4 — or the
 * character renders as scattered shards. These tests pin that behaviour and the
 * id-hash determinism that makes a bot look the same on Android and Harmony.
 */
import { build } from 'esbuild'
import { writeFileSync, rmSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const etsRoot = join(here, '..', 'entry', 'src', 'main', 'ets')
const entryPath = join(here, '.bot-avatar-entry.ts')
const bundlePath = join(here, '.bot-avatar-bundle.mjs')
const charactersPath = join(here, '..', 'entry', 'src', 'main', 'resources', 'rawfile', 'bot', 'characters.json')

interface AvatarModule {
  scalePath(path: string, k: number): string
}

let avatar!: AvatarModule

beforeAll(async () => {
  writeFileSync(entryPath,
    `export { scalePath } from ${JSON.stringify(join(etsRoot, 'util', 'BotAvatarGeometry.ets'))}\n`,
    'utf8')
  try {
    const result = await build({
      entryPoints: [entryPath],
      bundle: true,
      format: 'esm',
      write: false,
      platform: 'neutral',
      loader: { '.ets': 'ts' },
      resolveExtensions: ['.ets', '.ts', '.js']
    })
    writeFileSync(bundlePath, result.outputFiles[0].text, 'utf8')
  } finally {
    rmSync(entryPath, { force: true })
  }
  avatar = (await import(`file://${bundlePath}`)) as AvatarModule
})

afterAll(() => {
  rmSync(bundlePath, { force: true })
})

const numbers = (path: string): number[] => (path.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number)

describe('scalePath', () => {
  it('splits a minus sign that directly follows a number', () => {
    // `l1.5-.4` 是 1.5 与 -0.4，把 `-` 当数字的一部分会吞掉相邻数值。
    const scaled = avatar.scalePath('M0 0l1.5-.4', 10)
    expect(numbers(scaled)).toEqual([0, 0, 15, -4])
  })

  it('keeps the command letters and the number count', () => {
    const source = 'M40.1 4.4l1.5-.4 1.9 .1z'
    const scaled = avatar.scalePath(source, 0.5)
    expect((scaled.match(/[A-Za-z]/g) ?? []).join('')).toBe('Mlz')
    expect(numbers(scaled).length).toBe(numbers(source).length)
  })

  it('scales every coordinate by the factor', () => {
    const scaled = avatar.scalePath('M40 20L10 30', 0.5)
    expect(numbers(scaled)).toEqual([20, 10, 5, 15])
  })

  it('returns the input unchanged for scale 1', () => {
    const source = 'M1 2l3-.4'
    expect(avatar.scalePath(source, 1)).toBe(source)
  })

  it('leaves an empty path alone', () => {
    expect(avatar.scalePath('', 0.32)).toBe('')
  })
})

describe('character assets', () => {
  it('ships every shape Android can hash to, each with a drawable body', () => {
    const assets = JSON.parse(readFileSync(charactersPath, 'utf8')) as {
      characters: Record<string, { body: string; shade: string; light: string; eyes: number[][] }>
      inks: Record<string, string[]>
    }
    // Android 的哈希候选集：少一个都会让两边落到不同角色。
    const mobileAssets = JSON.parse(readFileSync(join(here, '../../../packages/app-core/src/screens/bot/assets/characters.json'), 'utf8'))
    expect(assets).toEqual(mobileAssets)
    for (const shape of Object.keys(assets.characters)) {
      const character = assets.characters[shape]
      expect(character, shape).toBeDefined()
      expect(character.body.length).toBeGreaterThan(0)
      expect(character.eyes.length).toBeGreaterThan(0)
      // 路径只应包含缩放器支持的 M / l / z 一类命令
      expect((character.body.match(/[A-Za-z]/g) ?? []).every(letter => 'MlzLhvaA'.includes(letter))).toBe(true)
    }
    for (const ink of ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'deepseek']) {
      expect(assets.inks[ink], ink).toBeDefined()
      expect(assets.inks[ink].length).toBe(2)
    }
  })
})
