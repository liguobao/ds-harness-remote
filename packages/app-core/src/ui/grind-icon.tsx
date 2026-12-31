import Svg, { Path, Rect } from 'react-native-svg'

// DSH Grind's PanelIcon, without the desktop recall indicator.
export function GrindIcon({ size, color }: { size: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke={color} strokeWidth={1.3} strokeLinecap="round" accessible={false}>
      <Rect x="1.5" y="2.5" width="13" height="9" rx="1.5" />
      <Path d="M5.5 14 7 11.5M10.5 14 9 11.5M4.5 8.5C6 5 7 9.5 8.5 7" />
    </Svg>
  )
}
