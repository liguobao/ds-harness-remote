import Svg, { Path } from 'react-native-svg'
import { strings } from '../locales/i18n'
import { BotAvatar } from '../screens/bot/avatar'
import { IconButton } from './components'
import { FISH_LOGO_PATH, FISH_LOGO_VIEWBOX } from './fish-logo'

/** Same prop shape lucide icons get from `IconButton`, so both glyphs share one container. */
interface ModeIconProps {
  size?: number
  color?: string
  fill?: string
  strokeWidth?: number
}

/**
 * DS Bot's brand whale, rendered by the same character renderer the Bot roster
 * uses (`screens/bot/avatar.tsx`) from the vendored DeepSeek-Bot character
 * sheet, so the mark is the project's own asset rather than a redrawn glyph.
 * It keeps the brand ink in both schemes instead of following `colors.ink`.
 */
const DS_BOT_BRAND = { id: '', avatar: { shape: 'whale' }, color: 'deepseek' }

function DsBotModeIcon({ size = 20 }: ModeIconProps) {
  // The character sheet leaves vertical padding around the whale, so it is
  // drawn larger than the box to match the DeepSeek mark's optical weight.
  return <BotAvatar bot={DS_BOT_BRAND} size={size + 6} />
}

/**
 * DeepSeek whale silhouette from `fish-logo.ts`, drawn wider than the Bot
 * outline so the two marks carry the same optical weight inside one button.
 */
function DeepSeekWhaleModeIcon({ size = 20, color = 'currentColor' }: ModeIconProps) {
  const width = size + 4
  return (
    <Svg
      width={width}
      height={(width * FISH_LOGO_VIEWBOX.height) / FISH_LOGO_VIEWBOX.width}
      viewBox={`0 0 ${FISH_LOGO_VIEWBOX.width} ${FISH_LOGO_VIEWBOX.height}`}
      accessible={false}
    >
      <Path d={FISH_LOGO_PATH} fill={color} />
    </Svg>
  )
}

/**
 * Header toggle between the ordinary view and DS Bot.
 *
 * The glyph always shows the page the press switches *to*, and both directions
 * render through the same `IconButton` container so the control keeps one size
 * and one trailing slot in every header that hosts it.
 */
export function ModeSwitchButton({
  target,
  onPress,
  round = false,
}: {
  target: 'bot' | 'agent'
  onPress: () => void
  /** Draws the control on an elevated circular surface, for standalone header slots. */
  round?: boolean
}) {
  return (
    <IconButton
      dense
      round={round}
      label={target === 'bot' ? strings.bots.mode : strings.bots.agent}
      icon={target === 'bot' ? DsBotModeIcon : DeepSeekWhaleModeIcon}
      onPress={onPress}
    />
  )
}
