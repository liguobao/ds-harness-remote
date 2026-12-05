import Svg, { Path } from 'react-native-svg'
import { strings } from '../locales/i18n'
import { IconButton } from './components'
import { FISH_LOGO_PATH, FISH_LOGO_VIEWBOX } from './fish-logo'

/**
 * DS Bot mark, reused verbatim from the Harmony client's DS-Bot tab glyph
 * (`apps/harmony/entry/src/main/resources/base/media/ic_bots_tab.svg`).
 */
const DS_BOT_ICON_PATH =
  'M12 4v3 M4 10a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z M2 13h2 M20 13h2 M9 14v1 M15 14v1'

/** Same prop shape lucide icons get from `IconButton`, so both glyphs share one container. */
interface ModeIconProps {
  size?: number
  color?: string
  fill?: string
  strokeWidth?: number
}

function DsBotModeIcon({ size = 20, color = 'currentColor', strokeWidth = 1.8 }: ModeIconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" accessible={false}>
      <Path
        d={DS_BOT_ICON_PATH}
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  )
}

/**
 * DeepSeek whale silhouette from `fish-logo.ts`, drawn wider than the Bot
 * outline so the two marks carry the same optical weight inside one button.
 */
function DeepSeekWhaleModeIcon({ size = 24, color = 'currentColor' }: ModeIconProps) {
  return (
    <Svg
      width={size}
      height={(size * FISH_LOGO_VIEWBOX.height) / FISH_LOGO_VIEWBOX.width}
      viewBox={`0 0 ${FISH_LOGO_VIEWBOX.width} ${FISH_LOGO_VIEWBOX.height}`}
      accessible={false}
    >
      <Path d={FISH_LOGO_PATH} fill={color} />
    </Svg>
  )
}

/**
 * Header toggle between the ordinary conversation view and DS Bot mode.
 *
 * The glyph always shows the mode the press switches *to*, and both directions
 * render through the same `IconButton` container so the control keeps one size
 * and one trailing slot in every header that hosts it.
 */
export function ModeSwitchButton({
  target,
  onPress,
}: {
  target: 'bot' | 'agent'
  onPress: () => void
}) {
  return (
    <IconButton
      dense
      label={target === 'bot' ? strings.bots.mode : strings.bots.agent}
      icon={target === 'bot' ? DsBotModeIcon : DeepSeekWhaleModeIcon}
      onPress={onPress}
    />
  )
}
