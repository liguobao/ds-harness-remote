import Svg, { Path, Rect } from 'react-native-svg'
import { strings } from '../../locales/i18n'
import type { GrindCourseStage } from '../../services/grind-catalog'
import { useTheme } from '../../ui/theme-context'
import type { PluginReadiness } from '../types'

/**
 * Geometric brand mark for Grind, painted exclusively with theme tokens so it
 * stays legible in light, dark, and high-contrast palettes.
 */
export function GrindBrandIcon({ size = 22, color }: { size?: number; color?: string }) {
  const { colors } = useTheme()
  const strokeColor = color ?? colors.primary
  const fillColor = colors.primarySoft
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" accessible={false}>
      <Rect
        x={2.5}
        y={2.5}
        width={19}
        height={19}
        rx={5.5}
        fill={fillColor}
        stroke={strokeColor}
        strokeWidth={1.8}
      />
      <Path
        d="M8.5 12.2L11 14.7L15.8 9.4"
        fill="none"
        stroke={strokeColor}
        strokeWidth={2.2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  )
}

export function grindStageLabel(stage: GrindCourseStage): string {
  switch (stage) {
    case 'asking':
      return strings.grind.stageAsking
    case 'picking':
      return strings.grind.stagePicking
    case 'gauging':
      return strings.grind.stageGauging
    case 'draft':
      return strings.grind.stageDraft
    case 'learning':
      return strings.grind.stageLearning
    case 'finished':
      return strings.grind.stageFinished
    case 'unknown':
      return strings.grind.stageUnknown
  }
}

export function statusDescriptionForGrind(readiness: PluginReadiness): { title: string; body: string; pill: string } {
  switch (readiness) {
    case 'ready':
      return {
        title: 'Grind',
        body: strings.extensions.grindDescription,
        pill: strings.extensions.statusReady,
      }
    case 'host-auth-required':
      return {
        title: strings.extensions.grindAuthGuideTitle,
        body: strings.extensions.grindAuthGuideBody,
        pill: strings.extensions.statusHostAuthRequired,
      }
    case 'disabled':
      return {
        title: strings.extensions.statusDisabled,
        body: strings.extensions.manageHostPluginsSubtitle,
        pill: strings.extensions.statusDisabled,
      }
    case 'host-upgrade-required':
      return {
        title: strings.extensions.statusHostUpgradeRequired,
        body: strings.extensions.grindAuthGuideBody,
        pill: strings.extensions.statusHostUpgradeRequired,
      }
    case 'offline':
      return {
        title: strings.extensions.offlineBadge,
        body: strings.extensions.offlineBlocked('Grind'),
        pill: strings.extensions.statusOffline,
      }
    case 'not-installed':
      return {
        title: strings.extensions.installGuideTitle('Grind'),
        body: strings.extensions.installGuideHostAuth,
        pill: strings.extensions.statusNotInstalled,
      }
  }
}
