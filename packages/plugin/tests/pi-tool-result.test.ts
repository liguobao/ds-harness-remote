import { describe, expect, it } from 'vitest'
import { piToolResult } from '../src/acp/pi-tool-result.js'

describe('piToolResult', () => {
  it('decodes direct text, nested content text, and diff entries with null or string oldText', () => {
    const result = piToolResult({
      status: 'completed',
      content: [
        { type: 'text', text: 'direct line' },
        { type: 'content', content: { type: 'text', text: 'nested line' } },
        { type: 'diff', path: 'new.ts', oldText: null, newText: 'export const a = 1' },
        { type: 'diff', path: 'edit.ts', oldText: 'old', newText: 'new' },
      ],
    })

    expect(result).toEqual({
      isError: false,
      content: [
        { type: 'text', text: 'direct line' },
        { type: 'text', text: 'nested line' },
        { type: 'text', text: 'File: new.ts\n--- before\n\n+++ after\nexport const a = 1' },
        { type: 'text', text: 'File: edit.ts\n--- before\nold\n+++ after\nnew' },
      ],
    })
  })

  it('falls back to rawOutput.content when update.content produces no entries and appends _meta.terminal_output', () => {
    const result = piToolResult({
      status: 'completed',
      content: [],
      rawOutput: {
        content: [
          { type: 'text', text: 'raw output text' },
          null,
          42,
          ['array-entry'],
          { type: 'image', data: 'ignored' },
        ],
      },
      _meta: {
        terminal_output: { data: 'terminal tail\n' },
      },
    })

    expect(result).toEqual({
      isError: false,
      content: [
        { type: 'text', text: 'raw output text' },
        { type: 'text', text: 'terminal tail\n' },
      ],
    })
  })

  it('sets isError when status is failed or rawOutput.isError is true', () => {
    expect(piToolResult({ status: 'failed' })).toEqual({ content: [], isError: true })
    expect(piToolResult({
      status: 'completed',
      rawOutput: { content: [{ type: 'text', text: 'boom' }], isError: true },
    })).toEqual({
      content: [{ type: 'text', text: 'boom' }],
      isError: true,
    })
  })

  it('safely ignores malformed non-object entries in content, rawOutput, and _meta', () => {
    const result = piToolResult({
      status: 'completed',
      content: [
        null,
        undefined,
        'string-entry',
        123,
        ['nested-array'],
        { type: 'content', content: 'not-a-record' },
        { type: 'diff', path: 'bad.ts', oldText: 123, newText: 'x' },
        { type: 'text', text: 'valid' },
      ],
      rawOutput: 'not-a-record',
      _meta: { terminal_output: ['not-a-record'] },
    })

    expect(result).toEqual({
      isError: false,
      content: [{ type: 'text', text: 'valid' }],
    })
  })
})
