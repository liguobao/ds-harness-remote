import { expect, it } from 'vitest'
import { parseGrindPreferences } from '../src/services/grind-preferences'

const board = { font: 'cmu', size: 'medium', voice: 'system:婷婷', trying: 'ask', sound: false, read: true, effort: 'high' }

it('persists only board settings from a WebView message', () => {
  for (const voice of ['openai:api.v1:voice.1', 'gptsovits:v2.0']) {
    expect(parseGrindPreferences({ ...board, voice })).toEqual({ ...board, voice })
  }
  expect(parseGrindPreferences({ ...board, key: 'other', draft: 'ignored' })).toEqual(board)
  expect(parseGrindPreferences({ ...board, voice: '', effort: '' })).toEqual({ ...board, voice: '', effort: '' })
})

it('rejects malformed or oversized board settings before storage and after loading', () => {
  for (const change of [{ voice: 'unknown:test' }, { size: 'invalid' }, { effort: 'a'.repeat(101) },
    { font: 'font\nname' }, { sound: 'false' }, { read: 1 }, { trying: [] }]) {
    expect(parseGrindPreferences({ ...board, ...change })).toBeNull()
  }
})
