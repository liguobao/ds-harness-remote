import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  ANDROID_MAX_LINES_PER_CHUNK,
  ANDROID_MAX_STYLED_SPANS_PER_CHUNK,
  highlightCode,
  partitionHighlightedCodeTokens,
  type SyntaxToken,
  type SyntaxTokenKind,
} from '../src/ui/syntax-highlight'

function joinTokens(tokens: readonly SyntaxToken[]): string {
  return tokens.map(token => token.text).join('')
}

function assertRoundTrip(code: string, tokens: readonly SyntaxToken[]) {
  expect(joinTokens(tokens)).toBe(code)
}

function assertNoAdjacentDuplicateKinds(tokens: readonly SyntaxToken[]) {
  for (let i = 1; i < tokens.length; i += 1) {
    expect(tokens[i]?.kind).not.toBe(tokens[i - 1]?.kind)
  }
}

describe('syntax-highlight tokenizer and partitioner', () => {
  it('covers all 9 SyntaxTokenKind values and preserves lossless round-tripping', async () => {
    const sample = [
      '// header comment',
      'const value: CustomType = obj.prop + compute(42, "https://example.invalid");',
    ].join('\n')

    const tokens = highlightCode(sample, 'ts')
    assertRoundTrip(sample, tokens)
    assertNoAdjacentDuplicateKinds(tokens)

    const allKinds: SyntaxTokenKind[] = [
      'comment',
      'string',
      'keyword',
      'number',
      'type',
      'function',
      'property',
      'operator',
      'plain',
    ]
    const observedKinds = new Set(tokens.map(token => token.kind))
    for (const kind of allKinds) {
      expect(observedKinds.has(kind)).toBe(true)
    }

    await runScenarios([
      {
        name: 'comment token',
        run: () => expect(tokens).toContainEqual({ kind: 'comment', text: '// header comment' }),
      },
      {
        name: 'keyword token',
        run: () => expect(tokens).toContainEqual({ kind: 'keyword', text: 'const' }),
      },
      {
        name: 'type token',
        run: () => expect(tokens).toContainEqual({ kind: 'type', text: 'CustomType' }),
      },
      {
        name: 'property token',
        run: () => expect(tokens).toContainEqual({ kind: 'property', text: 'prop' }),
      },
      {
        name: 'function token',
        run: () => expect(tokens).toContainEqual({ kind: 'function', text: 'compute' }),
      },
      {
        name: 'number token',
        run: () => expect(tokens).toContainEqual({ kind: 'number', text: '42' }),
      },
      {
        name: 'string token',
        run: () => expect(tokens).toContainEqual({ kind: 'string', text: '"https://example.invalid"' }),
      },
      {
        name: 'operator token',
        run: () => expect(tokens).toContainEqual({ kind: 'operator', text: '+' }),
      },
    ])
  })

  it('handles comment modes across languages and block comment boundaries', async () => {
    await runScenarios([
      {
        name: 'slash line and block comments in TypeScript',
        run: () => {
          const code = '// line\n/* block\ncomment */\nconst x = 1'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          expect(tokens[0]).toEqual({ kind: 'comment', text: '// line' })
          expect(tokens[1]).toEqual({ kind: 'plain', text: '\n' })
          expect(tokens[2]).toEqual({ kind: 'comment', text: '/* block\ncomment */' })
        },
      },
      {
        name: 'unterminated block comment consumes to EOF',
        run: () => {
          const code = '/* unterminated\nstill comment'
          const tokens = highlightCode(code, 'js')
          assertRoundTrip(code, tokens)
          expect(tokens).toEqual([{ kind: 'comment', text: code }])
        },
      },
      {
        name: 'minimal block comment variants /*, /*/, /**/',
        run: () => {
          for (const variant of ['/*', '/*/', '/**/']) {
            const tokens = highlightCode(variant, 'ts')
            assertRoundTrip(variant, tokens)
            expect(tokens).toEqual([{ kind: 'comment', text: variant }])
          }
        },
      },
      {
        name: 'hash comments enabled for python, shell, yaml, toml, ruby, dockerfile, makefile, ini, env',
        run: () => {
          const hashLangs = [
            'py', 'python', 'sh', 'bash', 'zsh', 'shell',
            'yaml', 'yml', 'toml', 'ruby', 'rb', 'dockerfile', 'makefile', 'ini', 'env',
          ]
          for (const lang of hashLangs) {
            const code = '# comment\nvalue = 1'
            const tokens = highlightCode(code, lang)
            assertRoundTrip(code, tokens)
            expect(tokens[0]).toEqual({ kind: 'comment', text: '# comment' })
          }
        },
      },
      {
        name: 'hash comments disabled in TypeScript',
        run: () => {
          const code = '# not a comment'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          expect(tokens.some(token => token.kind === 'comment')).toBe(false)
        },
      },
      {
        name: 'empty or omitted language allows both // and # comments',
        run: () => {
          const code = '// slash\n# hash\n'
          for (const lang of [undefined, '', '   ']) {
            const tokens = highlightCode(code, lang)
            assertRoundTrip(code, tokens)
            expect(tokens).toEqual([
              { kind: 'comment', text: '// slash' },
              { kind: 'plain', text: '\n' },
              { kind: 'comment', text: '# hash' },
              { kind: 'plain', text: '\n' },
            ])
          }
        },
      },
      {
        name: 'dash comments enabled for sql, lua, haskell and disabled in js',
        run: () => {
          for (const lang of ['sql', 'lua', 'haskell', 'SQL']) {
            const code = '-- note\nSELECT 1'
            const tokens = highlightCode(code, lang)
            assertRoundTrip(code, tokens)
            expect(tokens[0]).toEqual({ kind: 'comment', text: '-- note' })
          }
          const jsTokens = highlightCode('--count', 'js')
          assertRoundTrip('--count', jsTokens)
          expect(jsTokens[0]).toEqual({ kind: 'operator', text: '--' })
        },
      },
      {
        name: 'json disables slash comments while jsonc and json5 allow them',
        run: () => {
          const code = '// note\n/* block */\n{"a": 1}'
          const jsonTokens = highlightCode(code, 'json')
          assertRoundTrip(code, jsonTokens)
          expect(jsonTokens.some(token => token.kind === 'comment')).toBe(false)

          for (const lang of ['jsonc', 'json5']) {
            const tokens = highlightCode(code, lang)
            assertRoundTrip(code, tokens)
            expect(tokens[0]).toEqual({ kind: 'comment', text: '// note' })
            expect(tokens[2]).toEqual({ kind: 'comment', text: '/* block */' })
          }
        },
      },
    ])
  })

  it('handles string escapes, quote boundaries, and JSON property keys', async () => {
    await runScenarios([
      {
        name: 'escaped quotes and backslashes inside single and double strings',
        run: () => {
          const code = '"a\\"b\\\\" \'c\\\'d\''
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          expect(tokens).toEqual([
            { kind: 'string', text: '"a\\"b\\\\"' },
            { kind: 'plain', text: ' ' },
            { kind: 'string', text: '\'c\\\'d\'' },
          ])
        },
      },
      {
        name: 'unterminated single and double strings stop before newline without consuming newline',
        run: () => {
          const code = '"unterminated\nconst x = 1'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          expect(tokens[0]).toEqual({ kind: 'string', text: '"unterminated' })
          expect(tokens[1]).toEqual({ kind: 'plain', text: '\n' })
          expect(tokens[2]).toEqual({ kind: 'keyword', text: 'const' })
        },
      },
      {
        name: 'backtick strings span multiple lines',
        run: () => {
          const code = '`line1\nline2` + 1'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          expect(tokens[0]).toEqual({ kind: 'string', text: '`line1\nline2`' })
        },
      },
      {
        name: 'trailing backslash at EOF terminates cleanly',
        run: () => {
          const code = '"dangling\\'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          expect(tokens).toEqual([{ kind: 'string', text: code }])
        },
      },
      {
        name: 'JSON property keys followed by optional spaces/tabs and colon are classified as property',
        run: () => {
          const code = '{"name"\t : "alice", "count": 3}'
          const tokens = highlightCode(code, 'json')
          assertRoundTrip(code, tokens)
          expect(tokens).toContainEqual({ kind: 'property', text: '"name"' })
          expect(tokens).toContainEqual({ kind: 'string', text: '"alice"' })
          expect(tokens).toContainEqual({ kind: 'property', text: '"count"' })
          expect(tokens).toContainEqual({ kind: 'number', text: '3' })
        },
      },
      {
        name: 'non-JSON strings followed by colon remain string tokens',
        run: () => {
          const code = '{"name": "alice"}'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          expect(tokens).toContainEqual({ kind: 'string', text: '"name"' })
          expect(tokens.some(token => token.kind === 'property')).toBe(false)
        },
      },
      {
        name: 'json5 single-quoted property keys are classified as property',
        run: () => {
          const code = "{'key': 'val'}"
          const tokens = highlightCode(code, 'json5')
          assertRoundTrip(code, tokens)
          expect(tokens).toContainEqual({ kind: 'property', text: "'key'" })
          expect(tokens).toContainEqual({ kind: 'string', text: "'val'" })
        },
      },
    ])
  })

  it('handles numeric bases, underscores, decimals, and scientific exponents', async () => {
    await runScenarios([
      {
        name: 'integers, decimals, underscores, and leading-dot numbers',
        run: () => {
          const code = '0 1_000 3.14_15 .5 .25e2'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          const numbers = tokens.filter(token => token.kind === 'number').map(token => token.text)
          expect(numbers).toEqual(['0', '1_000', '3.14_15', '.5', '.25e2'])
        },
      },
      {
        name: 'trailing dot without following digit does not consume the dot',
        run: () => {
          const code = '123.toString()'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          expect(tokens[0]).toEqual({ kind: 'number', text: '123' })
          expect(tokens[1]).toEqual({ kind: 'plain', text: '.' })
          expect(tokens[2]).toEqual({ kind: 'function', text: 'toString' })
        },
      },
      {
        name: 'hex, binary, and octal prefixes scan with hex digits and underscores',
        run: () => {
          const code = '0xDEAD_beef 0X1a 0b1010_01 0B11 0o755 0O12'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          const numbers = tokens.filter(token => token.kind === 'number').map(token => token.text)
          expect(numbers).toEqual(['0xDEAD_beef', '0X1a', '0b1010_01', '0B11', '0o755', '0O12'])
        },
      },
      {
        name: 'valid scientific exponents consume sign and digits',
        run: () => {
          const code = '1e5 2E-10 3.5e+2'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          const numbers = tokens.filter(token => token.kind === 'number').map(token => token.text)
          expect(numbers).toEqual(['1e5', '2E-10', '3.5e+2'])
        },
      },
      {
        name: 'incomplete scientific exponents stop before e/E',
        run: () => {
          const code = '1e+ 2E-foo 3e'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          expect(tokens).toEqual([
            { kind: 'number', text: '1' },
            { kind: 'plain', text: 'e' },
            { kind: 'operator', text: '+' },
            { kind: 'plain', text: ' ' },
            { kind: 'number', text: '2' },
            { kind: 'plain', text: 'E' },
            { kind: 'operator', text: '-' },
            { kind: 'plain', text: 'foo ' },
            { kind: 'number', text: '3' },
            { kind: 'plain', text: 'e' },
          ])
        },
      },
    ])
  })

  it('enforces identifier classification precedence rules', async () => {
    await runScenarios([
      {
        name: 'literal constants classify as number',
        run: () => {
          const code = 'true false null undefined nil None True False NaN Infinity'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          const numbers = tokens.filter(token => token.kind === 'number').map(token => token.text)
          expect(numbers).toEqual([
            'true', 'false', 'null', 'undefined', 'nil', 'None', 'True', 'False', 'NaN', 'Infinity',
          ])
        },
      },
      {
        name: 'keywords take precedence over function call lookahead',
        run: () => {
          const code = 'if (return(x)) SELECT(1)'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          const keywords = tokens.filter(token => token.kind === 'keyword').map(token => token.text)
          expect(keywords).toEqual(['if', 'return', 'SELECT'])
        },
      },
      {
        name: 'builtin types and PascalCase classify as type while single-letter and ALL_CAPS do not',
        run: () => {
          const code = 'string Promise MyWidget A ALL_CAPS HTTP_200'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          expect(tokens).toEqual([
            { kind: 'type', text: 'string' },
            { kind: 'plain', text: ' ' },
            { kind: 'type', text: 'Promise' },
            { kind: 'plain', text: ' ' },
            { kind: 'type', text: 'MyWidget' },
            { kind: 'plain', text: ' A ALL_CAPS HTTP_200' },
          ])
        },
      },
      {
        name: 'method calls classify as function over dot-property, and dot-fields classify as property',
        run: () => {
          const code = 'obj.run (1) + obj.value + label : 2'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          expect(tokens).toContainEqual({ kind: 'function', text: 'run' })
          expect(tokens).toContainEqual({ kind: 'property', text: 'value' })
          expect(tokens).toContainEqual({ kind: 'property', text: 'label' })
        },
      },
      {
        name: 'bare identifier followed by colon is plain in JSON but property in TypeScript',
        run: () => {
          const code = 'foo: 1'
          expect(highlightCode(code, 'ts')[0]).toEqual({ kind: 'property', text: 'foo' })
          expect(highlightCode(code, 'json')[0]).toEqual({ kind: 'plain', text: 'foo' })
        },
      },
    ])
  })

  it('handles operator chunking and adjacent token coalescing', async () => {
    await runScenarios([
      {
        name: 'all 15 operator characters classify as operator',
        run: () => {
          const ops = ['=', '+', '-', '*', '/', '%', '<', '>', '!', '&', '|', '^', '~', '?', ':']
          const code = ops.join(' ')
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          const opTokens = tokens.filter(token => token.kind === 'operator').map(token => token.text)
          expect(opTokens).toEqual(ops)
        },
      },
      {
        name: 'multi-char operators cap at 3 per scan and coalesce via pushToken',
        run: () => {
          const code = 'a === b ==== c !== d'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          assertNoAdjacentDuplicateKinds(tokens)
          const opTokens = tokens.filter(token => token.kind === 'operator').map(token => token.text)
          expect(opTokens).toEqual(['===', '====', '!=='])
        },
      },
      {
        name: 'operator followed immediately by // consumes up to 3 operator chars before next scan',
        run: () => {
          const code = 'a=//comment'
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          expect(tokens).toEqual([
            { kind: 'plain', text: 'a' },
            { kind: 'operator', text: '=//' },
            { kind: 'plain', text: 'comment' },
          ])
        },
      },
    ])
  })

  it('enforces exact empty and size/line fallback thresholds', async () => {
    await runScenarios([
      {
        name: 'empty input returns empty array',
        run: () => {
          expect(highlightCode('')).toEqual([])
          expect(highlightCode('', 'ts')).toEqual([])
        },
      },
      {
        name: 'exact 16,000 char input is still highlighted',
        run: () => {
          const prefix = 'const x = 1;'
          const code = prefix + ' '.repeat(16_000 - prefix.length)
          expect(code.length).toBe(16_000)
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          expect(tokens[0]).toEqual({ kind: 'keyword', text: 'const' })
        },
      },
      {
        name: '16,001 char input falls back to single plain token',
        run: () => {
          const prefix = 'const x = 1;'
          const code = prefix + ' '.repeat(16_001 - prefix.length)
          expect(code.length).toBe(16_001)
          expect(highlightCode(code, 'ts')).toEqual([{ kind: 'plain', text: code }])
        },
      },
      {
        name: '400 lines (399 newlines) is still highlighted',
        run: () => {
          const code = Array.from({ length: 400 }, () => 'const a = 1').join('\n')
          const tokens = highlightCode(code, 'ts')
          assertRoundTrip(code, tokens)
          expect(tokens[0]).toEqual({ kind: 'keyword', text: 'const' })
        },
      },
      {
        name: '401 lines (400 newlines) falls back to single plain token',
        run: () => {
          const code = Array.from({ length: 401 }, () => 'const a = 1').join('\n')
          expect(highlightCode(code, 'ts')).toEqual([{ kind: 'plain', text: code }])
        },
      },
    ])
  })

  it('partitions highlighted tokens along newline boundaries with bounded chunks', async () => {
    await runScenarios([
      {
        name: 'empty token list returns a single empty chunk',
        run: () => {
          expect(partitionHighlightedCodeTokens([])).toEqual([[]])
        },
      },
      {
        name: 'splits chunks when line limit is reached and preserves exact newline-joined code',
        run: () => {
          const lines = Array.from({ length: ANDROID_MAX_LINES_PER_CHUNK * 2 + 1 }, (_, i) => `const v${i} = ${i}`)
          const code = lines.join('\n')
          const tokens = highlightCode(code, 'ts')
          const chunks = partitionHighlightedCodeTokens(tokens)
          expect(chunks.length).toBe(3)
          expect(chunks.map(chunk => joinTokens(chunk)).join('\n')).toBe(code)
        },
      },
      {
        name: 'splits chunks when styled span limit is reached on newline boundary',
        run: () => {
          const code = [
            'const a = 1 + 2',
            'const b = 3 + 4',
            'const c = 5 + 6',
          ].join('\n')
          const tokens = highlightCode(code, 'ts')
          const chunks = partitionHighlightedCodeTokens(tokens, 3, 10)
          expect(chunks.length).toBe(3)
          expect(chunks.map(chunk => joinTokens(chunk)).join('\n')).toBe(code)
        },
      },
      {
        name: 'folds whitespace-only non-plain token segments into plain text',
        run: () => {
          const tokens: SyntaxToken[] = [
            { kind: 'comment', text: '/* start\n   \nend */' },
          ]
          const chunks = partitionHighlightedCodeTokens(tokens, ANDROID_MAX_STYLED_SPANS_PER_CHUNK, 10)
          expect(chunks).toEqual([
            [
              { kind: 'comment', text: '/* start' },
              { kind: 'plain', text: '\n   \n' },
              { kind: 'comment', text: 'end */' },
            ],
          ])
          expect(chunks.map(chunk => joinTokens(chunk)).join('\n')).toBe('/* start\n   \nend */')
        },
      },
      {
        name: 'preserves trailing newline inside chunk and omits empty trailing chunk at exact maxLines boundary',
        run: () => {
          const code = 'const a = 1\nconst b = 2\n'
          const tokens = highlightCode(code, 'ts')
          const singleChunk = partitionHighlightedCodeTokens(tokens, 16, 4)
          expect(singleChunk.length).toBe(1)
          expect(singleChunk.map(chunk => joinTokens(chunk)).join('\n')).toBe(code)

          const atBoundary = partitionHighlightedCodeTokens(tokens, 16, 2)
          expect(atBoundary.length).toBe(1)
          expect(atBoundary.map(chunk => joinTokens(chunk)).join('\n')).toBe('const a = 1\nconst b = 2')
        },
      },
    ])
  })
})
