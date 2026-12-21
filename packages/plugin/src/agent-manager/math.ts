import type { ClientReact } from '../client/types.js'

const MAX_TEX_CHARS = 4_096
const MAX_DEPTH = 32
const MAX_NODES = 1_200

export type MathNode =
  | { tag: 'mrow'; children: MathNode[] }
  | { tag: 'mi'; text: string; variant?: 'normal' | 'bold' | 'double-struck' | 'script' }
  | { tag: 'mn'; text: string }
  | { tag: 'mo'; text: string; fence?: boolean; largeop?: boolean }
  | { tag: 'mtext'; text: string }
  | { tag: 'mspace'; width: string }
  | { tag: 'mfrac'; num: MathNode; den: MathNode; linethickness?: string }
  | { tag: 'msqrt'; child: MathNode }
  | { tag: 'mroot'; base: MathNode; index: MathNode }
  | { tag: 'msub'; base: MathNode; sub: MathNode }
  | { tag: 'msup'; base: MathNode; sup: MathNode }
  | { tag: 'msubsup'; base: MathNode; sub: MathNode; sup: MathNode }
  | { tag: 'munder'; base: MathNode; under: MathNode }
  | { tag: 'mover'; base: MathNode; over: MathNode }
  | { tag: 'munderover'; base: MathNode; under: MathNode; over: MathNode }
  | { tag: 'mtable'; rows: MathNode[][]; align?: string }

const GREEK: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ',
  rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
  phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
}

const SYMBOLS: Record<string, string> = {
  infty: '∞', partial: '∂', nabla: '∇', forall: '∀', exists: '∃', nexists: '∄',
  in: '∈', notin: '∉', ni: '∋', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇',
  cup: '∪', cap: '∩', setminus: '∖', emptyset: '∅', varnothing: '∅',
  pm: '±', mp: '∓', times: '×', cdot: '⋅', div: '÷', ast: '∗', star: '⋆', circ: '∘', bullet: '•', oplus: '⊕', otimes: '⊗',
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈', equiv: '≡', sim: '∼', simeq: '≃', cong: '≅', propto: '∝',
  ll: '≪', gg: '≫', perp: '⊥', parallel: '∥', mid: '∣',
  to: '→', rightarrow: '→', leftarrow: '←', leftrightarrow: '↔',
  Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', iff: '⟺', implies: '⟹', mapsto: '↦',
  uparrow: '↑', downarrow: '↓',
  ldots: '…', dots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱',
  neg: '¬', lnot: '¬', land: '∧', lor: '∨', therefore: '∴', because: '∵',
  angle: '∠', triangle: '△', degree: '°', prime: '′', ell: 'ℓ', hbar: 'ℏ', Re: 'ℜ', Im: 'ℑ', aleph: 'ℵ',
  langle: '⟨', rangle: '⟩', lceil: '⌈', rceil: '⌉', lfloor: '⌊', rfloor: '⌋', lbrace: '{', rbrace: '}',
  Vert: '‖', vert: '|',
}

const BIG_OPS: Record<string, string> = {
  sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭', oint: '∮',
  bigcup: '⋃', bigcap: '⋂', bigoplus: '⨁', bigotimes: '⨂',
}

const NAMED_OPS = new Set([
  'lim', 'limsup', 'liminf', 'max', 'min', 'sup', 'inf', 'arg', 'det', 'dim', 'exp', 'gcd',
  'hom', 'ker', 'lg', 'ln', 'log', 'Pr', 'sin', 'cos', 'tan', 'cot', 'sec', 'csc',
  'arcsin', 'arccos', 'arctan', 'sinh', 'cosh', 'tanh', 'deg', 'mod', 'rank', 'tr', 'argmin', 'argmax',
])

const LIMIT_OPS = new Set(['lim', 'limsup', 'liminf', 'max', 'min', 'sup', 'inf', 'argmin', 'argmax'])

const ACCENTS: Record<string, string> = {
  hat: '^', widehat: '^', tilde: '~', widetilde: '~', bar: '¯', overline: '‾',
  vec: '→', dot: '˙', ddot: '¨', check: 'ˇ', breve: '˘', acute: '´', grave: '`',
}

const SPACING: Record<string, string> = {
  ',': '0.167em', ':': '0.222em', ';': '0.278em', '!': '-0.167em',
  quad: '1em', qquad: '2em', ' ': '0.25em',
}

const BLACKBOARD: Record<string, string> = {
  R: 'ℝ', Z: 'ℤ', N: 'ℕ', Q: 'ℚ', C: 'ℂ', E: '𝔼', P: 'ℙ', F: '𝔽', H: 'ℍ',
}

const MATRIX_FENCES: Record<string, [string, string] | undefined> = {
  matrix: undefined,
  pmatrix: ['(', ')'],
  bmatrix: ['[', ']'],
  Bmatrix: ['{', '}'],
  vmatrix: ['|', '|'],
  Vmatrix: ['‖', '‖'],
  cases: ['{', ''],
  aligned: undefined,
  align: undefined,
  'align*': undefined,
  gather: undefined,
  gathered: undefined,
}

class TeXParser {
  private pos = 0
  private nodeCount = 0

  constructor(private readonly src: string, private readonly display: boolean) {}

  private tick(): void {
    this.nodeCount += 1
    if (this.nodeCount > MAX_NODES) throw new Error('TEX_NODE_LIMIT')
  }

  private skipSpace(): void {
    while (this.pos < this.src.length && /\s/.test(this.src[this.pos]!)) this.pos += 1
  }

  parseSequence(stopAt?: (ch: string) => boolean, depth = 0): MathNode[] {
    if (depth > MAX_DEPTH) throw new Error('TEX_DEPTH_LIMIT')
    const nodes: MathNode[] = []
    while (this.pos < this.src.length) {
      this.skipSpace()
      if (this.pos >= this.src.length) break
      const ch = this.src[this.pos]!
      if (ch === '}' || (stopAt && stopAt(ch))) break
      if (ch === '&') break
      if (ch === '\\') {
        const next = this.src[this.pos + 1]
        if (next === '\\') break
        if (next === 'e' && this.src.startsWith('\\end{', this.pos)) break
        if (next === 'r' && this.src.startsWith('\\right', this.pos) && !/[A-Za-z]/.test(this.src[this.pos + 6] ?? '')) break
      }
      const base = this.parseAtom(depth + 1)
      if (!base) break
      nodes.push(this.parseScripts(base, depth + 1))
    }
    return nodes
  }

  private wrap(nodes: MathNode[]): MathNode {
    this.tick()
    if (nodes.length === 1) return nodes[0]!
    return { tag: 'mrow', children: nodes }
  }

  private readCommand(): string {
    this.pos += 1 // skip '\'
    if (this.pos >= this.src.length) return ''
    const first = this.src[this.pos]!
    if (!/[A-Za-z]/.test(first)) {
      this.pos += 1
      return first
    }
    const start = this.pos
    while (this.pos < this.src.length && /[A-Za-z*]/.test(this.src[this.pos]!)) this.pos += 1
    return this.src.slice(start, this.pos)
  }

  private readRawBraceGroup(): string {
    this.skipSpace()
    if (this.src[this.pos] !== '{') {
      const ch = this.src[this.pos] ?? ''
      if (ch) this.pos += 1
      return ch
    }
    this.pos += 1
    let depth = 1
    const start = this.pos
    while (this.pos < this.src.length && depth > 0) {
      const ch = this.src[this.pos]!
      if (ch === '\\' && this.pos + 1 < this.src.length) {
        this.pos += 2
        continue
      }
      if (ch === '{') depth += 1
      else if (ch === '}') depth -= 1
      if (depth > 0) this.pos += 1
    }
    const content = this.src.slice(start, this.pos)
    if (this.src[this.pos] === '}') this.pos += 1
    return content
  }

  private readArg(depth: number): MathNode {
    this.skipSpace()
    if (this.src[this.pos] === '{') {
      this.pos += 1
      const inner = this.parseSequence(undefined, depth + 1)
      if (this.src[this.pos] !== '}') throw new Error('TEX_UNCLOSED_BRACE')
      this.pos += 1
      return this.wrap(inner)
    }
    const atom = this.parseAtom(depth + 1)
    if (!atom) return { tag: 'mrow', children: [] }
    return atom
  }

  private readOptionalBracket(depth: number): MathNode | undefined {
    this.skipSpace()
    if (this.src[this.pos] !== '[') return undefined
    this.pos += 1
    const inner = this.parseSequence(ch => ch === ']', depth + 1)
    if (this.src[this.pos] !== ']') throw new Error('TEX_UNCLOSED_BRACKET')
    this.pos += 1
    return this.wrap(inner)
  }

  private readDelimiter(): string {
    this.skipSpace()
    const ch = this.src[this.pos]
    if (!ch) return ''
    if (ch === '.') {
      this.pos += 1
      return ''
    }
    if (ch === '\\') {
      const cmd = this.readCommand()
      if (cmd === '{' || cmd === '}') return cmd
      if (cmd === '|') return '‖'
      if (SYMBOLS[cmd]) return SYMBOLS[cmd]
      return cmd
    }
    this.pos += 1
    return ch
  }

  private parseAtom(depth: number): MathNode | undefined {
    if (depth > MAX_DEPTH) throw new Error('TEX_DEPTH_LIMIT')
    this.skipSpace()
    if (this.pos >= this.src.length) return undefined
    const ch = this.src[this.pos]!
    if (ch === '{') {
      this.pos += 1
      const inner = this.parseSequence(undefined, depth + 1)
      if (this.src[this.pos] !== '}') throw new Error('TEX_UNCLOSED_BRACE')
      this.pos += 1
      return this.wrap(inner)
    }
    if (ch === '\\') {
      return this.parseCommand(depth)
    }
    if (/[0-9]/.test(ch)) {
      const start = this.pos
      while (this.pos < this.src.length && /[0-9.]/.test(this.src[this.pos]!)) this.pos += 1
      this.tick()
      return { tag: 'mn', text: this.src.slice(start, this.pos) }
    }
    if (/[A-Za-z]/.test(ch)) {
      this.pos += 1
      this.tick()
      return { tag: 'mi', text: ch }
    }
    if (ch === '\'' ) {
      let primes = ''
      while (this.pos < this.src.length && this.src[this.pos] === '\'') { primes += '′'; this.pos += 1 }
      this.tick()
      return { tag: 'mo', text: primes }
    }
    this.pos += 1
    this.tick()
    return { tag: 'mo', text: ch === '-' ? '−' : ch }
  }

  private parseCommand(depth: number): MathNode | undefined {
    const cmd = this.readCommand()
    if (!cmd) return undefined
    this.tick()
    if (SPACING[cmd]) return { tag: 'mspace', width: SPACING[cmd] }
    if (cmd === '{' || cmd === '}' || cmd === '%' || cmd === '$' || cmd === '#' || cmd === '&' || cmd === '_') {
      return { tag: 'mo', text: cmd }
    }
    if (cmd === '|') return { tag: 'mo', text: '‖' }
    if (GREEK[cmd]) return { tag: 'mi', text: GREEK[cmd] }
    if (SYMBOLS[cmd]) return { tag: 'mo', text: SYMBOLS[cmd] }
    if (BIG_OPS[cmd]) return { tag: 'mo', text: BIG_OPS[cmd], largeop: true }
    if (NAMED_OPS.has(cmd)) return { tag: 'mi', text: cmd, variant: 'normal' }
    if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
      const num = this.readArg(depth)
      const den = this.readArg(depth)
      return { tag: 'mfrac', num, den }
    }
    if (cmd === 'binom' || cmd === 'dbinom' || cmd === 'tbinom') {
      const num = this.readArg(depth)
      const den = this.readArg(depth)
      return {
        tag: 'mrow',
        children: [
          { tag: 'mo', text: '(', fence: true },
          { tag: 'mfrac', num, den, linethickness: '0' },
          { tag: 'mo', text: ')', fence: true },
        ],
      }
    }
    if (cmd === 'sqrt') {
      const idx = this.readOptionalBracket(depth)
      const base = this.readArg(depth)
      return idx ? { tag: 'mroot', base, index: idx } : { tag: 'msqrt', child: base }
    }
    if (ACCENTS[cmd]) {
      const base = this.readArg(depth)
      return { tag: 'mover', base, over: { tag: 'mo', text: ACCENTS[cmd] } }
    }
    if (cmd === 'underline') {
      const base = this.readArg(depth)
      return { tag: 'munder', base, under: { tag: 'mo', text: '_' } }
    }
    if (cmd === 'overset') {
      const over = this.readArg(depth)
      const base = this.readArg(depth)
      return { tag: 'mover', base, over }
    }
    if (cmd === 'underset') {
      const under = this.readArg(depth)
      const base = this.readArg(depth)
      return { tag: 'munder', base, under }
    }
    if (cmd === 'text' || cmd === 'textrm' || cmd === 'mathrm' || cmd === 'operatorname') {
      const raw = this.readRawBraceGroup()
      return cmd === 'operatorname'
        ? { tag: 'mi', text: raw, variant: 'normal' }
        : { tag: 'mtext', text: raw }
    }
    if (cmd === 'mathbf' || cmd === 'boldsymbol' || cmd === 'bm') {
      const inner = this.readArg(depth)
      return applyVariant(inner, 'bold')
    }
    if (cmd === 'mathit') {
      return this.readArg(depth)
    }
    if (cmd === 'mathbb') {
      const raw = this.readRawBraceGroup()
      const mapped = [...raw].map(c => BLACKBOARD[c] ?? c).join('')
      return { tag: 'mi', text: mapped, variant: 'double-struck' }
    }
    if (cmd === 'mathcal') {
      const raw = this.readRawBraceGroup()
      return { tag: 'mi', text: raw, variant: 'script' }
    }
    if (cmd === 'left') {
      const leftDelim = this.readDelimiter()
      const inner = this.parseSequence(undefined, depth + 1)
      let rightDelim = ''
      if (this.src.startsWith('\\right', this.pos)) {
        this.readCommand()
        rightDelim = this.readDelimiter()
      } else {
        throw new Error('TEX_UNCLOSED_LEFT')
      }
      const children: MathNode[] = []
      if (leftDelim) children.push({ tag: 'mo', text: leftDelim, fence: true })
      children.push(...inner)
      if (rightDelim) children.push({ tag: 'mo', text: rightDelim, fence: true })
      return { tag: 'mrow', children }
    }
    if (cmd === 'begin') {
      const env = this.readRawBraceGroup().trim()
      if (!Object.hasOwn(MATRIX_FENCES, env)) throw new Error('TEX_UNSUPPORTED_ENV')
      const rows: MathNode[][] = []
      let currentRow: MathNode[] = []
      let closed = false
      while (this.pos < this.src.length) {
        this.skipSpace()
        if (this.src.startsWith('\\end{', this.pos)) {
          this.readCommand()
          const endEnv = this.readRawBraceGroup().trim()
          if (endEnv !== env) throw new Error('TEX_MISMATCHED_ENV')
          closed = true
          break
        }
        const cellNodes = this.parseSequence(undefined, depth + 1)
        currentRow.push(this.wrap(cellNodes))
        this.skipSpace()
        if (this.src[this.pos] === '&') {
          this.pos += 1
          continue
        }
        if (this.src.startsWith('\\\\', this.pos)) {
          this.pos += 2
          // Skip optional row spacing like \\[4pt]
          if (this.src[this.pos] === '[') {
            while (this.pos < this.src.length && this.src[this.pos] !== ']') this.pos += 1
            if (this.src[this.pos] === ']') this.pos += 1
          }
          rows.push(currentRow)
          currentRow = []
          continue
        }
        if (this.src.startsWith('\\end{', this.pos)) continue
        if (this.pos >= this.src.length) throw new Error('TEX_UNCLOSED_ENV')
      }
      if (!closed) throw new Error('TEX_UNCLOSED_ENV')
      if (currentRow.length > 0) rows.push(currentRow)
      const table: MathNode = { tag: 'mtable', rows }
      const fences = MATRIX_FENCES[env]
      if (!fences) return table
      const children: MathNode[] = []
      if (fences[0]) children.push({ tag: 'mo', text: fences[0], fence: true })
      children.push(table)
      if (fences[1]) children.push({ tag: 'mo', text: fences[1], fence: true })
      return { tag: 'mrow', children }
    }
    if (cmd === 'displaystyle' || cmd === 'textstyle' || cmd === 'scriptstyle' || cmd === 'limits' || cmd === 'nolimits') {
      return this.parseAtom(depth + 1)
    }
    throw new Error(`TEX_UNKNOWN_CMD:${cmd}`)
  }

  private parseScripts(base: MathNode, depth: number): MathNode {
    let sub: MathNode | undefined
    let sup: MathNode | undefined
    while (this.pos < this.src.length) {
      this.skipSpace()
      const ch = this.src[this.pos]
      if (ch === '_' && sub === undefined) {
        this.pos += 1
        sub = this.readArg(depth)
      } else if (ch === '^' && sup === undefined) {
        this.pos += 1
        sup = this.readArg(depth)
      } else {
        break
      }
    }
    if (!sub && !sup) return base
    const useUnderOver = this.display && (
      (base.tag === 'mo' && base.largeop === true)
      || (base.tag === 'mi' && LIMIT_OPS.has(base.text))
    )
    this.tick()
    if (sub && sup) {
      return useUnderOver
        ? { tag: 'munderover', base, under: sub, over: sup }
        : { tag: 'msubsup', base, sub, sup }
    }
    if (sub) return useUnderOver ? { tag: 'munder', base, under: sub } : { tag: 'msub', base, sub }
    return useUnderOver ? { tag: 'mover', base, over: sup! } : { tag: 'msup', base, sup: sup! }
  }
}

function applyVariant(node: MathNode, variant: 'bold'): MathNode {
  if (node.tag === 'mi') return { ...node, variant }
  if (node.tag === 'mrow') return { ...node, children: node.children.map(child => applyVariant(child, variant)) }
  return node
}

/** Parse bounded TeX into a pure MathML AST; returns undefined on unsupported/malformed input. */
export function parseTeXToMathML(source: string, display = false): MathNode | undefined {
  const trimmed = source.trim()
  if (!trimmed || trimmed.length > MAX_TEX_CHARS) return undefined
  try {
    const parser = new TeXParser(trimmed, display)
    const nodes = parser.parseSequence(undefined, 0)
    if (nodes.length === 0) return undefined
    // Trailing unexpected tokens mean malformed TeX -> fall back to raw source.
    if ((parser as unknown as { pos: number }).pos < trimmed.length) return undefined
    return nodes.length === 1 ? nodes[0]! : { tag: 'mrow', children: nodes }
  } catch {
    return undefined
  }
}

function renderMathNode(React: ClientReact, node: MathNode, key: string): unknown {
  const h = React.createElement
  switch (node.tag) {
    case 'mrow':
      return h('mrow', { key }, ...node.children.map((c, i) => renderMathNode(React, c, `${key}-${i}`)))
    case 'mi':
      return h('mi', node.variant ? { key, mathvariant: node.variant } : { key }, node.text)
    case 'mn':
      return h('mn', { key }, node.text)
    case 'mo':
      return h('mo', node.fence ? { key, fence: 'true' } : { key }, node.text)
    case 'mtext':
      return h('mtext', { key }, node.text)
    case 'mspace':
      return h('mspace', { key, width: node.width })
    case 'mfrac':
      return h(
        'mfrac',
        node.linethickness !== undefined ? { key, linethickness: node.linethickness } : { key },
        renderMathNode(React, node.num, `${key}-n`),
        renderMathNode(React, node.den, `${key}-d`),
      )
    case 'msqrt':
      return h('msqrt', { key }, renderMathNode(React, node.child, `${key}-c`))
    case 'mroot':
      return h('mroot', { key }, renderMathNode(React, node.base, `${key}-b`), renderMathNode(React, node.index, `${key}-i`))
    case 'msub':
      return h('msub', { key }, renderMathNode(React, node.base, `${key}-b`), renderMathNode(React, node.sub, `${key}-s`))
    case 'msup':
      return h('msup', { key }, renderMathNode(React, node.base, `${key}-b`), renderMathNode(React, node.sup, `${key}-p`))
    case 'msubsup':
      return h(
        'msubsup',
        { key },
        renderMathNode(React, node.base, `${key}-b`),
        renderMathNode(React, node.sub, `${key}-s`),
        renderMathNode(React, node.sup, `${key}-p`),
      )
    case 'munder':
      return h('munder', { key }, renderMathNode(React, node.base, `${key}-b`), renderMathNode(React, node.under, `${key}-u`))
    case 'mover':
      return h('mover', { key }, renderMathNode(React, node.base, `${key}-b`), renderMathNode(React, node.over, `${key}-o`))
    case 'munderover':
      return h(
        'munderover',
        { key },
        renderMathNode(React, node.base, `${key}-b`),
        renderMathNode(React, node.under, `${key}-u`),
        renderMathNode(React, node.over, `${key}-o`),
      )
    case 'mtable':
      return h(
        'mtable',
        { key },
        ...node.rows.map((row, rIdx) =>
          h('mtr', { key: `${key}-r${rIdx}` },
            ...row.map((cell, cIdx) => h('mtd', { key: `${key}-r${rIdx}c${cIdx}` }, renderMathNode(React, cell, `${key}-${rIdx}-${cIdx}`))))),
      )
  }
}

/** Render TeX as pure-React native MathML without dangerouslySetInnerHTML. */
export function renderMathElement(React: ClientReact, source: string, display: boolean, key: string): unknown {
  const ast = parseTeXToMathML(source, display)
  if (!ast) return undefined
  return React.createElement(
    'math',
    {
      key,
      xmlns: 'http://www.w3.org/1998/Math/MathML',
      display: display ? 'block' : 'inline',
      className: display ? 'agMathMl isDisplay' : 'agMathMl',
    },
    renderMathNode(React, ast, `${key}-m`),
  )
}
