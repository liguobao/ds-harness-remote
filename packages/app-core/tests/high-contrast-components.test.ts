// Component-level high-contrast behavior: these assert accessibility-relevant
// state changes (disabled/pressed/focus treatment, chart non-color cues,
// boundary presence) that token-matrix tests cannot see, not visual snapshots.
import { describe, expect, it, vi } from 'vitest'
import type { ThemeColors } from '../src/ui/theme'

const harness = vi.hoisted(() => ({
  colors: null as unknown as ThemeColors,
  scheme: 'light' as 'light' | 'dark',
  highContrast: false,
}))

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useRef: <T,>(initial: T) => ({ current: initial }),
    useEffect: () => undefined,
    useState: <T,>(initial: T | (() => T)) => [typeof initial === 'function' ? (initial as () => T)() : initial, () => undefined],
    useMemo: <T,>(factory: () => T) => factory(),
    useCallback: <T,>(fn: T) => fn,
  }
})

vi.mock('react-native', () => ({
  Platform: {
    OS: 'android',
    select: (options: Record<string, unknown>) => options.android ?? options.default,
  },
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    absoluteFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
    hairlineWidth: 0.5,
  },
  Animated: {
    Value: class {
      value: number
      constructor(value: number) {
        this.value = value
      }

      setValue(value: number) {
        this.value = value
      }

      interpolate() {
        return 0
      }
    },
    View: 'Animated.View',
    Text: 'Animated.Text',
    timing: () => ({ start: () => undefined, stop: () => undefined }),
  },
  Easing: {
    out: () => () => 0,
    cubic: () => 0,
    linear: () => 0,
  },
  Pressable: 'Pressable',
  View: 'View',
  Text: 'Text',
  TextInput: 'TextInput',
  ScrollView: 'ScrollView',
  ActivityIndicator: 'ActivityIndicator',
  RefreshControl: 'RefreshControl',
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => true,
    isHighTextContrastEnabled: async () => false,
    isDarkerSystemColorsEnabled: async () => false,
    addEventListener: () => ({ remove: () => undefined }),
  },
}))

vi.mock('expo-blur', () => ({
  BlurView: 'BlurView',
  BlurTargetView: 'BlurTargetView',
}))

vi.mock('expo-clipboard', () => ({}))

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}))

vi.mock('react-native-svg', () => ({
  default: 'Svg',
  Circle: 'Circle',
  Line: 'Line',
  Path: 'Path',
  Rect: 'Rect',
  G: 'G',
  Defs: 'Defs',
  Stop: 'Stop',
  Mask: 'Mask',
  Text: 'SvgText',
}))

vi.mock('lucide-react-native', () => ({
  Activity: 'Activity',
  AlertCircle: 'AlertCircle',
  ArrowLeft: 'ArrowLeft',
  ChevronDown: 'ChevronDown',
  ChevronLeft: 'ChevronLeft',
  ChevronRight: 'ChevronRight',
  RefreshCw: 'RefreshCw',
  WifiOff: 'WifiOff',
}))

vi.mock('../src/ui/use-reduce-motion', () => ({
  useReduceMotion: () => true,
}))

vi.mock('../src/ui/haptics', () => ({
  triggerLightHaptic: vi.fn(),
}))

vi.mock('../src/ui/theme-context', () => ({
  useTheme: () => ({
    colors: harness.colors,
    scheme: harness.scheme,
    highContrast: harness.highContrast,
    paletteId: 'blue',
    appearance: undefined,
  }),
}))

vi.mock('../src/ui/use-themed-styles', () => ({
  useThemedStyles: <T,>(factory: (colors: ThemeColors) => T) => factory(harness.colors),
}))

vi.mock('../src/ui/responsive', () => ({
  resolveTopInset: (inset: number) => inset,
  DRAWER_FULL_CONTENT_MAX_WIDTH: 560,
}))

import { buildThemeFromPalette } from '../src/ui/theme'
import { Button, Field, GroupCard } from '../src/ui/components'
import { createStyles as createDrawerStyles } from '../src/screens/host-sessions-drawer/styles'
import { Toggle } from '../src/ui/toggle'
import { ThemedTextInput } from '../src/ui/themed-text-input'
import { DshFileTypeIcon } from '../src/ui/dsh-icons'
import { getDshCategoryTheme } from '../src/ui/file-glyph'
import { CHARACTER_COLORS, resolveAvatarFill } from '../src/screens/bot/avatar-look'
import { BotChart } from '../src/screens/bot/view-chart'
import { viewScope } from '../src/vendor/ds-bot/views.js'

interface RenderedNode {
  type?: unknown
  props?: Record<string, unknown>
}

function expandNode(node: unknown): unknown {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expandNode)
  const el = node as RenderedNode
  if (typeof el.type === 'function') {
    const rendered = (el.type as (props: Record<string, unknown>) => unknown)(el.props ?? {})
    return expandNode(rendered)
  }
  if (el.props && 'children' in el.props) {
    return {
      ...el,
      props: {
        ...el.props,
        children: expandNode(el.props.children),
      },
    }
  }
  return el
}

function flattenStyle(style: unknown): Record<string, unknown> {
  if (typeof style === 'function') return flattenStyle((style as (state: { pressed: boolean }) => unknown)({ pressed: false }))
  if (Array.isArray(style)) {
    return style.reduce<Record<string, unknown>>((acc, item) => ({ ...acc, ...flattenStyle(item) }), {})
  }
  if (style !== null && typeof style === 'object') {
    return style as Record<string, unknown>
  }
  return {}
}

function findNodes(node: unknown, targetType: unknown, out: RenderedNode[] = []): RenderedNode[] {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findNodes(child, targetType, out)
    return out
  }
  const el = node as RenderedNode
  if (el.type === targetType) out.push(el)
  if (el.props && 'children' in el.props) {
    findNodes(el.props.children, targetType, out)
  }
  return out
}

function setTheme(scheme: 'light' | 'dark', highContrast: boolean): ThemeColors {
  harness.scheme = scheme
  harness.highContrast = highContrast
  harness.colors = buildThemeFromPalette('blue', scheme, highContrast)
  return harness.colors
}

describe('high-contrast component branches', () => {
  it('draws GroupCard boundaries with the outline token only in high contrast', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const normal = setTheme(scheme, false)
      const normalTree = expandNode(GroupCard({ children: 'x' }))
      const normalStyle = flattenStyle(findNodes(normalTree, 'View')[0]?.props?.style)
      expect(normalStyle.borderWidth, `${scheme} normal`).toBe(0.5)
      expect(normalStyle.borderColor).toBe(normal.separator)

      const hc = setTheme(scheme, true)
      const hcTree = expandNode(GroupCard({ children: 'x' }))
      const hcStyle = flattenStyle(findNodes(hcTree, 'View')[0]?.props?.style)
      // HC outline and separator share a value in the neutral tables, so the
      // width change is the behavioral signal; color identity is asserted
      // against precision already covered by the token matrix tests.
      expect(hcStyle.borderWidth, `${scheme} hc`).toBe(hc.outlineWidth)
      expect(hcStyle.borderColor).toBe(hc.outline)

      const raisedTree = expandNode(GroupCard({ children: 'x', raised: true }))
      const raisedStyle = flattenStyle(findNodes(raisedTree, 'View')[0]?.props?.style)
      expect(raisedStyle.borderWidth, `${scheme} hc raised`).toBe(hc.outlineWidth)
      expect(raisedStyle.borderColor).toBe(hc.outline)
    }
  })

  it('renders a disabled Button with token colors instead of an opacity wash in high contrast', () => {
    const hc = setTheme('dark', true)
    const hcTree = expandNode(Button({ label: 'Send', onPress: () => undefined, disabled: true }))
    const hcPressable = findNodes(hcTree, 'Pressable')[0]!
    const hcStyle = flattenStyle(hcPressable.props?.style)
    expect(hcStyle.backgroundColor).toBe(hc.surfaceStrong)
    expect(hcStyle.opacity).toBeUndefined()
    const hcText = findNodes(hcTree, 'Text')[0]!
    expect(flattenStyle(hcText.props?.style).color).toBe(hc.disabled)

    const normal = setTheme('dark', false)
    const normalTree = expandNode(Button({ label: 'Send', onPress: () => undefined, disabled: true }))
    const normalStyle = flattenStyle(findNodes(normalTree, 'Pressable')[0]!.props?.style)
    expect(normalStyle.backgroundColor).toBe(normal.primary)
    expect(normalStyle.opacity).toBe(0.52)
  })

  it('wires selection and cursor colors on the shared Field input', () => {
    const hc = setTheme('light', true)
    const onFocus = vi.fn()
    const tree = expandNode(Field({ label: 'Name', onFocus }))
    const input = findNodes(tree, 'TextInput')[0]!
    expect(input.props?.selectionColor).toBe(hc.selectionBg)
    expect(input.props?.cursorColor).toBe(hc.focusRing)
    expect(typeof input.props?.onFocus).toBe('function')
    expect(typeof input.props?.onBlur).toBe('function')
    // The focus wrapper must still forward the caller's handlers.
    ;(input.props?.onFocus as (event: unknown) => void)({})
    expect(onFocus).toHaveBeenCalledTimes(1)
  })

  it('preserves validation and forwards native focus events through themed inputs', () => {
    const hc = setTheme('dark', true)
    const onFocus = vi.fn()
    const onBlur = vi.fn()
    const input = ThemedTextInput({ invalid: true, onFocus, onBlur, style: { borderColor: hc.border } })
    const props = findNodes(input, 'TextInput')[0]!.props!
    expect(flattenStyle(props.style).borderColor).toBe(hc.danger)
    expect(props.selectionColor).toBe(hc.selectionBg)
    expect(props.cursorColor).toBe(hc.focusRing)
    const event = { nativeEvent: { target: 1 } }
    for (const handler of [props.onFocus, props.onBlur]) (handler as (event: unknown) => void)(event)
    expect(onFocus).toHaveBeenCalledWith(event)
    expect(onBlur).toHaveBeenCalledWith(event)
  })

  it('defaults the cursor to the theme focus color in normal themes and honors an explicit color', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const normal = setTheme(scheme, false)
      const defaultProps = findNodes(ThemedTextInput({}), 'TextInput')[0]!.props!
      expect(defaultProps.cursorColor, `${scheme} default`).toBe(normal.focusRing ?? normal.primary)
      const explicitProps = findNodes(ThemedTextInput({ cursorColor: normal.accent }), 'TextInput')[0]!.props!
      expect(explicitProps.cursorColor, `${scheme} explicit`).toBe(normal.accent)

      const hc = setTheme(scheme, true)
      const hcProps = findNodes(ThemedTextInput({ cursorColor: hc.accent }), 'TextInput')[0]!.props!
      expect(hcProps.cursorColor, `${scheme} hc overrides explicit`).toBe(hc.focusRing)
    }
  })

  it('keeps the disabled Toggle opacity floor at 0.75 in high contrast', () => {
    setTheme('dark', true)
    const hcTree = expandNode(Toggle({ value: true, disabled: true }))
    expect(flattenStyle(findNodes(hcTree, 'Pressable')[0]?.props?.style).opacity).toBe(0.75)

    setTheme('dark', false)
    const normalTree = expandNode(Toggle({ value: true, disabled: true }))
    expect(flattenStyle(findNodes(normalTree, 'Pressable')[0]?.props?.style).opacity).toBe(0.5)
  })

  it('passes high contrast through DshFileTypeIcon to the category theme', () => {
    // DshFileTypeIcon is memo()-wrapped; unwrap to the inner component.
    const iconFn = (DshFileTypeIcon as unknown as { type: (props: Record<string, unknown>) => unknown }).type
    setTheme('light', true)
    const hcTree = expandNode(iconFn({ path: 'sheet.xlsx', scheme: 'light', highContrast: true }))
    const hcFill = findNodes(hcTree, 'Path')[0]?.props?.fill
    expect(hcFill).toBe(getDshCategoryTheme('excel', 'light', true).color)

    const normalTree = expandNode(iconFn({ path: 'sheet.xlsx', scheme: 'light' }))
    expect(findNodes(normalTree, 'Path')[0]?.props?.fill).toBe(getDshCategoryTheme('excel', 'light').color)
    expect(hcFill).not.toBe(getDshCategoryTheme('excel', 'light').color)
  })

  it('deepens avatar fills to at least 3:1 against the high-contrast canvas', () => {
    const luminance = (hex: string): number => {
      const clean = hex.replace(/^#/, '')
      const [r, g, b] = [0, 2, 4].map(i => {
        const channel = Number.parseInt(clean.slice(i, i + 2), 16) / 255
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
      }) as [number, number, number]
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const ratio = (a: string, b: string): number => {
      const la = luminance(a)
      const lb = luminance(b)
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
    }
    for (const color of [...CHARACTER_COLORS, 'deepseek']) {
      expect(ratio(resolveAvatarFill(color, 'light', true), '#FFFFFF'), `${color} light hc`).toBeGreaterThanOrEqual(3.0)
      expect(ratio(resolveAvatarFill(color, 'dark', true), '#000000'), `${color} dark hc`).toBeGreaterThanOrEqual(3.0)
    }
  })

  it('adds dash patterns and markers to BotChart lines only in high contrast', () => {
    const lineNode = {
      kind: 'line',
      categories: ['A', 'B'],
      series: [
        { name: 'one', values: [1, 3] },
        { name: 'two', values: [2, 4] },
      ],
    }
    const node = lineNode as never
    const scope = viewScope({} as never)

    setTheme('light', true)
    const hcTree = expandNode(BotChart({ node, scope }))
    const hcPaths = findNodes(hcTree, 'Path')
    expect(hcPaths.length).toBeGreaterThanOrEqual(2)
    // Series 0 keeps a solid line by design; later series get dash patterns.
    expect(hcPaths[0]?.props?.strokeDasharray).toEqual([])
    expect(hcPaths[1]?.props?.strokeDasharray).toEqual([7, 3])
    // Series markers exist only in high contrast (3px circles per point).
    const hcCircles = findNodes(hcTree, 'Circle').filter(c => c.props?.r === 3)
    expect(hcCircles.length).toBe(4)

    setTheme('light', false)
    const normalTree = expandNode(BotChart({ node, scope }))
    for (const path of findNodes(normalTree, 'Path')) {
      expect(path.props?.strokeDasharray).toBeUndefined()
    }
    expect(findNodes(normalTree, 'Circle').filter(c => c.props?.r === 3)).toHaveLength(0)

    // Bar mode gets an outline stroke in high contrast instead of markers.
    const barNode = { ...lineNode, kind: 'bar' } as never
    setTheme('light', true)
    const hcBarTree = expandNode(BotChart({ node: barNode, scope }))
    const hcRects = findNodes(hcBarTree, 'Rect')
    expect(hcRects.length).toBeGreaterThanOrEqual(2)
    for (const rect of hcRects) {
      expect(rect.props?.strokeWidth).toBe(1)
      expect(rect.props?.stroke).toBeTruthy()
    }
    setTheme('light', false)
    const normalBarTree = expandNode(BotChart({ node: barNode, scope }))
    for (const rect of findNodes(normalBarTree, 'Rect')) {
      expect(rect.props?.stroke).toBeUndefined()
      expect(rect.props?.strokeWidth).toBe(0)
    }
  })

  it('keeps border widths numeric across overflow-hidden drawer row state toggles', () => {
    const isBorderWidthKey = (key: string) => /^border(?:Top|Right|Bottom|Left|Start|End)?Width$/.test(key)
    for (const scheme of ['light', 'dark'] as const) {
      for (const highContrast of [false, true] as const) {
        const colors = setTheme(scheme, highContrast)
        const styles = createDrawerStyles(colors)
        const label = `${scheme} hc=${highContrast}`

        // workspaceRow toggles between workspaceRowCardTop (expanded) and workspaceRowCardSingle (collapsed).
        expect(styles.workspaceRow.overflow, label).toBe('hidden')
        const expanded = flattenStyle([styles.workspaceRow, styles.workspaceRowCardTop])
        const collapsed = flattenStyle([styles.workspaceRow, styles.workspaceRowCardSingle])
        for (const key of Object.keys(expanded).filter(isBorderWidthKey)) {
          expect(typeof collapsed[key], `${label} workspaceRow.${key}`).toBe('number')
          expect(Number.isFinite(collapsed[key]), `${label} workspaceRow.${key}`).toBe(true)
        }
        expect(expanded.borderBottomWidth, label).toBe(0)
        expect(collapsed.borderBottomWidth, label).toBe(colors.outlineWidth)

        // sessionRow toggles conditional modifiers; none may introduce a border*Width absent from the base style
        // or mix shorthand borderWidth with per-edge widths.
        expect(styles.sessionRow.overflow, label).toBe('hidden')
        const baseRow = styles.sessionRow as Record<string, unknown>
        const modifiers: Array<[string, Record<string, unknown>]> = [
          ['groupedSessionRow', styles.groupedSessionRow as Record<string, unknown>],
          ['groupedSessionTop', styles.groupedSessionTop as Record<string, unknown>],
          ['groupedSessionBottom', styles.groupedSessionBottom as Record<string, unknown>],
          ['sessionRowCardTop', styles.sessionRowCardTop as Record<string, unknown>],
          ['sessionRowSelected', styles.sessionRowSelected as Record<string, unknown>],
          ['sessionRowDragging', styles.sessionRowDragging as Record<string, unknown>],
          ['dropTargetAbove', styles.dropTargetAbove as Record<string, unknown>],
          ['dropTargetBelow', styles.dropTargetBelow as Record<string, unknown>],
        ]
        for (const [name, mod] of modifiers) {
          expect(mod.borderWidth, `${label} ${name} must not use shorthand borderWidth`).toBeUndefined()
          for (const key of Object.keys(mod).filter(isBorderWidthKey)) {
            expect(typeof baseRow[key], `${label} sessionRow.${key} (from ${name})`).toBe('number')
            expect(Number.isFinite(baseRow[key]), `${label} sessionRow.${key} (from ${name})`).toBe(true)
          }
        }
        expect(baseRow.borderWidth, `${label} sessionRow must not use shorthand borderWidth`).toBeUndefined()
        if (!highContrast) {
          const selected = flattenStyle([styles.sessionRow, styles.sessionRowSelected])
          expect(selected.borderTopWidth, `${label} normal selected keeps top separator`).toBe(0.5)
        }
      }
    }
  })

  it('keeps borderWidth numeric on overflow-hidden Button variants in high contrast', () => {
    const hc = setTheme('dark', true)
    for (const variant of ['primary', 'quiet', 'inverse'] as const) {
      const enabledTree = expandNode(Button({ label: 'Go', variant, onPress: () => undefined }))
      const enabledStyleFn = findNodes(enabledTree, 'Pressable')[0]!.props!.style as (state: { pressed: boolean }) => unknown
      const resting = flattenStyle(enabledStyleFn({ pressed: false }))
      const pressed = flattenStyle(enabledStyleFn({ pressed: true }))
      expect(resting.borderWidth, `${variant} resting`).toBe(0)
      expect(pressed.borderWidth, `${variant} pressed`).toBe(hc.outlineWidth)

      const disabledTree = expandNode(Button({ label: 'Go', variant, onPress: () => undefined, disabled: true }))
      const disabled = flattenStyle(findNodes(disabledTree, 'Pressable')[0]!.props!.style)
      expect(disabled.borderWidth, `${variant} disabled`).toBe(hc.outlineWidth)
    }
  })
})
