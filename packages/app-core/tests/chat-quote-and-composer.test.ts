import { describe, expect, it } from 'vitest'

import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  applyQuickPromptDraft,
  composerEditable,
  isBusySendMode,
  isQuickPromptActionMode,
  resolveHarnessSendMode,
  submitIntent,
  type SubmitGateInput,
} from '../src/screens/chat/composer-gate'

describe('Composer availability while the Host is unreachable', () => {
  const ready: SubmitGateInput = {
    connected: true, sendReady: true, permissionSelecting: false, uploading: false, hasContent: true,
  }

  it('only submits once the channel is authenticated and ready', () => {
    for (const connected of [true, false]) for (const sendReady of [true, false]) for (const hasContent of [true, false]) {
      const intent = submitIntent({ ...ready, connected, sendReady, hasContent })
      expect(intent === 'submit', `connected=${connected} sendReady=${sendReady} hasContent=${hasContent}`)
        .toBe(connected && sendReady && hasContent)
    }
  })

  it('routes an offline tap away from the submit path that clears the draft', async () => {
    await runScenarios([
      { name: 'connected and ready', input: ready, expected: 'submit' },
      { name: 'offline with a draft', input: { ...ready, connected: false, sendReady: false }, expected: 'offline' },
      { name: 'offline with an empty composer', input: { ...ready, connected: false, sendReady: false, hasContent: false }, expected: 'ignore' },
      { name: 'offline while a permission switch is in flight', input: { ...ready, connected: false, sendReady: false, permissionSelecting: true }, expected: 'offline' },
      { name: 'upload already running', input: { ...ready, uploading: true }, expected: 'ignore' },
      { name: 'history sync window after reconnection', input: { ...ready, sendReady: false }, expected: 'ignore' },
      { name: 'permission switch while connected', input: { ...ready, permissionSelecting: true }, expected: 'ignore' },
    ].map(({ name, input, expected }) => ({ name, run: () => { expect(submitIntent(input), name).toBe(expected) } })))
  })

  it('keeps the text field editable while the Host is unreachable', () => {
    // Editable is composer-local only: a dropped carrier never locks the field.
    expect(composerEditable({ permissionSelecting: false, uploading: false })).toBe(true)
    expect(composerEditable({ permissionSelecting: true, uploading: false })).toBe(false)
    expect(composerEditable({ permissionSelecting: false, uploading: true })).toBe(false)
  })
})

describe('Prompt actions', () => {
  it('fills quick prompts into drafts with clean spacing and cursor placement', () => {
    expect(applyQuickPromptDraft('', '请总结当前进展')).toEqual({
      draft: '请总结当前进展',
      cursor: 7,
    })
    expect(applyQuickPromptDraft('先看下日志', '/plan')).toEqual({
      draft: '先看下日志 /plan',
      cursor: 11,
    })
    expect(applyQuickPromptDraft('先看下日志 ', '/plan')).toEqual({
      draft: '先看下日志 /plan',
      cursor: 11,
    })
    expect(applyQuickPromptDraft('第一行\n第二行', '第三行')).toEqual({
      draft: '第一行\n第二行\n第三行',
      cursor: 11,
    })
    expect(applyQuickPromptDraft('existing', '')).toEqual({
      draft: 'existing',
      cursor: 8,
    })
  })

  it('validates persisted quickPromptActionMode values', () => {
    expect(isQuickPromptActionMode('fill')).toBe(true)
    expect(isQuickPromptActionMode('send')).toBe(true)
    expect(isQuickPromptActionMode('auto')).toBe(false)
    expect(isQuickPromptActionMode(undefined)).toBe(false)
  })

  it('validates busySendMode values and resolves runtime prompt delivery mode', () => {
    expect(isBusySendMode('queue')).toBe(true)
    expect(isBusySendMode('steer')).toBe(true)
    expect(isBusySendMode('interrupt')).toBe(false)
    expect(isBusySendMode(undefined)).toBe(false)

    expect(resolveHarnessSendMode({ running: false, preferredMode: 'steer' })).toBe('queue')
    expect(resolveHarnessSendMode({ running: true, preferredMode: 'queue' })).toBe('queue')
    expect(resolveHarnessSendMode({ running: true, preferredMode: 'steer' })).toBe('steer')
  })
})
