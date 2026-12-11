import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  DEFAULT_BRAND_HEADER_HEIGHT,
  resolveDrawerHeaderMenuAnchor,
  resolveHomeActionsMenuLayout,
} from '../src/ui/home-menu-geometry'

describe('home menu geometry', () => {
  it('resolves drawer header anchor across inline, notch, asymmetric centered, and large-font states', async () => {
    await runScenarios([
      {
        name: 'returns undefined in inline split-pane mode',
        run: () => {
          expect(resolveDrawerHeaderMenuAnchor({
            inline: true,
            fullWidthCentered: false,
            screenWidth: 1024,
            drawerWidth: 320,
            maxCenteredWidth: 560,
            insetsLeft: 0,
            insetsRight: 0,
            topInset: 36,
            brandHeaderHeight: 68,
            headerPaddingBottom: 12,
            menuGap: 8,
          })).toBeUndefined()
        },
      },
      {
        name: 'portrait full-width drawer aligns below header actions at topInset + 64',
        run: () => {
          expect(resolveDrawerHeaderMenuAnchor({
            inline: false,
            fullWidthCentered: false,
            screenWidth: 390,
            drawerWidth: 390,
            maxCenteredWidth: 560,
            insetsLeft: 0,
            insetsRight: 0,
            topInset: 47,
            brandHeaderHeight: 68,
            headerPaddingBottom: 12,
            menuGap: 8,
          })).toEqual({
            left: 0,
            top: 47 + 64,
            width: 390,
            placement: 'below',
          })
        },
      },
      {
        name: 'landscape phone with notch cappedDrawer offsets by insetsLeft',
        run: () => {
          expect(resolveDrawerHeaderMenuAnchor({
            inline: false,
            fullWidthCentered: false,
            screenWidth: 852,
            drawerWidth: 360,
            maxCenteredWidth: 560,
            insetsLeft: 59,
            insetsRight: 59,
            topInset: 0,
            brandHeaderHeight: 68,
            headerPaddingBottom: 12,
            menuGap: 8,
          })).toEqual({
            left: 59,
            top: 64,
            width: 360,
            placement: 'below',
          })
        },
      },
      {
        name: 'asymmetric landscape fullWidthCentered aligns to SafeAreaView centered column',
        run: () => {
          expect(resolveDrawerHeaderMenuAnchor({
            inline: false,
            fullWidthCentered: true,
            screenWidth: 800,
            drawerWidth: 800,
            maxCenteredWidth: 560,
            insetsLeft: 36,
            insetsRight: 48,
            topInset: 24,
            brandHeaderHeight: 68,
            headerPaddingBottom: 12,
            menuGap: 8,
          })).toEqual({
            left: 114,
            top: 24 + 64,
            width: 560,
            placement: 'below',
          })
        },
      },
      {
        name: 'narrow landscape full-width drawer caps width by usableWidth to avoid right inset intrusion',
        run: () => {
          expect(resolveDrawerHeaderMenuAnchor({
            inline: false,
            fullWidthCentered: false,
            screenWidth: 580,
            drawerWidth: 580,
            maxCenteredWidth: 560,
            insetsLeft: 0,
            insetsRight: 48,
            topInset: 0,
            brandHeaderHeight: 68,
            headerPaddingBottom: 12,
            menuGap: 8,
          })).toEqual({
            left: 0,
            top: 64,
            width: 532,
            placement: 'below',
          })
        },
      },
      {
        name: 'large font scale taller brandHeader shifts anchor downward',
        run: () => {
          expect(resolveDrawerHeaderMenuAnchor({
            inline: false,
            fullWidthCentered: false,
            screenWidth: 390,
            drawerWidth: 390,
            maxCenteredWidth: 560,
            insetsLeft: 0,
            insetsRight: 0,
            topInset: 47,
            brandHeaderHeight: 88,
            headerPaddingBottom: 12,
            menuGap: 8,
          })).toEqual({
            left: 0,
            top: 47 + 84,
            width: 390,
            placement: 'below',
          })
        },
      },
      {
        name: 'zero or invalid brandHeaderHeight falls back to DEFAULT_BRAND_HEADER_HEIGHT',
        run: () => {
          for (const badHeight of [0, -10, Number.NaN]) {
            expect(resolveDrawerHeaderMenuAnchor({
              inline: false,
              fullWidthCentered: false,
              screenWidth: 390,
              drawerWidth: 390,
              maxCenteredWidth: 560,
              insetsLeft: 0,
              insetsRight: 0,
              topInset: 20,
              brandHeaderHeight: badHeight,
              headerPaddingBottom: 12,
              menuGap: 8,
            })?.top).toBe(20 + DEFAULT_BRAND_HEADER_HEIGHT - 12 + 8)
          }
        },
      },
    ])
  })

  it('resolves HomeActionsMenu layout across below, no-anchor, short-window, narrow-anchor, and above modes', async () => {
    await runScenarios([
      {
        name: 'below anchor in portrait aligns top-right inside drawer column',
        run: () => {
          const layout = resolveHomeActionsMenuLayout({
            anchor: { left: 0, top: 111, width: 390, placement: 'below' },
            windowWidth: 390,
            windowHeight: 844,
            insetsLeft: 0,
            insetsRight: 0,
            insetsBottom: 34,
            topInset: 47,
            shortWindow: false,
            preferredWidth: 210,
            edgeMargin: 16,
            verticalGap: 8,
          })
          expect(layout).toEqual({
            isAboveAnchor: false,
            width: 210,
            maxHeight: 844 - 111 - 34 - 8,
            top: 111,
            right: 16,
            transformOrigin: 'right top',
          })
        },
      },
      {
        name: 'below anchor in landscape notch cappedDrawer aligns with drawer right edge without shifting left by insets',
        run: () => {
          const layout = resolveHomeActionsMenuLayout({
            anchor: { left: 59, top: 64, width: 360, placement: 'below' },
            windowWidth: 852,
            windowHeight: 393,
            insetsLeft: 59,
            insetsRight: 59,
            insetsBottom: 21,
            topInset: 0,
            shortWindow: true,
            preferredWidth: 210,
            edgeMargin: 16,
            verticalGap: 8,
          })
          // Drawer occupies [59, 419], so right edge inset in window is 852 - 419 + 16 = 449.
          expect(layout).toEqual({
            isAboveAnchor: false,
            width: 210,
            maxHeight: 393 - 64 - 21 - 8,
            top: 64,
            right: 449,
            transformOrigin: 'right top',
          })
        },
      },
      {
        name: 'below anchor in asymmetric fullWidthCentered aligns to centered column right edge',
        run: () => {
          const layout = resolveHomeActionsMenuLayout({
            anchor: { left: 114, top: 88, width: 560, placement: 'below' },
            windowWidth: 800,
            windowHeight: 1200,
            insetsLeft: 36,
            insetsRight: 48,
            insetsBottom: 20,
            topInset: 24,
            shortWindow: false,
            preferredWidth: 224,
            edgeMargin: 16,
            verticalGap: 8,
          })
          // Column ends at 114 + 560 = 674, so right is 800 - 674 + 16 = 142.
          expect(layout.right).toBe(142)
          expect(layout.width).toBe(224)
          expect(layout.transformOrigin).toBe('right top')
        },
      },
      {
        name: 'below ultra-narrow or far-left anchor clamps right so card never overflows left safe edge',
        run: () => {
          const layout = resolveHomeActionsMenuLayout({
            anchor: { left: 0, top: 80, width: 140, placement: 'below' },
            windowWidth: 400,
            windowHeight: 700,
            insetsLeft: 20,
            insetsRight: 16,
            insetsBottom: 0,
            topInset: 20,
            shortWindow: false,
            preferredWidth: 210,
            edgeMargin: 16,
            verticalGap: 8,
          })
          expect(layout.width).toBe(108)
          const leftEdge = 400 - (layout.right ?? 0) - layout.width
          expect(leftEdge).toBeGreaterThanOrEqual(20 + 16)
          expect(layout.right).toBeGreaterThanOrEqual(16 + 16)
        },
      },
      {
        name: 'no-anchor caller clears TopBar chip bottom (topInset + 52) across portrait, landscape, and iPad without double right inset',
        run: () => {
          const portrait = resolveHomeActionsMenuLayout({
            windowWidth: 390,
            windowHeight: 844,
            insetsLeft: 0,
            insetsRight: 0,
            insetsBottom: 34,
            topInset: 47,
            shortWindow: false,
            preferredWidth: 210,
            edgeMargin: 16,
            verticalGap: 8,
          })
          const landscapePhone = resolveHomeActionsMenuLayout({
            windowWidth: 852,
            windowHeight: 393,
            insetsLeft: 59,
            insetsRight: 59,
            insetsBottom: 21,
            topInset: 0,
            shortWindow: true,
            preferredWidth: 210,
            edgeMargin: 16,
            verticalGap: 8,
          })
          const ipadLandscape = resolveHomeActionsMenuLayout({
            windowWidth: 1194,
            windowHeight: 834,
            insetsLeft: 0,
            insetsRight: 0,
            insetsBottom: 20,
            topInset: 36,
            shortWindow: true,
            preferredWidth: 210,
            edgeMargin: 16,
            verticalGap: 8,
          })
          expect(portrait.top).toBe(47 + 60)
          expect(portrait.top).toBeGreaterThan(47 + 52)
          expect(landscapePhone.top).toBe(56)
          expect(landscapePhone.top).toBeGreaterThan(52)
          expect(landscapePhone.right).toBe(16)
          expect(ipadLandscape.top).toBe(36 + 56)
          expect(ipadLandscape.top).toBeGreaterThan(36 + 52)
          expect(portrait.transformOrigin).toBe('right top')
        },
      },
      {
        name: 'very short split-screen window keeps maxHeight >= 0 without forcing overflow',
        run: () => {
          const layout = resolveHomeActionsMenuLayout({
            windowWidth: 500,
            windowHeight: 110,
            insetsLeft: 0,
            insetsRight: 0,
            insetsBottom: 16,
            topInset: 24,
            shortWindow: true,
            preferredWidth: 210,
            edgeMargin: 16,
            verticalGap: 8,
          })
          expect(layout.maxHeight).toBe(6)
        },
      },
      {
        name: 'above anchor mode protects iPad topInset and clamps left inside safe area',
        run: () => {
          const layout = resolveHomeActionsMenuLayout({
            anchor: { left: 8, top: 760, width: 320 },
            windowWidth: 1194,
            windowHeight: 834,
            insetsLeft: 20,
            insetsRight: 20,
            insetsBottom: 20,
            topInset: 36,
            shortWindow: false,
            preferredWidth: 210,
            edgeMargin: 16,
            verticalGap: 8,
          })
          expect(layout).toEqual({
            isAboveAnchor: true,
            width: 210,
            maxHeight: 760 - 36 - 16,
            left: 20,
            bottom: 834 - 760 + 8,
            transformOrigin: 'left bottom',
          })
        },
      },
    ])
  })
})
