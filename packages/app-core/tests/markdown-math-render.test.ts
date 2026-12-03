import { describe, expect, it } from 'vitest'
import MarkdownIt from 'markdown-it'
import { installMath } from '../src/ui/markdown-math'
import { preprocessTeX, renderMathSvg } from '../src/ui/math-svg'

describe('markdown math delimiters and TeX preprocessing', () => {
  it('correctly matches TeX delimiters \\( \\) and \\[ \\] alongside $$ and $', () => {
    const parser = new MarkdownIt({ html: false })
    installMath(parser)

    const text = 'Torques \\(\\boldsymbol{\\tau}\\) and \\(\\boldsymbol{\\lambda}\\) with $\\dot{\\mathbf{L}}_c \\neq 0$.\n\n\\[\n\\min_{\\ddot{\\mathbf{q}}} \\frac{1}{2}\n\\]'
    const tokens = parser.parse(text, {})

    const p = tokens.find(t => t.type === 'inline')
    expect(p).toBeDefined()
    const mathInlines = p!.children?.filter(c => c.type === 'math_inline') ?? []
    expect(mathInlines.length).toBe(3)
    expect(mathInlines[0]!.content).toBe('\\boldsymbol{\\tau}')
    expect(mathInlines[0]!.markup).toBe('\\(')
    expect(mathInlines[1]!.content).toBe('\\boldsymbol{\\lambda}')
    expect(mathInlines[1]!.markup).toBe('\\(')
    expect(mathInlines[2]!.content).toBe('\\dot{\\mathbf{L}}_c \\neq 0')
    expect(mathInlines[2]!.markup).toBe('$')

    const mathBlock = tokens.find(t => t.type === 'math_block')
    expect(mathBlock).toBeDefined()
    expect(mathBlock!.content).toContain('\\min_{\\ddot{\\mathbf{q}}}')
  })

  it('preprocesses \\boldsymbol and \\bm to \\mathbf for MathJax compatibility', () => {
    expect(preprocessTeX('\\boldsymbol{\\tau}')).toBe('\\mathbf{\\tau}')
    expect(preprocessTeX('\\boldsymbol{\\lambda}')).toBe('\\mathbf{\\lambda}')
    expect(preprocessTeX('\\bm{x} + \\bm y')).toBe('\\mathbf{x} + \\mathbf{y}')
  })

  it('renders MathJax SVG successfully for formulas with \\boldsymbol without throwing', () => {
    const tau = renderMathSvg('\\boldsymbol{\\tau}', false)
    expect(tau).toBeDefined()
    expect(tau!.xml).toContain('<svg')
    expect(tau!.width).toBeGreaterThan(0)
    expect(tau!.height).toBeGreaterThan(0)

    const lambda = renderMathSvg('\\boldsymbol{\\lambda}', false)
    expect(lambda).toBeDefined()
    expect(lambda!.xml).toContain('<svg')

    const qp = renderMathSvg('\\min_{\\ddot{\\mathbf{q}}, \\mathbf{f}} \\frac{1}{2} \\|\\dot{\\mathbf{v}} - \\dot{\\mathbf{v}}^\\text{des}\\|^2_W', true)
    expect(qp).toBeDefined()
    expect(qp!.xml).toContain('<svg')
  })
})
