/**
 * Conformance tests for HarmonyOS model-selection retention on catalog refresh.
 *
 * The catalog is global but the selection is per session. Opening the picker
 * refreshes the catalog, so an unconditional fallback to `default` silently
 * replaced the user's model — picking a reasoning level right afterwards sent
 * `default provider/default model + new effort`. The rule is pure, so the .ets
 * source is bundled with esbuild exactly like the session-visibility test does.
 */
import { build } from 'esbuild'
import { writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const etsRoot = join(here, '..', 'entry', 'src', 'main', 'ets')
const entryPath = join(here, '.model-selection-entry.ts')
const bundlePath = join(here, '.model-selection-bundle.mjs')

interface ModelSelectionModule {
  keepModelSelection(selectionSessionId: string, currentSessionId: string, model: string): boolean
}

let selection!: ModelSelectionModule

beforeAll(async () => {
  writeFileSync(entryPath,
    `export { keepModelSelection } from ${JSON.stringify(join(etsRoot, 'util', 'ModelSelection.ets'))}\n`,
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
  selection = (await import(`file://${bundlePath}`)) as ModelSelectionModule
})

afterAll(() => {
  rmSync(bundlePath, { force: true })
})

describe('keepModelSelection', () => {
  it('keeps the model the current session already picked', () => {
    expect(selection.keepModelSelection('session-1', 'session-1', 'deepseek-v4.1-flash')).toBe(true)
  })

  it('drops a pick made in another session', () => {
    expect(selection.keepModelSelection('session-1', 'session-2', 'deepseek-v4.1-flash')).toBe(false)
  })

  it('falls back when nothing was picked yet', () => {
    expect(selection.keepModelSelection('', 'session-1', '')).toBe(false)
    expect(selection.keepModelSelection('session-1', 'session-1', '')).toBe(false)
  })
})
