import { describe, expect, it, vi } from 'vitest'

vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: Record<string, unknown>) => styles, flatten: (styles: unknown) => styles },
  Linking: { canOpenURL: vi.fn(async () => true), openURL: vi.fn(async () => undefined) },
  Platform: { OS: 'ios', select: (options: { ios?: unknown; default?: unknown }) => options.ios ?? options.default },
}))

import { countAssistantMessageMatches } from '../src/screens/chat/chat-search'
import type { ChatMessage } from '../src/types'

function parsedText(text: string): unknown[] {
  return [{
    token: { type: 'paragraph_open' },
    children: [{
      token: { type: 'inline', children: [{ type: 'text', content: text }] },
      children: [],
    }],
  }]
}

function message(text: string): ChatMessage {
  return { text } as ChatMessage
}

describe('chat search markdown prefilter', () => {
  it('parses Callout text so synthesized default titles are searchable', () => {
    const parse = vi.fn(() => parsedText('说明') as never)
    expect(countAssistantMessageMatches(message('> [!NOTE]\n> body'), '说明', parse)).toBe(1)
    expect(parse).toHaveBeenCalledOnce()
  })

  it('parses cross-line inline code whose newline becomes a space', () => {
    const parse = vi.fn(() => parsedText('foo bar') as never)
    expect(countAssistantMessageMatches(message('`foo\nbar`'), 'foo bar', parse)).toBe(1)
    expect(parse).toHaveBeenCalledOnce()
  })

  it('recognizes case-insensitive link and naked www constructs', () => {
    const parseHttps = vi.fn(() => parsedText('example') as never)
    expect(countAssistantMessageMatches(message('HTTPS://EXAMPLE.COM'), 'example', parseHttps)).toBe(1)
    expect(parseHttps).toHaveBeenCalledOnce()
    const parseWww = vi.fn(() => parsedText('example') as never)
    expect(countAssistantMessageMatches(message('WWW.EXAMPLE.COM'), 'example', parseWww)).toBe(1)
    expect(parseWww).toHaveBeenCalledOnce()
  })

  it('still skips parsing when the raw text cannot synthesize a match', () => {
    const parse = vi.fn(() => parsedText('missing') as never)
    expect(countAssistantMessageMatches(message('plain text'), 'missing', parse)).toBe(0)
    expect(parse).not.toHaveBeenCalled()
  })
})
