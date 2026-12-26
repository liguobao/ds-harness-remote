import { describe, expect, it } from 'vitest'

import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  applyQuickPromptDraft,
  composerEditable,
  remainingDraftQuotes,
  isBusySendMode,
  isQuickPromptActionMode,
  resolveHardwareEnterAction,
  resolveHarnessSendMode,
  submitIntent,
  type HardwareEnterActionInput,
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
  it('consumes only the submitted quote prefix after a file upload', async () => {
    await runScenarios([
      { name: 'added during upload', sent: [], live: ['next'], expected: ['next'] },
      { name: 'same quote appended again', sent: ['A', 'B'], live: ['A', 'B', 'A'], expected: ['A'] },
      { name: 'unchanged', sent: ['A', 'A'], live: ['A', 'A'], expected: [] },
      { name: 'draft replaced', sent: ['A'], live: ['B'], expected: ['B'] },
    ].map(({ name, sent, live, expected }) => ({
      name, run: () => { expect(remainingDraftQuotes(live, sent)).toEqual(expected) },
    })))
  })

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

describe('Hardware keyboard Enter action resolution', () => {
  const ready: HardwareEnterActionInput = {
    editable: true,
    sendDisabled: false,
    sending: false,
    stopping: false,
    busyActionsActive: false,
    mentionOpen: false,
  }

  it('mirrors send button and dual busy-send gates', async () => {
    await runScenarios([
      { name: 'normal ready composer submits', input: ready, expected: 'submit' },
      { name: 'disabled send (empty or offline) ignores', input: { ...ready, sendDisabled: true }, expected: 'ignore' },
      { name: 'non-editable or hidden composer ignores', input: { ...ready, editable: false }, expected: 'ignore' },
      { name: 'in-flight send ignores repeat', input: { ...ready, sending: true }, expected: 'ignore' },
      { name: 'dual busy actions use preferred mode', input: { ...ready, busyActionsActive: true }, expected: 'busy-preferred' },
      { name: 'dual busy actions ignore while stopping', input: { ...ready, busyActionsActive: true, stopping: true }, expected: 'ignore' },
      { name: 'normal composer still submits while stopping if send enabled', input: { ...ready, stopping: true }, expected: 'submit' },
      { name: 'open mention popover selects suggestion instead of sending', input: { ...ready, mentionOpen: true }, expected: 'mention' },
      { name: 'open mention popover still selects while send is disabled', input: { ...ready, mentionOpen: true, sendDisabled: true }, expected: 'mention' },
      { name: 'open mention popover ignores when composer is not editable', input: { ...ready, mentionOpen: true, editable: false }, expected: 'ignore' },
      { name: 'open mention popover takes precedence over dual busy actions', input: { ...ready, mentionOpen: true, busyActionsActive: true }, expected: 'mention' },
    ].map(({ name, input, expected }) => ({
      name,
      run: () => { expect(resolveHardwareEnterAction(input), name).toBe(expected) },
    })))
  })
})
