import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import {
  Archive,
  ArchiveRestore,
  BookOpen,
  CalendarClock,
  FolderOpen,
  MoreHorizontal,
  Plus,
  Puzzle,
  RefreshCw,
  Search,
  Settings,
  SlidersHorizontal,
  WifiOff,
  X,
} from 'lucide-react-native'
import { strings } from '../../locales/i18n'
import { browseScope } from '../../services/browse-memory'
import type { GrindTopicSummary } from '../../services/grind-catalog'
import { GRIND_RECALL_ITEM_ID, useGrindStore } from '../../state/grind-store'
import { useAppStore } from '../../state/store'
import { Button, ErrorBanner, GroupCard, GroupRow, IconButton } from '../../ui/components'
import { SheetModal } from '../../ui/sheet'
import { radius, spacing, type } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import type { PluginReadiness } from '../types'
import { GrindBrandIcon, grindStageLabel, statusDescriptionForGrind } from './brand-icon'

export interface GrindSidebarSectionProps {
  readiness: PluginReadiness
  refreshing?: boolean
  onRefresh?: () => void
  searchQuery: string
  onSearchChange: (query: string) => void
  onSelectItem: (itemId: string) => void
  onOpenSettings?: () => void
  onOpenPlugins?: () => void
}

export function GrindSidebarSection({
  readiness,
  refreshing = false,
  onRefresh,
  searchQuery,
  onSearchChange,
  onSelectItem,
  onOpenSettings,
  onOpenPlugins,
}: GrindSidebarSectionProps) {
  const styles = useThemedStyles(createStyles)
  const { colors } = useTheme()
  const connected = useAppStore(state => state.connection.phase === 'connected')
  const refreshPluginAccess = useAppStore(state => state.refreshPluginAccess)
  const scope = useAppStore(browseScope)

  const topics = useGrindStore(state => state.topics)
  const archivedTopics = useGrindStore(state => state.archivedTopics)
  const recall = useGrindStore(state => state.recall)
  const selectedItemId = useGrindStore(state => state.selectedItemId)
  const loading = useGrindStore(state => state.loading)
  const busy = useGrindStore(state => state.busy)
  const error = useGrindStore(state => state.error)
  const actionError = useGrindStore(state => state.actionError)

  const [createOpen, setCreateOpen] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [newGoal, setNewGoal] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const [menuTopic, setMenuTopic] = useState<GrindTopicSummary>()

  useEffect(() => {
    useGrindStore.getState().ensureScope(scope)
  }, [scope])

  useEffect(() => {
    if (readiness === 'ready' && connected) {
      void useGrindStore.getState().refreshOverview(false)
    }
  }, [readiness, connected, scope])

  const handleRefresh = useCallback(async () => {
    if (!connected) return
    await refreshPluginAccess().catch(() => undefined)
    if (readiness === 'ready') {
      await useGrindStore.getState().refreshOverview(true)
    }
    onRefresh?.()
  }, [connected, readiness, refreshPluginAccess, onRefresh])

  const handleCreateTopic = useCallback(async () => {
    const title = newTitle.trim()
    if (title.length === 0 || busy) return
    const goal = newGoal.trim()
    const res = await useGrindStore.getState().createTopic({
      title,
      ...(goal.length > 0 ? { goal } : {}),
    })
    if (res.ok) {
      setNewTitle('')
      setNewGoal('')
      setCreateOpen(false)
      if (res.topicId !== undefined) {
        onSelectItem(res.topicId)
      }
    }
  }, [newTitle, newGoal, busy, onSelectItem])

  const handleSelectRecall = useCallback(() => {
    useGrindStore.getState().setSelectedItemId(GRIND_RECALL_ITEM_ID)
    onSelectItem(GRIND_RECALL_ITEM_ID)
  }, [onSelectItem])

  const handleSelectTopic = useCallback((topicId: string) => {
    useGrindStore.getState().setSelectedItemId(topicId)
    onSelectItem(topicId)
  }, [onSelectItem])

  const runTopicAction = useCallback(async (topic: GrindTopicSummary, action: 'open' | 'arrange' | 'remove' | 'restore') => {
    setMenuTopic(undefined)
    if (action === 'open') {
      await useGrindStore.getState().performTopicAction('open', topic.id)
      handleSelectTopic(topic.id)
      return
    }
    await useGrindStore.getState().performTopicAction(action, topic.id)
  }, [handleSelectTopic])

  const normalizedQuery = searchQuery.trim().toLowerCase()
  const filteredActive = useMemo(() => {
    if (normalizedQuery.length === 0) return topics
    return topics.filter(item =>
      item.title.toLowerCase().includes(normalizedQuery)
      || (item.summary?.toLowerCase().includes(normalizedQuery) ?? false)
      || grindStageLabel(item.stage).toLowerCase().includes(normalizedQuery),
    )
  }, [topics, normalizedQuery])

  const filteredArchived = useMemo(() => {
    if (normalizedQuery.length === 0) return archivedTopics
    return archivedTopics.filter(item =>
      item.title.toLowerCase().includes(normalizedQuery)
      || (item.summary?.toLowerCase().includes(normalizedQuery) ?? false),
    )
  }, [archivedTopics, normalizedQuery])

  if (readiness !== 'ready') {
    const copy = statusDescriptionForGrind(readiness)
    return (
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.unreadyCard}>
          <View style={styles.unreadyHeader}>
            <GrindBrandIcon size={28} />
            <View style={styles.unreadyTitleWrap}>
              <Text style={styles.unreadyTitle}>Grind</Text>
              <View style={styles.statusPillMuted}>
                <Text numberOfLines={1} style={styles.statusPillTextMuted}>{copy.pill}</Text>
              </View>
            </View>
          </View>
          <Text style={styles.cardTitle}>{copy.title}</Text>
          <Text style={styles.cardBody}>{copy.body}</Text>
          <View style={styles.actionStack}>
            {connected && (
              <Button
                label={strings.extensions.refresh}
                icon={RefreshCw}
                variant="primary"
                onPress={() => void handleRefresh()}
              />
            )}
            {onOpenSettings !== undefined && (
              <Button
                label={strings.extensions.grindSettingsTitle}
                icon={Settings}
                variant="secondary"
                onPress={onOpenSettings}
              />
            )}
            {onOpenPlugins !== undefined && connected && (
              <Button
                label={strings.extensions.manageHostPlugins}
                icon={Puzzle}
                variant="quiet"
                onPress={onOpenPlugins}
              />
            )}
          </View>
        </View>
        {readiness === 'offline' && (
          <View style={styles.hintRow}>
            <WifiOff size={15} color={colors.muted} />
            <Text style={styles.hintText}>{strings.extensions.statusOffline}</Text>
          </View>
        )}
      </ScrollView>
    )
  }

  const dueCount = recall?.dueCount ?? 0
  const recallSelected = selectedItemId === GRIND_RECALL_ITEM_ID || selectedItemId === undefined

  return (
    <View style={styles.root}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing || loading}
            onRefresh={() => void handleRefresh()}
            tintColor={colors.primary}
          />
        }
      >
        {(error !== undefined || actionError !== undefined) && (
          <ErrorBanner
            message={actionError ?? error ?? ''}
            onDismiss={() => useGrindStore.getState().clearErrors()}
          />
        )}

        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: recallSelected }}
          accessibilityLabel={`${strings.grind.todayRecall} · ${dueCount > 0 ? strings.grind.dueCards(dueCount) : strings.grind.noDueCards}`}
          onPress={handleSelectRecall}
          style={({ pressed }) => [
            styles.recallEntry,
            recallSelected && styles.entrySelected,
            pressed && styles.pressed,
          ]}
        >
          <View style={styles.recallLeft}>
            <CalendarClock size={18} color={recallSelected ? colors.primary : colors.ink} />
            <View style={styles.recallTextWrap}>
              <Text style={[styles.recallTitle, recallSelected && styles.textSelected]} numberOfLines={1}>
                {strings.grind.todayRecall}
              </Text>
              <Text style={styles.recallSubtitle} numberOfLines={1}>
                {dueCount > 0 ? strings.grind.dueCards(dueCount) : strings.grind.noDueCards}
              </Text>
            </View>
          </View>
          {dueCount > 0 && (
            <View style={styles.dueBadge}>
              <Text style={styles.dueBadgeText}>{dueCount > 99 ? '99+' : String(dueCount)}</Text>
            </View>
          )}
        </Pressable>

        <View style={styles.toolbarRow}>
          <View style={styles.searchBox}>
            <Search size={15} color={colors.muted} />
            <TextInput
              value={searchQuery}
              onChangeText={onSearchChange}
              placeholder={strings.grind.searchPlaceholder}
              placeholderTextColor={colors.subtle}
              style={styles.searchInput}
              returnKeyType="search"
            />
            {searchQuery.length > 0 && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={strings.common.close}
                onPress={() => onSearchChange('')}
                hitSlop={6}
              >
                <X size={14} color={colors.muted} />
              </Pressable>
            )}
          </View>
          <IconButton
            dense
            round
            label={strings.grind.newTopic}
            icon={createOpen ? X : Plus}
            onPress={() => setCreateOpen(open => !open)}
          />
        </View>

        {createOpen && (
          <View style={styles.createCard}>
            <Text style={styles.createTitle}>{strings.grind.newTopic}</Text>
            <TextInput
              value={newTitle}
              onChangeText={setNewTitle}
              placeholder={strings.grind.topicTitlePlaceholder}
              placeholderTextColor={colors.subtle}
              style={styles.createInput}
              editable={!busy}
            />
            <TextInput
              value={newGoal}
              onChangeText={setNewGoal}
              placeholder={strings.grind.topicGoalPlaceholder}
              placeholderTextColor={colors.subtle}
              style={styles.createInput}
              editable={!busy}
            />
            <Button
              label={strings.grind.createTopic}
              icon={Plus}
              loading={busy}
              disabled={newTitle.trim().length === 0 || busy}
              onPress={() => void handleCreateTopic()}
            />
          </View>
        )}

        <View style={styles.sectionHeader}>
          <Text style={styles.sectionLabel}>{strings.grind.activeTopics}</Text>
          {loading && <ActivityIndicator size="small" color={colors.muted} />}
        </View>

        {filteredActive.length === 0 ? (
          <View style={styles.emptyBox}>
            <BookOpen size={18} color={colors.muted} />
            <Text style={styles.emptyText}>
              {normalizedQuery.length > 0 ? strings.grind.noMatchingTopics : strings.grind.noTopics}
            </Text>
          </View>
        ) : (
          <View style={styles.topicList}>
            {filteredActive.map(topic => {
              const selected = selectedItemId === topic.id
              const stageText = grindStageLabel(topic.stage)
              const progressText = topic.progressLabel
                ?? (topic.progressPercent !== undefined ? `${topic.progressPercent}%` : undefined)
              const metaLine = progressText ? `${stageText} · ${progressText}` : stageText
              return (
                <Pressable
                  key={topic.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`${topic.title} · ${metaLine}`}
                  onPress={() => handleSelectTopic(topic.id)}
                  onLongPress={() => setMenuTopic(topic)}
                  style={({ pressed }) => [
                    styles.topicRow,
                    selected && styles.entrySelected,
                    pressed && styles.pressed,
                  ]}
                >
                  <View style={styles.topicCopy}>
                    <Text style={[styles.topicTitle, selected && styles.textSelected]} numberOfLines={1}>
                      {topic.title}
                    </Text>
                    <Text style={styles.topicMeta} numberOfLines={1}>
                      {metaLine}
                    </Text>
                  </View>
                  <View style={styles.topicTrailing}>
                    {(topic.dueCount + topic.pendingQuizCount) > 0 && (
                      <View style={styles.smallBadge}>
                        <Text style={styles.smallBadgeText}>
                          {String(topic.dueCount + topic.pendingQuizCount)}
                        </Text>
                      </View>
                    )}
                    <IconButton
                      dense
                      label={strings.settings.more}
                      icon={MoreHorizontal}
                      onPress={() => setMenuTopic(topic)}
                    />
                  </View>
                </Pressable>
              )
            })}
          </View>
        )}

        {archivedTopics.length > 0 && (
          <View style={styles.archivedWrap}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: showArchived }}
              onPress={() => setShowArchived(prev => !prev)}
              style={styles.archivedToggle}
            >
              <Archive size={14} color={colors.muted} />
              <Text style={styles.archivedToggleText}>
                {showArchived ? strings.grind.hideArchived : strings.grind.showArchived} ({filteredArchived.length})
              </Text>
            </Pressable>
            {showArchived && (
              <View style={styles.topicList}>
                {filteredArchived.map(topic => (
                  <Pressable
                    key={topic.id}
                    accessibilityRole="button"
                    onPress={() => setMenuTopic(topic)}
                    onLongPress={() => setMenuTopic(topic)}
                    style={({ pressed }) => [styles.topicRow, styles.topicRowArchived, pressed && styles.pressed]}
                  >
                    <View style={styles.topicCopy}>
                      <Text style={styles.topicTitleMuted} numberOfLines={1}>{topic.title}</Text>
                      <Text style={styles.topicMeta} numberOfLines={1}>{grindStageLabel(topic.stage)}</Text>
                    </View>
                    <IconButton
                      dense
                      label={strings.settings.more}
                      icon={MoreHorizontal}
                      onPress={() => setMenuTopic(topic)}
                    />
                  </Pressable>
                ))}
              </View>
            )}
          </View>
        )}
      </ScrollView>

      <SheetModal
        visible={menuTopic !== undefined}
        onClose={() => setMenuTopic(undefined)}
      >
        {menuTopic !== undefined && (
          <View style={styles.sheetWrap}>
            <Text style={styles.sheetTitle} numberOfLines={2}>{menuTopic.title}</Text>
            <GroupCard>
              {!menuTopic.archived && (
                <>
                  <GroupRow
                    first
                    icon={FolderOpen}
                    label={strings.grind.actionOpen}
                    onPress={() => void runTopicAction(menuTopic, 'open')}
                  />
                  <GroupRow
                    icon={SlidersHorizontal}
                    label={strings.grind.actionArrange}
                    onPress={() => void runTopicAction(menuTopic, 'arrange')}
                  />
                  <GroupRow
                    icon={Archive}
                    label={strings.grind.actionRemove}
                    onPress={() => void runTopicAction(menuTopic, 'remove')}
                  />
                </>
              )}
              {menuTopic.archived && (
                <GroupRow
                  first
                  icon={ArchiveRestore}
                  label={strings.grind.actionRestore}
                  onPress={() => void runTopicAction(menuTopic, 'restore')}
                />
              )}
            </GroupCard>
          </View>
        )}
      </SheetModal>
    </View>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    scroll: { flex: 1 },
    content: { padding: spacing.md, gap: spacing.sm, paddingBottom: spacing.xl },
    unreadyCard: {
      backgroundColor: colors.card,
      borderRadius: radius.lg,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      padding: spacing.lg,
      gap: spacing.sm,
    },
    unreadyHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    unreadyTitleWrap: { flex: 1, gap: 4 },
    unreadyTitle: { ...type.title, color: colors.ink, fontSize: 16 },
    statusPillMuted: {
      alignSelf: 'flex-start',
      borderRadius: radius.pill,
      paddingHorizontal: spacing.sm,
      paddingVertical: 3,
      backgroundColor: colors.surfaceStrong,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : 0,
      borderColor: colors.outline,
    },
    statusPillTextMuted: { ...type.caption, fontWeight: '600', color: colors.muted },
    cardTitle: { ...type.body, fontWeight: '600', color: colors.ink, marginTop: spacing.xs },
    cardBody: { ...type.caption, color: colors.muted, lineHeight: 19 },
    actionStack: { gap: spacing.sm, marginTop: spacing.sm },
    hintRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, paddingHorizontal: spacing.xs },
    hintText: { ...type.caption, color: colors.muted },
    recallEntry: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: colors.card,
      borderRadius: radius.lg,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm + 2,
      gap: spacing.sm,
    },
    entrySelected: {
      backgroundColor: colors.primarySoft,
      borderColor: colors.primary,
    },
    pressed: { opacity: 0.8 },
    recallLeft: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flex: 1 },
    recallTextWrap: { flex: 1 },
    recallTitle: { ...type.body, fontWeight: '600', color: colors.ink },
    recallSubtitle: { ...type.caption, color: colors.muted },
    textSelected: { color: colors.primary },
    dueBadge: {
      minWidth: 24,
      height: 24,
      borderRadius: radius.pill,
      backgroundColor: colors.primary,
      paddingHorizontal: 7,
      alignItems: 'center',
      justifyContent: 'center',
    },
    dueBadgeText: { ...type.caption, color: colors.onInverse, fontWeight: '700' },
    toolbarRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    searchBox: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      backgroundColor: colors.surface,
      borderRadius: radius.md,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      paddingHorizontal: spacing.sm,
      height: 36,
    },
    searchInput: { flex: 1, ...type.caption, color: colors.ink, paddingVertical: 0 },
    createCard: {
      backgroundColor: colors.card,
      borderRadius: radius.lg,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      padding: spacing.md,
      gap: spacing.sm,
    },
    createTitle: { ...type.caption, fontWeight: '600', color: colors.ink },
    createInput: {
      backgroundColor: colors.surface,
      borderRadius: radius.md,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs + 2,
      ...type.caption,
      color: colors.ink,
    },
    sectionHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingTop: spacing.xs,
      paddingHorizontal: 2,
    },
    sectionLabel: { ...type.caption, fontWeight: '600', color: colors.muted },
    emptyBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      padding: spacing.md,
      borderRadius: radius.md,
      backgroundColor: colors.surfaceStrong,
    },
    emptyText: { ...type.caption, color: colors.muted, flex: 1, lineHeight: 18 },
    topicList: { gap: spacing.xs },
    topicRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: colors.card,
      borderRadius: radius.md,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      paddingLeft: spacing.md,
      paddingRight: spacing.xs,
      paddingVertical: spacing.xs + 2,
      gap: spacing.xs,
    },
    topicRowArchived: { opacity: 0.78 },
    topicCopy: { flex: 1, gap: 2 },
    topicTitle: { ...type.body, fontSize: 14, fontWeight: '600', color: colors.ink },
    topicTitleMuted: { ...type.body, fontSize: 14, fontWeight: '500', color: colors.muted },
    topicMeta: { ...type.caption, color: colors.muted },
    topicTrailing: { flexDirection: 'row', alignItems: 'center', gap: 2 },
    smallBadge: {
      minWidth: 20,
      height: 20,
      borderRadius: radius.pill,
      backgroundColor: colors.warningSoft,
      paddingHorizontal: 6,
      alignItems: 'center',
      justifyContent: 'center',
    },
    smallBadgeText: { ...type.caption, fontSize: 11, fontWeight: '700', color: colors.warning },
    archivedWrap: { marginTop: spacing.xs, gap: spacing.xs },
    archivedToggle: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingVertical: spacing.xs,
      paddingHorizontal: 2,
    },
    archivedToggleText: { ...type.caption, color: colors.muted, fontWeight: '600' },
    sheetWrap: { padding: spacing.md, gap: spacing.md },
    sheetTitle: { ...type.title, fontSize: 16, color: colors.ink, paddingHorizontal: spacing.xs },
  })
}
