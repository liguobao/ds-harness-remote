import { URL } from 'node:url'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import {
  THEME_PALETTE_IDS,
  buildThemeFromPalette,
  chartSeriesPalette,
  DEFAULT_THEME_PALETTE,
  hexRelativeLuminance,
  terminalSelectionTokens,
} from '../src/ui/theme'
import {
  mermaidCacheKey,
  mermaidLabelInk,
  mermaidSeriesPalette,
  mermaidThemeFor,
  type MermaidTheme,
} from '../src/ui/mermaid/mermaid-theme'
import { normalizePdfTheme, pdfThemeMessage, pdfThemeScript } from '../src/screens/pdf-theme'
import {
  DONUT_CIRCUMFERENCE,
  HIGH_CONTRAST_DONUT_GAP,
  donutArcs,
} from '../src/screens/bot/chart-arcs'

function contrastRatio(fill: string, ink: string): number {
  const a = hexRelativeLuminance(fill)
  const b = hexRelativeLuminance(ink)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

const NORMAL_MERMAID_SERIES = ['#4D6BFE', '#2BA89A', '#E8893A', '#8B63E8', '#3FAE6A', '#D9577E']

describe('high-contrast Mermaid theme', () => {
  for (const scheme of ['light', 'dark'] as const) {
    it(`keeps the normal palette and gives ${scheme} high contrast a distinct, readable theme`, () => {
      const dark = scheme === 'dark'
      const normalColors = buildThemeFromPalette(DEFAULT_THEME_PALETTE, scheme, false)
      const highColors = buildThemeFromPalette(DEFAULT_THEME_PALETTE, scheme, true)
      const normal = mermaidThemeFor(normalColors, dark, false)
      const high = mermaidThemeFor(highColors, dark, true)

      expect(normal.highContrast).toBe(false)
      expect(normal.series).toEqual(NORMAL_MERMAID_SERIES)
      expect(normal.seriesLabels).toBeUndefined()
      expect(normal.pieTextColor).toBeUndefined()
      expect(mermaidSeriesPalette(dark, false)).toBe(normal.series)

      expect(high.highContrast).toBe(true)
      expect(high.series).toEqual(chartSeriesPalette(scheme, true))
      expect(high.series).not.toEqual(NORMAL_MERMAID_SERIES)
      expect(high.seriesLabels).toHaveLength(high.series.length)
      for (let index = 0; index < high.series.length; index += 1) {
        const fill = high.series[index]!
        const labelInk = high.seriesLabels![index]!
        expect(labelInk).toBe(mermaidLabelInk(fill))
        expect(contrastRatio(fill, labelInk)).toBeGreaterThanOrEqual(4.5)
      }
      expect(high.pieTextColor).toBe(scheme === 'light' ? '#FFFFFF' : '#000000')
      for (const fill of high.series) {
        expect(contrastRatio(fill, high.pieTextColor!)).toBeGreaterThanOrEqual(4.5)
      }

      const source = 'pie\n"A": 1\n"B": 2'
      expect(mermaidCacheKey(source, normal)).not.toBe(mermaidCacheKey(source, high))
      expect(mermaidCacheKey(source, high)).toBe(mermaidCacheKey(source, mermaidThemeFor(highColors, dark, true)))
      expect(mermaidCacheKey('graph TD;A-->B', high)).not.toBe(mermaidCacheKey('graph TD;A-->C', high))
    })
  }

  it('picks black or white from the fill luminance instead of assuming white', () => {
    expect(mermaidLabelInk('#1D4ED8')).toBe('#FFFFFF')
    expect(mermaidLabelInk('#93C5FD')).toBe('#000000')
  })
})

interface FakeSvg {
  viewBox: { baseVal: { width: number; height: number } }
  getBBox: () => { width: number; height: number }
  querySelector: (selector: string) => unknown
  cloneNode: () => { setAttribute: (name: string, value: string) => void; removeAttribute: (name: string) => void }
}

interface RendererHarness {
  render: (id: number, source: string, theme: MermaidTheme) => void
  themeVariables: () => Record<string, unknown> | undefined
  posted: string[]
}

function loadMermaidRenderer(): RendererHarness {
  const posted: string[] = []
  let initialized: { themeVariables?: Record<string, unknown> } | undefined
  let svg: FakeSvg | undefined
  const stage = {
    textContent: '',
    set innerHTML(_value: string) {
      svg = {
        viewBox: { baseVal: { width: 120, height: 80 } },
        getBBox: () => ({ width: 120, height: 80 }),
        // Any object makes the renderer skip the inline-SVG allowlist, which is not under test.
        querySelector: () => ({}),
        cloneNode: () => ({ setAttribute: () => undefined, removeAttribute: () => undefined }),
      }
    },
    querySelector(selector: string) {
      return selector === 'svg' ? svg : null
    },
  }
  const sandbox = {
    window: {
      ReactNativeWebView: { postMessage: (message: string) => posted.push(message) },
    },
    document: { getElementById: () => stage, querySelectorAll: () => [] },
    mermaid: {
      initialize: (config: { themeVariables?: Record<string, unknown> }) => { initialized = config },
      render: async () => ({ svg: '<svg/>' }),
    },
    XMLSerializer: class {
      serializeToString() { return '<svg/>' }
    },
  }
  const source = readFileSync(new URL('../scripts/mermaid-renderer.js', import.meta.url), 'utf8')
  runInNewContext(source, sandbox)
  const window = sandbox.window as typeof sandbox.window & {
    renderMermaid: (id: number, source: string, theme: MermaidTheme) => void
  }
  return {
    render: (id, diagramSource, theme) => window.renderMermaid(id, diagramSource, theme),
    themeVariables: () => initialized?.themeVariables,
    posted,
  }
}

describe('sandboxed Mermaid renderer high contrast', () => {
  it('applies the high-contrast series and luminance-selected label ink to Mermaid theme variables', async () => {
    const harness = loadMermaidRenderer()
    const darkHigh = mermaidThemeFor(buildThemeFromPalette(DEFAULT_THEME_PALETTE, 'dark', true), true, true)
    harness.render(1, 'pie\n"A": 1\n"B": 2', darkHigh)
    await new Promise(resolve => setTimeout(resolve, 0))

    const darkVariables = harness.themeVariables()
    expect(darkVariables).toBeDefined()
    expect(darkVariables!.pie1).toBe(darkHigh.series[0])
    expect(darkVariables!.pieSectionTextColor).toBe('#000000')
    expect(darkVariables!.cScaleLabel0).toBe(darkHigh.seriesLabels![0])
    expect(darkVariables!.pie12).toBe(darkHigh.series[11 % darkHigh.series.length])
    expect(darkVariables!.xyChart).toEqual({ plotColorPalette: darkHigh.series.join(','), backgroundColor: darkHigh.surface })
    expect(harness.posted.some(message => JSON.parse(message).type === 'rendered')).toBe(true)

    const lightHigh = mermaidThemeFor(buildThemeFromPalette(DEFAULT_THEME_PALETTE, 'light', true), false, true)
    harness.render(2, 'pie\n"A": 1\n"B": 2', lightHigh)
    await new Promise(resolve => setTimeout(resolve, 0))

    const lightVariables = harness.themeVariables()
    expect(lightVariables!.pie1).toBe(lightHigh.series[0])
    expect(lightVariables!.pieSectionTextColor).toBe('#FFFFFF')
    expect(lightVariables!.cScaleLabel0).toBe('#FFFFFF')

    const normal = mermaidThemeFor(buildThemeFromPalette(DEFAULT_THEME_PALETTE, 'light', false), false, false)
    harness.render(3, 'pie\n"A": 1\n"B": 2', normal)
    await new Promise(resolve => setTimeout(resolve, 0))

    const normalVariables = harness.themeVariables()
    expect(normalVariables!.pie1).toBe(NORMAL_MERMAID_SERIES[0])
    expect(normalVariables!.pieSectionTextColor).toBe('#FFFFFF')
    expect(normalVariables!.cScaleLabel0).toBe('#FFFFFF')
    expect(normalVariables!.pie7).toBeUndefined()
  })
})

describe('PDF theme bridge', () => {
  it('keeps the legacy scheme string valid and carries highContrast in the object form', () => {
    expect(normalizePdfTheme('dark')).toEqual({ scheme: 'dark', highContrast: false })
    expect(normalizePdfTheme('light')).toEqual({ scheme: 'light', highContrast: false })
    expect(normalizePdfTheme({ scheme: 'dark', highContrast: true })).toEqual({ scheme: 'dark', highContrast: true })
    expect(normalizePdfTheme({ scheme: 'light', highContrast: true })).toEqual({ scheme: 'light', highContrast: true })
    expect(normalizePdfTheme({ scheme: 'light', highContrast: false })).toEqual({ scheme: 'light', highContrast: false })
    expect(normalizePdfTheme({ highContrast: true })).toEqual({ scheme: 'light', highContrast: true })
    expect(normalizePdfTheme(undefined)).toEqual({ scheme: 'light', highContrast: false })
    expect(normalizePdfTheme({ scheme: 'dark' })).toEqual({ scheme: 'dark', highContrast: false })
  })

  it('builds an injectable theme message whose highContrast flag changes the payload', () => {
    expect(pdfThemeMessage('dark', true)).toBe('{"scheme":"dark","highContrast":true}')
    expect(pdfThemeMessage('light', false)).toBe('{"scheme":"light","highContrast":false}')
    expect(pdfThemeScript('dark', true)).toBe('window.setPdfTheme({"scheme":"dark","highContrast":true});')
    expect(pdfThemeScript('dark', true)).not.toBe(pdfThemeScript('dark', false))
    expect(pdfThemeScript('light', true)).not.toContain('undefined')
  })
})

describe('high-contrast terminal selection', () => {
  for (const scheme of ['light', 'dark'] as const) {
    it(`keeps the normal ${scheme} selection behavior and makes high-contrast selection AAA readable`, () => {
      const normalColors = buildThemeFromPalette(DEFAULT_THEME_PALETTE, scheme, false)
      const normal = terminalSelectionTokens(normalColors, false)
      expect(normal.background).toBe(normalColors.primarySoft)
      expect(normal.foreground).toBeUndefined()

      for (const paletteId of THEME_PALETTE_IDS) {
        const colors = buildThemeFromPalette(paletteId, scheme, true)
        const selection = terminalSelectionTokens(colors, true)
        expect(selection.background).toBe(colors.primary)
        expect(selection.foreground).toBe(colors.onPrimary)
        expect(selection.foreground).toBeDefined()
        expect(
          contrastRatio(selection.foreground!, selection.background),
          `${paletteId}:${scheme} terminal selection`,
        ).toBeGreaterThanOrEqual(7.0)
      }
    })
  }
})

describe('donut chart arc gaps', () => {
  it('keeps normal arcs contiguous and preserves proportional boundaries in high contrast', () => {
    const values = [2, 3, 5]
    const total = values.reduce((sum, value) => sum + value, 0)
    const normal = donutArcs(values, 10, false)
    const high = donutArcs(values, 10, true)

    expect(normal.map(arc => arc.at)).toEqual(high.map(arc => arc.at))
    for (let index = 0; index < normal.length; index += 1) {
      const arc = normal[index]!
      expect(arc.length).toBeCloseTo(DONUT_CIRCUMFERENCE * values[index]! / total, 6)
      expect(arc.dashLength).toBe(arc.length)
      expect(arc.dashOffset).toBe(-arc.at)
      if (index > 0) expect(arc.at).toBeCloseTo(normal[index - 1]!.at + normal[index - 1]!.length, 6)
    }

    let drawn = 0
    for (const arc of high) {
      expect(arc.length).toBeGreaterThan(HIGH_CONTRAST_DONUT_GAP * 2)
      expect(arc.dashLength).toBeCloseTo(arc.length - HIGH_CONTRAST_DONUT_GAP, 6)
      expect(arc.dashOffset).toBeCloseTo(-(arc.at + HIGH_CONTRAST_DONUT_GAP / 2), 6)
      drawn += arc.dashLength
    }
    // Only the visible stroke shrinks; each boundary gap is centred and the
    // full circle is still covered once the gaps are counted.
    expect(drawn + HIGH_CONTRAST_DONUT_GAP * high.length).toBeCloseTo(DONUT_CIRCUMFERENCE, 6)
    for (let index = 1; index < high.length; index += 1) {
      const previousEnd = high[index - 1]!.at + high[index - 1]!.length - HIGH_CONTRAST_DONUT_GAP / 2
      const start = high[index]!.at + HIGH_CONTRAST_DONUT_GAP / 2
      expect(start - previousEnd).toBeCloseTo(HIGH_CONTRAST_DONUT_GAP, 6)
    }
  })

  it('leaves tiny high-contrast slices contiguous instead of erasing them', () => {
    const arcs = donutArcs([1, 0.0001], 1, true)
    expect(arcs[0]!.dashLength).toBeCloseTo(arcs[0]!.length - HIGH_CONTRAST_DONUT_GAP, 6)
    expect(arcs[1]!.dashLength).toBe(arcs[1]!.length)
    expect(arcs[1]!.dashOffset).toBe(-arcs[1]!.at)
  })
})
