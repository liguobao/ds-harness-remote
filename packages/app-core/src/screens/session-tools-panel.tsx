import { useEffect, useRef, useState } from 'react'
import { Modal, Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import { Folder, GitCompareArrows, Terminal } from 'lucide-react-native'
import type { DiffReviewComment } from '../lib/unified-diff'
import { strings as t } from '../locales/i18n'
import { KeyboardInset } from '../ui/keyboard-inset'
import { clearActiveAndroidSelectionScope } from '../ui/selectable-text'
import { radius, spacing, type } from '../ui/theme'
import { useTheme } from '../ui/theme-context'
import { TerminalPanel } from './terminal-panel'
import { WorkspaceChangesPanel } from './workspace-changes-panel'
import { WorkspaceFilesPanel } from './workspace-files-panel'

export type SessionToolsMode = 'files' | 'changes' | 'terminal'

export function SessionToolsPanel({
  mode,
  sessionId,
  initialFile,
  initialPath,
  initialTurnId,
  turnsSupported = false,
  showTabs = false,
  changesSupported = true,
  onClose,
  onQuoteToComposer,
  onInsertToComposer,
  reviewComments,
  onAddReviewComment,
  onUpdateReviewComment,
  onDeleteReviewComment,
  onClearReviewComments,
  onSubmitReviewComments,
}: {
  mode: SessionToolsMode
  sessionId: string
  initialFile?: string
  initialPath?: string
  initialTurnId?: string
  turnsSupported?: boolean
  showTabs?: boolean
  changesSupported?: boolean
  onClose: () => void
  onQuoteToComposer?: (reference: string) => void
  onInsertToComposer?: (prompt: string) => void
  reviewComments?: readonly DiffReviewComment[]
  onAddReviewComment?: (draft: Omit<DiffReviewComment, 'id' | 'createdAt'>) => void
  onUpdateReviewComment?: (id: string, body: string) => void
  onDeleteReviewComment?: (id: string) => void
  onClearReviewComments?: () => void
  onSubmitReviewComments?: (prompt: string) => Promise<boolean> | boolean | void
}) {
  const { colors } = useTheme()
  const [activeMode, setActiveMode] = useState<SessionToolsMode>(mode)
  const filesBackHandlerRef = useRef<(() => boolean) | undefined>(undefined)
  const changesBackHandlerRef = useRef<(() => boolean) | undefined>(undefined)

  useEffect(() => {
    setActiveMode(mode)
  }, [mode])

  const effectiveMode: SessionToolsMode = activeMode === 'changes' && !changesSupported ? 'files' : activeMode

  const tabs: ReadonlyArray<{ id: SessionToolsMode; label: string; icon: typeof Folder }> = [
    { id: 'files', label: t.tools.files, icon: Folder },
    ...(changesSupported ? [{ id: 'changes' as const, label: t.tools.changes, icon: GitCompareArrows }] : []),
    { id: 'terminal', label: t.tools.terminal, icon: Terminal },
  ]

  const tabBar = showTabs ? (
    <View style={[styles.tabBarWrap, { backgroundColor: colors.background, borderBottomColor: colors.outlineWidth > 0 ? colors.outline : colors.separator }]}>
      <View accessibilityRole="tablist" style={[styles.tabTrack, { backgroundColor: colors.surfaceStrong }]}>
        {tabs.map(tab => {
          const Icon = tab.icon
          const selected = effectiveMode === tab.id
          return (
            <Pressable
              key={tab.id}
              accessibilityRole="tab"
              accessibilityLabel={tab.label}
              accessibilityState={{ selected }}
              onPress={() => setActiveMode(tab.id)}
              style={({ pressed }) => [
                styles.tabItem,
                selected && [styles.tabItemSelected, { backgroundColor: colors.primarySoft, borderColor: colors.primary }],
                pressed && !selected && [styles.tabPressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
              ]}
            >
              <Icon size={15} color={selected ? colors.primary : colors.muted} strokeWidth={selected ? 2.1 : 1.9} />
              <Text
                numberOfLines={1}
                style={[
                  styles.tabLabel,
                  { color: selected ? (colors.primaryStrong ?? colors.primary) : colors.muted },
                  selected && styles.tabLabelSelected,
                ]}
              >
                {tab.label}
              </Text>
            </Pressable>
          )
        })}
      </View>
    </View>
  ) : undefined

  return (
    <Modal
      visible
      onRequestClose={() => {
        if (effectiveMode === 'files' && filesBackHandlerRef.current?.()) return
        if (effectiveMode === 'changes' && changesBackHandlerRef.current?.()) return
        onClose()
      }}
      animationType="slide"
      statusBarTranslucent
    >
      <View
        style={[styles.container, { backgroundColor: colors.background }]}
        onStartShouldSetResponderCapture={Platform.OS === 'android'
          ? () => {
            clearActiveAndroidSelectionScope()
            return false
          }
          : undefined}
      >
        <KeyboardInset independent>
          {effectiveMode === 'files' ? (
            <WorkspaceFilesPanel
              sessionId={sessionId}
              initialFile={initialFile}
              initialPath={initialPath}
              onClose={onClose}
              onRegisterBackHandler={handler => { filesBackHandlerRef.current = handler }}
              headerAccessory={tabBar}
            />
          ) : effectiveMode === 'changes' ? (
            <WorkspaceChangesPanel
              sessionId={sessionId}
              initialTurnId={initialTurnId}
              turnsSupported={turnsSupported}
              onClose={onClose}
              onRegisterBackHandler={handler => { changesBackHandlerRef.current = handler }}
              onQuoteToComposer={onQuoteToComposer}
              onInsertToComposer={onInsertToComposer}
              reviewComments={reviewComments}
              onAddReviewComment={onAddReviewComment}
              onUpdateReviewComment={onUpdateReviewComment}
              onDeleteReviewComment={onDeleteReviewComment}
              onClearReviewComments={onClearReviewComments}
              onSubmitReviewComments={onSubmitReviewComments}
              headerAccessory={tabBar}
            />
          ) : (
            <TerminalPanel
              sessionId={sessionId}
              onClose={onClose}
              headerAccessory={tabBar}
            />
          )}
        </KeyboardInset>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  tabBarWrap: {
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tabTrack: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: radius.md,
    padding: 3,
    gap: 3,
  },
  tabItem: {
    flex: 1,
    minHeight: 34,
    borderRadius: radius.sm,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: spacing.xs,
  },
  tabItemSelected: {
    borderWidth: StyleSheet.hairlineWidth,
  },
  tabPressed: {
    opacity: 0.72,
  },
  tabLabel: {
    ...type.caption,
    fontSize: 13,
    fontWeight: '500',
  },
  tabLabelSelected: {
    fontWeight: '600',
  },
})
