import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  AccessibilityInfo,
  DeviceEventEmitter,
  NativeModules,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  findNodeHandle,
  useWindowDimensions,
  type LayoutChangeEvent,
  type StyleProp,
  type TextProps,
  type ViewStyle,
} from 'react-native'
import { InlineSelection } from './inline-selection'
import { copyText } from './copy-text'
import { Check, X } from 'lucide-react-native'
import { strings } from '../locales/i18n'
import { Alert } from './alert'
import { IconButton } from './components'
import { monoFontFamily } from './platform-style'
import { extractSelectedText, isFullTextSelection } from './quote-helpers'
import { projectSelectionParts, resolveSelectionAnchorRange, type SelectionAnchor } from './selection-helpers'
import { SheetModal } from './sheet'
import { floatingShadow, radius, spacing } from './theme'
import { useTheme } from './theme-context'

export { extractSelectedText, isFullTextSelection }
export type { SelectionAnchor }

export const TextSelectionAskAgentContext = createContext<((text: string) => void) | undefined>(undefined)

interface TextSelectionScopeApi {
  readonly inline: boolean
  readonly openFromBlock: (blockText: string, selStart?: number, selEnd?: number) => void
}

const TextSelectionScopeContext = createContext<TextSelectionScopeApi | undefined>(undefined)

interface ExpandSelectionEvent {
  readonly blockText?: string
  readonly selStart?: number
  readonly selEnd?: number
}

type AndroidScopeHandler = (anchor: SelectionAnchor) => void

let activeAndroidScope: AndroidScopeHandler | null = null
let androidTouchClaimed = false
let androidExpandListenerInstalled = false
let desiredExpandEnabled = false
let lastSyncedExpandEnabled: boolean | undefined
let expandSyncScheduled = false

function setNativeExpandEnabled(enabled: boolean): void {
  if (Platform.OS !== 'android') return
  desiredExpandEnabled = enabled
  if (expandSyncScheduled) return
  expandSyncScheduled = true
  // Coalesce capture(false) -> bubble(true) within the same JS turn into at most one bridge call.
  queueMicrotask(() => {
    expandSyncScheduled = false
    if (lastSyncedExpandEnabled === desiredExpandEnabled) return
    lastSyncedExpandEnabled = desiredExpandEnabled
    try {
      NativeModules.DshProcessText?.setExpandSelectionEnabled?.(desiredExpandEnabled)
    } catch {}
  })
}

function ensureAndroidExpandListener(): void {
  if (Platform.OS !== 'android' || androidExpandListenerInstalled) return
  androidExpandListenerInstalled = true
  DeviceEventEmitter.addListener('onExpandTextSelection', (event?: ExpandSelectionEvent) => {
    const handler = activeAndroidScope
    if (!handler || !event) return
    handler({
      blockText: typeof event.blockText === 'string' ? event.blockText : '',
      selStart: typeof event.selStart === 'number' ? event.selStart : undefined,
      selEnd: typeof event.selEnd === 'number' ? event.selEnd : undefined,
    })
  })
}

/**
 * Reset the active Android cross-line selection scope at touch capture phase so
 * long-pressing an unscoped `<Text selectable>` or input never reuses a stale scope.
 */
export function clearActiveAndroidSelectionScope(): void {
  if (Platform.OS !== 'android') return
  androidTouchClaimed = false
  if (activeAndroidScope !== null) {
    activeAndroidScope = null
    setNativeExpandEnabled(false)
  }
}

export interface SelectionSheetModeLabels {
  readonly primary: string
  readonly alternate: string
}

type SelectionSheetMode = 'primary' | 'alternate'

interface SheetSnapshotState {
  readonly text: string
  readonly alternateText?: string
  readonly modeLabels?: SelectionSheetModeLabels
  readonly anchor?: SelectionAnchor
  readonly monospace?: boolean
  readonly disableAskAgent?: boolean
}

/**
 * Mount with a stable text snapshot so a streaming update cannot move the selection.
 * Uses an uncontrolled native selection range (`key={mode}` + imperative `setSelection`)
 * to avoid RN 0.86 Fabric iOS negative-offset collapse on text length changes and handle jitter.
 */
export function TextSelectionSheet({
  text,
  alternateText,
  modeLabels,
  anchor,
  monospace = false,
  disableAskAgent = false,
  onClosed,
  onAskAgent,
}: {
  text: string
  alternateText?: string
  modeLabels?: SelectionSheetModeLabels
  anchor?: SelectionAnchor
  monospace?: boolean
  disableAskAgent?: boolean
  onClosed: () => void
  onAskAgent?: (selectedText: string) => void
}) {
  const { colors, highContrast } = useTheme()
  const { height } = useWindowDimensions()
  const contextAskAgent = useContext(TextSelectionAskAgentContext)
  const resolvedAskAgent = disableAskAgent ? undefined : (onAskAgent ?? contextAskAgent)
  const [primarySnapshot] = useState(text)
  const [alternateSnapshot] = useState(alternateText)
  const hasAlternate = alternateSnapshot !== undefined && alternateSnapshot !== primarySnapshot
  const [mode, setMode] = useState<SelectionSheetMode>('primary')
  const [visible, setVisible] = useState(true)
  const [copied, setCopied] = useState(false)
  const modeAnchorRef = useRef<SelectionAnchor | undefined>(anchor)
  const inputRef = useRef<TextInput>(null)
  const appliedModeRef = useRef<SelectionSheetMode | undefined>(undefined)
  const rafRef = useRef<number | undefined>(undefined)
  const nestedRafRef = useRef<number | undefined>(undefined)
  const pendingAskAgentRef = useRef<string | undefined>(undefined)

  const activeText = mode === 'alternate' && alternateSnapshot !== undefined ? alternateSnapshot : primarySnapshot
  const [selection, setSelection] = useState(() => resolveSelectionAnchorRange(primarySnapshot, anchor))
  const selected = extractSelectedText(activeText, selection)
  const trimmedSelected = selected.trim()
  const canAskAgent = resolvedAskAgent !== undefined && trimmedSelected.length > 0
  const canCopy = selected.length > 0
  const allSelected = isFullTextSelection(activeText.length, selection)

  const cancelScheduledSelection = useCallback(() => {
    if (rafRef.current !== undefined) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = undefined
    }
    if (nestedRafRef.current !== undefined) {
      cancelAnimationFrame(nestedRafRef.current)
      nestedRafRef.current = undefined
    }
  }, [])

  // Clear any pending Android selection scope while this modal is open so native
  // ActionMode inside the modal cannot re-enter cross-line expansion.
  useEffect(() => {
    if (Platform.OS !== 'android') return
    clearActiveAndroidSelectionScope()
    const sub = DeviceEventEmitter.addListener('onProcessText', () => {
      pendingAskAgentRef.current = undefined
      setVisible(false)
    })
    return () => {
      sub.remove()
      cancelScheduledSelection()
    }
  }, [cancelScheduledSelection])

  useEffect(() => cancelScheduledSelection, [cancelScheduledSelection])

  const applyInitialSelection = useCallback((targetMode: SelectionSheetMode, targetText: string) => {
    const range = resolveSelectionAnchorRange(targetText, modeAnchorRef.current)
    setSelection(range)
    cancelScheduledSelection()
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = undefined
      const input = inputRef.current
      if (!input) return
      if (Platform.OS === 'android') {
        // Focus is required on Android for selection handles to appear (the
        // input stays enabled but keyboard-less, see editable below). The
        // earlier focus removal assumed a still-settling Dialog would lose
        // touch focus; on ColorOS/Android 16 the opposite happened: without
        // focus the handles never render and the preselection cannot be
        // adjusted. showSoftInputOnFocus={false} keeps the keyboard away.
        input.focus()
        const tag = findNodeHandle(input)
        if (tag !== null && NativeModules.DshProcessText?.revealSelection) {
          NativeModules.DshProcessText.revealSelection(tag, range.start, range.end)
          return
        }
        input.setSelection?.(range.start, range.end)
        return
      }
      input.focus()
      if (range.start > 0 && range.end - range.start > 120) {
        // Scroll to the start of a long anchored block before expanding the selection range on iOS.
        input.setSelection?.(range.start, range.start)
        nestedRafRef.current = requestAnimationFrame(() => {
          nestedRafRef.current = undefined
          inputRef.current?.setSelection?.(range.start, range.end)
        })
      } else {
        input.setSelection?.(range.start, range.end)
      }
    })
  }, [cancelScheduledSelection])

  const handleInputLayout = useCallback((event: LayoutChangeEvent) => {
    if (event.nativeEvent.layout.height <= 0) return
    if (appliedModeRef.current === mode) return
    appliedModeRef.current = mode
    applyInitialSelection(mode, activeText)
  }, [mode, activeText, applyInitialSelection])

  const switchMode = (nextMode: SelectionSheetMode) => {
    if (!hasAlternate || nextMode === mode) return
    const nextText = nextMode === 'alternate' && alternateSnapshot !== undefined ? alternateSnapshot : primarySnapshot
    const nextAnchor: SelectionAnchor | undefined = !allSelected && trimmedSelected.length > 0
      ? { blockText: trimmedSelected, selectedText: trimmedSelected }
      : undefined
    modeAnchorRef.current = nextAnchor
    appliedModeRef.current = undefined
    setSelection(resolveSelectionAnchorRange(nextText, nextAnchor))
    setCopied(false)
    setMode(nextMode)
  }

  const copy = async (content: string) => {
    try {
      await copyText(content)
      setCopied(true)
      AccessibilityInfo.announceForAccessibility(strings.messageActions.copied)
    } catch {
      Alert.alert(strings.tools.copyContent, strings.tools.failed)
    }
  }
  const askAgent = () => {
    if (!canAskAgent) return
    pendingAskAgentRef.current = trimmedSelected
    setVisible(false)
  }
  const selectAll = () => {
    if (allSelected) return
    const next = { start: 0, end: activeText.length }
    setSelection(next)
    inputRef.current?.setSelection?.(next.start, next.end)
    setCopied(false)
  }
  const handleClosed = () => {
    cancelScheduledSelection()
    const pending = pendingAskAgentRef.current
    pendingAskAgentRef.current = undefined
    onClosed()
    if (pending !== undefined && pending.length > 0) {
      resolvedAskAgent?.(pending)
    }
  }

  const primaryLabel = modeLabels?.primary ?? strings.tools.selectionModePlain
  const alternateLabel = modeLabels?.alternate ?? strings.tools.selectionModeSource
  const pillBorderWidth = colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth

  return (
    <SheetModal visible={visible} onClose={() => setVisible(false)} onClosed={handleClosed}>
      <View style={[styles.container, { height: Math.min(540, height * 0.68) }]}>
        <View style={styles.header}>
          <Text style={[styles.title, { color: colors.ink }]} numberOfLines={1}>
            {strings.messageActions.selectText}
          </Text>
          {hasAlternate && (
            <View
              accessibilityRole="tablist"
              style={[
                styles.modeTrack,
                {
                  backgroundColor: colors.surfaceStrong,
                  borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
                  borderWidth: pillBorderWidth,
                },
              ]}
            >
              <Pressable
                accessibilityRole="tab"
                accessibilityState={{ selected: mode === 'primary' }}
                onPress={() => switchMode('primary')}
                style={({ pressed }) => [
                  styles.modeTab,
                  {
                    backgroundColor: mode === 'primary' ? colors.surface : 'transparent',
                    borderColor: mode === 'primary' ? (colors.outlineWidth > 0 ? colors.outline : colors.border) : 'transparent',
                    borderWidth: pillBorderWidth,
                  },
                  pressed && mode !== 'primary' && { opacity: highContrast ? 0.92 : 0.7 },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.modeTabLabel,
                    { color: mode === 'primary' ? colors.ink : colors.muted, fontWeight: mode === 'primary' ? '600' : '500' },
                  ]}
                >
                  {primaryLabel}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="tab"
                accessibilityState={{ selected: mode === 'alternate' }}
                onPress={() => switchMode('alternate')}
                style={({ pressed }) => [
                  styles.modeTab,
                  {
                    backgroundColor: mode === 'alternate' ? colors.surface : 'transparent',
                    borderColor: mode === 'alternate' ? (colors.outlineWidth > 0 ? colors.outline : colors.border) : 'transparent',
                    borderWidth: pillBorderWidth,
                  },
                  pressed && mode !== 'alternate' && { opacity: highContrast ? 0.92 : 0.7 },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.modeTabLabel,
                    { color: mode === 'alternate' ? colors.ink : colors.muted, fontWeight: mode === 'alternate' ? '600' : '500' },
                  ]}
                >
                  {alternateLabel}
                </Text>
              </Pressable>
            </View>
          )}
          <IconButton label={strings.common.close} icon={X} onPress={() => setVisible(false)} />
        </View>
        <View
          style={[
            styles.textSurface,
            { backgroundColor: colors.surfaceStrong, borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border },
          ]}
        >
          <TextInput
            key={mode}
            ref={inputRef}
            selectionColor={colors.selectionBg}
            cursorColor={colors.focusRing ?? colors.primary}
            accessibilityLabel={strings.messageActions.selectText}
            value={activeText}
            multiline
            // Android: editable={false} maps to View.isEnabled=false in RN,
            // which kills focus and therefore the selection handles — the
            // sheet exists precisely to re-select text. Keep the input
            // enabled (handles work, keyboard suppressed via
            // showSoftInputOnFocus) and reject every edit by resetting to
            // the snapshot in onChangeText. iOS keeps editable={false},
            // where selection handles do not need focus.
            editable={Platform.OS === 'android'}
            showSoftInputOnFocus={false}
            contextMenuHidden={false}
            scrollEnabled
            textAlignVertical="top"
            onLayout={handleInputLayout}
            onSelectionChange={event => {
              setSelection(event.nativeEvent.selection)
              setCopied(false)
            }}
            style={[
              styles.textInput,
              monospace && styles.monoTextInput,
              { color: colors.ink },
            ]}
          />
        </View>
        <View style={styles.actionBarHost}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.actionBarScrollContent}
          >
            <View
              style={[
                styles.floatingPill,
                {
                  backgroundColor: colors.elevated,
                  borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
                },
                floatingShadow(colors, 'high'),
              ]}
            >
              {resolvedAskAgent !== undefined && (
                <>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={strings.tools.askAgent}
                    accessibilityState={{ disabled: !canAskAgent }}
                    disabled={!canAskAgent}
                    onPress={askAgent}
                    style={({ pressed }) => [
                      styles.pillAction,
                      pressed && canAskAgent && { backgroundColor: colors.surfaceStrong },
                      !canAskAgent && !highContrast && styles.disabledAction,
                    ]}
                  >
                    <Text numberOfLines={1} style={[styles.pillPrimaryText, { color: highContrast && !canAskAgent ? colors.disabled : colors.primary }]}>
                      {strings.tools.askAgent}
                    </Text>
                  </Pressable>
                  <View style={[styles.pillDivider, { backgroundColor: colors.separator }]} />
                </>
              )}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={copied ? strings.messageActions.copied : strings.tools.copySelection}
                accessibilityState={{ disabled: !canCopy }}
                disabled={!canCopy}
                onPress={() => void copy(selected)}
                style={({ pressed }) => [
                  styles.pillAction,
                  pressed && canCopy && { backgroundColor: colors.surfaceStrong },
                  !canCopy && !highContrast && styles.disabledAction,
                ]}
              >
                {copied && <Check size={14} color={colors.muted} />}
                <Text numberOfLines={1} style={[styles.pillActionText, { color: highContrast && !canCopy ? colors.disabled : copied ? colors.muted : colors.ink }]}>
                  {copied ? strings.messageActions.copied : strings.tools.copySelection}
                </Text>
              </Pressable>
              <View style={[styles.pillDivider, { backgroundColor: colors.separator }]} />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={strings.tools.selectAll}
                accessibilityState={{ disabled: allSelected }}
                disabled={allSelected}
                onPress={selectAll}
                style={({ pressed }) => [
                  styles.pillAction,
                  pressed && !allSelected && { backgroundColor: colors.surfaceStrong },
                  allSelected && !highContrast && styles.disabledAction,
                ]}
              >
                <Text numberOfLines={1} style={[styles.pillActionText, { color: highContrast && allSelected ? colors.disabled : colors.ink }]}>
                  {strings.tools.selectAll}
                </Text>
              </Pressable>
            </View>
          </ScrollView>
        </View>
      </View>
    </SheetModal>
  )
}

// Share an opaque native marker across mounted rows without exposing session or message IDs.
let activeIOSSelection: object | undefined
export const hasInlineSelection = () => activeIOSSelection !== undefined

const selectionGroups = new WeakMap<object, string>()
let nextSelectionGroup = 0
function selectionGroupId(group: object): string {
  let id = selectionGroups.get(group)
  if (!id) {
    id = `dsh-prose-${++nextSelectionGroup}`
    selectionGroups.set(group, id)
  }
  return id
}

/**
 * Ref-backed scope allowing nested `SelectableText` blocks (iOS long press) and
 * Android's floating ActionMode "Select lines" action to open a full cross-block
 * `TextSelectionSheet` without ever changing context identity during streaming.
 */
export function TextSelectionScopeProvider({
  rawText,
  group,
  getParts,
  getPlainText,
  monospace = false,
  disableAskAgent = false,
  style,
  children,
}: {
  rawText: string
  group?: object
  getParts?: () => { parts: string[]; index: number }
  getPlainText?: (raw: string) => string
  monospace?: boolean
  disableAskAgent?: boolean
  style?: StyleProp<ViewStyle>
  children: ReactNode
}) {
  const rawTextRef = useRef(rawText)
  rawTextRef.current = rawText
  const getPartsRef = useRef(getParts)
  getPartsRef.current = getParts
  const getPlainTextRef = useRef(getPlainText)
  getPlainTextRef.current = getPlainText
  const monospaceRef = useRef(monospace)
  monospaceRef.current = monospace
  const disableAskAgentRef = useRef(disableAskAgent)
  disableAskAgentRef.current = disableAskAgent
  const [sheetState, setSheetState] = useState<SheetSnapshotState>()

  const openWithAnchor = useCallback((anchor: SelectionAnchor) => {
    const current = rawTextRef.current
    if (!current) return
    const projector = getPlainTextRef.current
    const group = getPartsRef.current?.()
    const snapshot = group && group.index >= 0 && group.parts.length > 1 && projector
      ? projectSelectionParts(group.parts, group.index, projector)
      : undefined
    const raw = snapshot?.raw ?? current
    const plain = snapshot?.plain ?? projector?.(current) ?? current
    const hasAlternate = projector !== undefined && plain !== raw
    if (Platform.OS === 'android') {
      clearActiveAndroidSelectionScope()
    }
    setSheetState({
      text: plain,
      alternateText: hasAlternate ? raw : undefined,
      modeLabels: hasAlternate
        ? { primary: strings.tools.selectionModePlain, alternate: strings.tools.selectionModeSource }
        : undefined,
      anchor: snapshot ? { ...anchor, messageRange: snapshot.messageRange } : anchor,
      monospace: monospaceRef.current,
      disableAskAgent: disableAskAgentRef.current,
    })
  }, [])

  const askAgent = useContext(TextSelectionAskAgentContext)
  const inline = !!InlineSelection && !!group && !disableAskAgent
  const owner = useRef({})
  useEffect(() => {
    const current = owner.current
    return () => {
      if (activeIOSSelection === current) activeIOSSelection = undefined
    }
  }, [])
  const scopeApi = useMemo<TextSelectionScopeApi>(() => ({
    inline,
    openFromBlock: (blockText, selStart, selEnd) => {
      openWithAnchor({ blockText, selStart, selEnd })
    },
  }), [openWithAnchor, inline])

  const androidHandlerRef = useRef<AndroidScopeHandler>(openWithAnchor)
  androidHandlerRef.current = openWithAnchor
  const registeredHandler = useCallback<AndroidScopeHandler>(anchor => {
    androidHandlerRef.current(anchor)
  }, [])

  useEffect(() => {
    if (Platform.OS === 'android') ensureAndroidExpandListener()
    return () => {
      if (Platform.OS === 'android' && activeAndroidScope === registeredHandler) {
        activeAndroidScope = null
        setNativeExpandEnabled(false)
      }
    }
  }, [registeredHandler])

  const handleTouchStart = useCallback(() => {
    if (Platform.OS !== 'android') return
    if (androidTouchClaimed) return
    androidTouchClaimed = true
    activeAndroidScope = registeredHandler
    setNativeExpandEnabled(rawTextRef.current.length > 0)
  }, [registeredHandler])

  return (
    <TextSelectionScopeContext.Provider value={scopeApi}>
      {Platform.OS === 'android' ? (
        <View nativeID={group && selectionGroupId(group)} style={style} onTouchStart={handleTouchStart}>
          {children}
        </View>
      ) : inline && InlineSelection && group ? (
        <InlineSelection
          groupId={selectionGroupId(group)}
          askTitle={askAgent && strings.tools.askAgent}
          onActiveChange={event => {
            if (event.nativeEvent.active) activeIOSSelection = owner.current
            else if (activeIOSSelection === owner.current) activeIOSSelection = undefined
          }}
          onAsk={event => askAgent?.(event.nativeEvent.text)}
        >
          {children}
        </InlineSelection>
      ) : style !== undefined ? (
        <View style={style}>{children}</View>
      ) : (
        children
      )}
      {sheetState !== undefined && (
        <TextSelectionSheet
          text={sheetState.text}
          alternateText={sheetState.alternateText}
          modeLabels={sheetState.modeLabels}
          anchor={sheetState.anchor}
          monospace={sheetState.monospace}
          disableAskAgent={sheetState.disableAskAgent}
          onClosed={() => setSheetState(undefined)}
        />
      )}
    </TextSelectionScopeContext.Provider>
  )
}

/** iOS Text's native copy menu has no visible range; open an actual text view instead. */
export function SelectableText({
  selectionText,
  monospace = false,
  children,
  ...props
}: TextProps & { selectionText: string; monospace?: boolean }) {
  const { colors, highContrast } = useTheme()
  const scope = useContext(TextSelectionScopeContext)
  const [snapshot, setSnapshot] = useState<string>()
  const handleLongPress = Platform.OS === 'ios' && !scope?.inline
    ? () => {
      if (scope !== undefined) {
        scope.openFromBlock(selectionText)
      } else {
        setSnapshot(selectionText)
      }
    }
    : props.onLongPress

  return (
    <>
      <Text
        {...props}
        testID={scope?.inline ? 'dsh-selectable-prose' : props.testID}
        selectable={Platform.OS !== 'ios'}
        selectionColor={Platform.OS === 'android' && highContrast ? props.selectionColor ?? colors.selectionBg : undefined}
        onLongPress={handleLongPress}
      >
        {children}
      </Text>
      {snapshot !== undefined && (
        <TextSelectionSheet
          text={snapshot}
          monospace={monospace}
          onClosed={() => setSnapshot(undefined)}
        />
      )}
    </>
  )
}

const styles = StyleSheet.create({
  container: {
    flexShrink: 1,
    gap: spacing.sm,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  title: {
    flex: 1,
    fontSize: 16,
    fontWeight: '600',
  },
  modeTrack: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: radius.pill,
    padding: 2,
    overflow: 'hidden',
  },
  modeTab: {
    minHeight: 30,
    paddingHorizontal: 10,
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: radius.pill,
  },
  modeTabLabel: {
    fontSize: 12.5,
  },
  textSurface: {
    flex: 1,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 4,
    overflow: 'hidden',
  },
  textInput: {
    flex: 1,
    fontSize: 15.5,
    lineHeight: 24,
    paddingVertical: 10,
  },
  monoTextInput: {
    fontFamily: monoFontFamily,
    fontSize: 13.5,
    lineHeight: 20,
  },
  actionBarHost: {
    paddingTop: 2,
    paddingBottom: 4,
  },
  actionBarScrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: 4,
    paddingVertical: 4,
  },
  floatingPill: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  pillAction: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    minHeight: 44,
    paddingHorizontal: 16,
  },
  pillPrimaryText: {
    fontSize: 14.5,
    fontWeight: '600',
  },
  pillActionText: {
    fontSize: 14.5,
    fontWeight: '500',
  },
  pillDivider: {
    width: StyleSheet.hairlineWidth,
    height: 18,
  },
  disabledAction: {
    opacity: 0.38,
  },
})
