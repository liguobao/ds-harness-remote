import { useCallback, useEffect, useRef } from 'react'
import { Animated, Pressable, Text, View } from 'react-native'
import { ChevronDown } from 'lucide-react-native'
import type { WorkspaceGitTurnSummary, WorkspaceGitTurnsResult } from '@ds-harness-remote/protocol'
import { strings as t } from '../../locales/i18n'
import { motionTokens } from '../../ui/motion'
import { elevationStyle } from '../../ui/platform-style'
import { useTheme } from '../../ui/theme-context'
import { EXPAND_EASING } from './changes-drawer-shell'
import type { ChangesViewMode } from './model'
import { styles } from './styles'

export interface ChangesControlsBarProps {
  turnsSupported: boolean
  effectiveMode: ChangesViewMode
  turnsResult?: WorkspaceGitTurnsResult
  activeTurn?: WorkspaceGitTurnSummary
  turnDrawerOpen: boolean
  reduceMotion: boolean
  compact?: boolean
  onModeChange: (nextMode: ChangesViewMode) => void
  onOpenTurnDrawer: () => void
}

export function ChangesControlsBar({
  turnsSupported,
  effectiveMode,
  turnsResult,
  activeTurn,
  turnDrawerOpen,
  reduceMotion,
  compact = false,
  onModeChange,
  onOpenTurnDrawer,
}: ChangesControlsBarProps) {
  const { colors } = useTheme()
  const modeTabLayoutsRef = useRef<Partial<Record<ChangesViewMode, { x: number; width: number }>>>({})
  const modeIndicatorX = useRef(new Animated.Value(0)).current
  const modeIndicatorW = useRef(new Animated.Value(0)).current
  const modeIndicatorReadyRef = useRef(false)

  const animateModeIndicator = useCallback((x: number, tabWidth: number) => {
    if (reduceMotion) {
      modeIndicatorX.setValue(x)
      modeIndicatorW.setValue(tabWidth)
      return
    }
    Animated.parallel([
      Animated.timing(modeIndicatorX, {
        toValue: x,
        duration: motionTokens.duration.micro,
        easing: EXPAND_EASING,
        useNativeDriver: false,
      }),
      Animated.timing(modeIndicatorW, {
        toValue: tabWidth,
        duration: motionTokens.duration.micro,
        easing: EXPAND_EASING,
        useNativeDriver: false,
      }),
    ]).start()
  }, [modeIndicatorW, modeIndicatorX, reduceMotion])

  useEffect(() => {
    const layout = modeTabLayoutsRef.current[effectiveMode]
    if (layout === undefined || !modeIndicatorReadyRef.current) return
    animateModeIndicator(layout.x, layout.width)
  }, [animateModeIndicator, effectiveMode])

  if (!turnsSupported) return null

  const modeOptions: ReadonlyArray<{ id: ChangesViewMode; label: string }> = [
    { id: 'workspace', label: t.tools.changesModeWorkspace },
    { id: 'turn', label: t.tools.changesModeTurn },
  ]

  const showTurnTrigger = effectiveMode === 'turn'
    && turnsResult?.isGitRepo === true
    && turnsResult.turns.length > 0
    && activeTurn !== undefined

  return (
    <View style={[styles.controlsBar, compact && styles.controlsBarCompact]}>
      <View
        accessibilityRole="tablist"
        style={[
          styles.modeCapsuleTrack,
          { backgroundColor: colors.surfaceStrong, borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator },
        ]}
      >
        <Animated.View
          pointerEvents="none"
          style={[
            styles.modeCapsuleIndicator,
            {
              backgroundColor: colors.card,
              borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
              left: modeIndicatorX,
              width: modeIndicatorW,
            },
            elevationStyle(colors, 1),
          ]}
        />
        {modeOptions.map(option => {
          const active = effectiveMode === option.id
          return (
            <Pressable
              key={option.id}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              onLayout={event => {
                const { x, width: tabWidth } = event.nativeEvent.layout
                modeTabLayoutsRef.current[option.id] = { x, width: tabWidth }
                if (option.id === effectiveMode) {
                  if (!modeIndicatorReadyRef.current) {
                    modeIndicatorX.setValue(x)
                    modeIndicatorW.setValue(tabWidth)
                    modeIndicatorReadyRef.current = true
                  } else {
                    animateModeIndicator(x, tabWidth)
                  }
                }
              }}
              onPress={() => onModeChange(option.id)}
              style={({ pressed }) => [
                styles.modeCapsuleOption,
                pressed && !active && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
              ]}
            >
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={[
                  styles.modeCapsuleLabel,
                  { color: active ? colors.primary : colors.muted },
                  active && styles.modeCapsuleLabelActive,
                ]}
              >
                {option.label}
              </Text>
            </Pressable>
          )
        })}
      </View>

      {showTurnTrigger && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${t.tools.changesSelectTurn}: ${t.tools.changesTurnLabel(activeTurn.turnIndex)}`}
          accessibilityState={{ expanded: turnDrawerOpen }}
          onPress={onOpenTurnDrawer}
          style={({ pressed }) => [
            styles.turnTriggerPill,
            {
              backgroundColor: turnDrawerOpen ? colors.primarySoft : colors.card,
              borderColor: turnDrawerOpen ? colors.primary : colors.border,
            },
            elevationStyle(colors, 1),
            pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
          ]}
        >
          <Text
            numberOfLines={1}
            style={[
              styles.turnTriggerText,
              { color: turnDrawerOpen ? colors.primary : colors.ink },
            ]}
          >
            {t.tools.changesTurnLabel(activeTurn.turnIndex)}
          </Text>
          <ChevronDown size={13} color={turnDrawerOpen ? colors.primary : colors.muted} />
        </Pressable>
      )}
    </View>
  )
}
