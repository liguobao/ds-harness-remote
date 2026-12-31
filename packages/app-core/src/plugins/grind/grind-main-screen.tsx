import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
  ArrowLeft,
  BookOpen,
  CalendarClock,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Compass,
  Download,
  Eye,
  FileText,
  HelpCircle,
  Image as ImageIcon,
  Layers,
  Lightbulb,
  Menu,
  MessageSquare,
  Play,
  Puzzle,
  RefreshCw,
  Send,
  Settings,
  SkipForward,
  Sparkles,
  Upload,
  X,
} from 'lucide-react-native'
import * as DocumentPicker from 'expo-document-picker'
import * as ImagePicker from 'expo-image-picker'
import { File as LocalFile } from 'expo-file-system'
import { strings } from '../../locales/i18n'
import { saveBotDownloadedFile } from '../../services/bot-media'
import { browseScope } from '../../services/browse-memory'
import { GRIND_UPLOAD_MAX_BYTES, type GrindCourseState } from '../../services/grind-catalog'
import { GRIND_RECALL_ITEM_ID, useGrindStore } from '../../state/grind-store'
import { useAppStore } from '../../state/store'
import {
  BlurHeaderFrame,
  Button,
  ErrorBanner,
  IconButton,
  RefreshAction,
  TopBar,
} from '../../ui/components'
import { radius, spacing, type } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import type { PluginReadiness } from '../types'
import { GrindBrandIcon, grindStageLabel, statusDescriptionForGrind } from './brand-icon'
import { GrindWhiteboardView } from './grind-whiteboard-view'

export interface GrindMainScreenProps {
  readiness: PluginReadiness
  selectedItemId?: string
  onSelectItem: (itemId?: string) => void
  onOpenDrawer?: () => void
  onBackToAgent: () => void
  onOpenSettings?: () => void
  onOpenPlugins?: () => void
  splitView?: boolean
  screenActive?: boolean
}

type TopicSubTab = 'course' | 'whiteboard' | 'notes'

export function GrindMainScreen({
  readiness,
  selectedItemId,
  onSelectItem,
  onOpenDrawer,
  onBackToAgent,
  onOpenSettings,
  onOpenPlugins,
  splitView = false,
  screenActive = true,
}: GrindMainScreenProps) {
  const styles = useThemedStyles(createStyles)
  const { colors } = useTheme()
  const connected = useAppStore(state => state.connection.phase === 'connected')
  const refreshPluginAccess = useAppStore(state => state.refreshPluginAccess)
  const scope = useAppStore(browseScope)

  const topics = useGrindStore(state => state.topics)
  const recall = useGrindStore(state => state.recall)
  const activity = useGrindStore(state => state.activity)
  const storeSelectedId = useGrindStore(state => state.selectedItemId)
  const courseState = useGrindStore(state => state.courseState)
  const courseNotes = useGrindStore(state => state.courseNotes)
  const lectureState = useGrindStore(state => state.lectureState)
  const lectureJots = useGrindStore(state => state.lectureJots)
  const lectureEfforts = useGrindStore(state => state.lectureEfforts)
  const lectureLabArt = useGrindStore(state => state.lectureLabArt)
  const loading = useGrindStore(state => state.loading)
  const topicLoading = useGrindStore(state => state.topicLoading)
  const busy = useGrindStore(state => state.busy)
  const uploadProgress = useGrindStore(state => state.uploadProgress)
  const error = useGrindStore(state => state.error)
  const actionError = useGrindStore(state => state.actionError)

  const effectiveItemId = selectedItemId ?? storeSelectedId
  const isOverview = effectiveItemId === undefined || effectiveItemId === GRIND_RECALL_ITEM_ID

  const [subTab, setSubTab] = useState<TopicSubTab>('course')
  const [recallRevealed, setRecallRevealed] = useState(false)
  const [recallAnswer, setRecallAnswer] = useState('')
  const [courseInput, setCourseInput] = useState('')
  const [selectedOptionId, setSelectedOptionId] = useState<string>()
  const pollOwnerRef = useRef<symbol>(Symbol('grind-main-screen'))

  useEffect(() => {
    useGrindStore.getState().ensureScope(scope)
  }, [scope])

  useEffect(() => {
    if (selectedItemId !== undefined && selectedItemId !== useGrindStore.getState().selectedItemId) {
      useGrindStore.getState().setSelectedItemId(selectedItemId)
    }
  }, [selectedItemId])

  useEffect(() => {
    if (readiness !== 'ready' || !connected || !screenActive) return
    const owner = pollOwnerRef.current
    void useGrindStore.getState().refreshOverview(false)
    if (effectiveItemId !== undefined && effectiveItemId !== GRIND_RECALL_ITEM_ID) {
      void useGrindStore.getState().loadTopic(effectiveItemId)
    }
    useGrindStore.getState().startPolling(owner)
    return () => {
      useGrindStore.getState().stopPolling(owner)
    }
  }, [readiness, connected, screenActive, effectiveItemId, scope])

  useEffect(() => {
    setRecallRevealed(false)
    setRecallAnswer('')
    setCourseInput('')
    setSelectedOptionId(undefined)
    if (isOverview) setSubTab('course')
  }, [effectiveItemId, isOverview])

  const handleRefresh = useCallback(async () => {
    if (!connected) return
    await refreshPluginAccess().catch(() => undefined)
    if (readiness !== 'ready') return
    await useGrindStore.getState().refreshOverview(true)
    if (effectiveItemId !== undefined && effectiveItemId !== GRIND_RECALL_ITEM_ID) {
      await useGrindStore.getState().loadTopic(effectiveItemId)
      if (subTab === 'whiteboard' || courseState?.lectureActive) {
        await useGrindStore.getState().loadLecture(effectiveItemId)
      }
    }
  }, [connected, readiness, effectiveItemId, subTab, courseState?.lectureActive, refreshPluginAccess])

  const runCourseAction = useCallback(async (subpath: string, extra?: Record<string, unknown>) => {
    const trimmed = courseInput.trim()
    const payload: Record<string, unknown> = {
      ...(trimmed.length > 0 ? { text: trimmed, answer: trimmed, message: trimmed, query: trimmed } : {}),
      ...(selectedOptionId !== undefined ? { choice: selectedOptionId, option: selectedOptionId, id: selectedOptionId } : {}),
      ...(extra ?? {}),
    }
    const ok = await useGrindStore.getState().performCourseAction(subpath, payload)
    if (ok) {
      setCourseInput('')
      setSelectedOptionId(undefined)
    }
  }, [courseInput, selectedOptionId])

  const runApiAction = useCallback(async (subpath: string, extra?: Record<string, unknown>) => {
    const trimmed = courseInput.trim()
    const payload: Record<string, unknown> = {
      ...(trimmed.length > 0 ? { text: trimmed, feedback: trimmed } : {}),
      ...(extra ?? {}),
    }
    const ok = await useGrindStore.getState().performApiAction(subpath, payload)
    if (ok) setCourseInput('')
  }, [courseInput])

  const handleSubmitRecall = useCallback(async (cardId: string, rating?: string) => {
    const trimmed = recallAnswer.trim()
    const ok = await useGrindStore.getState().submitRecall({
      cardId,
      id: cardId,
      ...(rating !== undefined ? { rating, grade: rating } : {}),
      ...(trimmed.length > 0 ? { answer: trimmed } : {}),
    })
    if (ok) {
      setRecallRevealed(false)
      setRecallAnswer('')
    }
  }, [recallAnswer])

  const handleOpenCourseSession = useCallback(async () => {
    if (effectiveItemId === undefined || effectiveItemId === GRIND_RECALL_ITEM_ID || busy) return
    await useGrindStore.getState().openCourseSession(effectiveItemId, onBackToAgent)
  }, [effectiveItemId, busy, onBackToAgent])

  const handleUploadDocument = useCallback(async () => {
    if (busy) return
    try {
      const picked = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true, multiple: false })
      if (picked.canceled || picked.assets.length === 0) return
      const asset = picked.assets[0]
      if (asset === undefined) return
      if (asset.size !== undefined && asset.size > GRIND_UPLOAD_MAX_BYTES) {
        useGrindStore.setState({ actionError: strings.grind.uploadTooLarge })
        return
      }
      const bytes = await new LocalFile(asset.uri).bytes()
      await useGrindStore.getState().uploadMaterial({
        name: asset.name || 'material.pdf',
        bytes,
        mime: asset.mimeType ?? undefined,
        target: 'book/add',
        sessionId: effectiveItemId !== undefined && effectiveItemId !== GRIND_RECALL_ITEM_ID ? effectiveItemId : undefined,
      })
    } catch (cause) {
      useGrindStore.setState({
        actionError: cause instanceof Error ? cause.message : strings.grind.uploadFailed,
      })
    }
  }, [busy, effectiveItemId])

  const handleUploadPhoto = useCallback(async () => {
    if (busy) return
    try {
      const picked = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: false,
        quality: 0.9,
      })
      if (picked.canceled || picked.assets.length === 0) return
      const asset = picked.assets[0]
      if (asset === undefined) return
      if (asset.fileSize !== undefined && asset.fileSize > GRIND_UPLOAD_MAX_BYTES) {
        useGrindStore.setState({ actionError: strings.grind.uploadTooLarge })
        return
      }
      const bytes = await new LocalFile(asset.uri).bytes()
      await useGrindStore.getState().uploadMaterial({
        name: asset.fileName ?? `photo-${Date.now()}.jpg`,
        bytes,
        mime: asset.mimeType ?? 'image/jpeg',
        target: 'book/photos',
        sessionId: effectiveItemId !== undefined && effectiveItemId !== GRIND_RECALL_ITEM_ID ? effectiveItemId : undefined,
      })
    } catch (cause) {
      useGrindStore.setState({
        actionError: cause instanceof Error ? cause.message : strings.grind.uploadFailed,
      })
    }
  }, [busy, effectiveItemId])

  const handleExportCourse = useCallback(async () => {
    if (effectiveItemId === undefined || effectiveItemId === GRIND_RECALL_ITEM_ID || busy) return
    const file = await useGrindStore.getState().exportCourse(effectiveItemId)
    if (file !== undefined) {
      await saveBotDownloadedFile(file)
    }
  }, [effectiveItemId, busy])

  const handleExportLesson = useCallback(async () => {
    if (effectiveItemId === undefined || effectiveItemId === GRIND_RECALL_ITEM_ID || busy) return
    const key = courseState?.shareKey ?? effectiveItemId
    const file = await useGrindStore.getState().exportLessonHtml(key, true)
    if (file !== undefined) {
      await saveBotDownloadedFile(file)
    }
  }, [effectiveItemId, courseState?.shareKey, busy])

  const handleExportNotes = useCallback(async () => {
    if (effectiveItemId === undefined || effectiveItemId === GRIND_RECALL_ITEM_ID || busy) return
    const key = courseState?.shareKey ?? effectiveItemId
    const file = await useGrindStore.getState().exportNotesHtml(key, 'clean')
    if (file !== undefined) {
      await saveBotDownloadedFile(file)
    }
  }, [effectiveItemId, courseState?.shareKey, busy])

  const selectedTopicSummary = useMemo(
    () => topics.find(item => item.id === effectiveItemId),
    [topics, effectiveItemId],
  )

  const headerTitle = isOverview
    ? 'Grind'
    : (courseState?.title ?? selectedTopicSummary?.title ?? 'Grind')
  const headerSubtitle = readiness !== 'ready'
    ? statusDescriptionForGrind(readiness).pill
    : isOverview
      ? (recall && recall.dueCount > 0 ? strings.grind.dueCards(recall.dueCount) : strings.grind.todayRecall)
      : grindStageLabel(courseState?.stage ?? selectedTopicSummary?.stage ?? 'unknown')

  if (readiness !== 'ready') {
    const copy = statusDescriptionForGrind(readiness)
    return (
      <BlurHeaderFrame
        inset
        header={
          <TopBar
            title="Grind"
            subtitle={copy.pill}
            backIcon={!splitView && onOpenDrawer !== undefined ? Menu : undefined}
            backLabel={!splitView && onOpenDrawer !== undefined ? strings.chat.openHostSessions : undefined}
            onBack={!splitView ? onOpenDrawer : undefined}
            action={
              onOpenSettings !== undefined ? (
                <IconButton
                  dense
                  label={strings.extensions.grindSettingsTitle}
                  icon={Settings}
                  onPress={onOpenSettings}
                />
              ) : undefined
            }
          />
        }
      >
        <ScrollView style={styles.scroll} contentContainerStyle={styles.centeredContent} showsVerticalScrollIndicator={false}>
          <View style={styles.unreadyCard}>
            <GrindBrandIcon size={44} />
            <View style={styles.statusPillMuted}>
              <Text style={styles.statusPillTextMuted}>{copy.pill}</Text>
            </View>
            <Text style={styles.unreadyTitle}>{copy.title}</Text>
            <Text style={styles.unreadyBody}>{copy.body}</Text>
            <View style={styles.unreadyActions}>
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
                  variant="secondary"
                  onPress={onOpenPlugins}
                />
              )}
              <Button
                label={strings.extensions.switchBackToAgent}
                icon={ArrowLeft}
                variant="quiet"
                onPress={onBackToAgent}
              />
            </View>
          </View>
        </ScrollView>
      </BlurHeaderFrame>
    )
  }

  const currentRecallCard = recall?.cards[0]

  return (
    <BlurHeaderFrame
      inset
      header={
        <TopBar
          title={headerTitle}
          subtitle={headerSubtitle}
          backIcon={!splitView && onOpenDrawer !== undefined ? Menu : undefined}
          backLabel={!splitView && onOpenDrawer !== undefined ? strings.chat.openHostSessions : undefined}
          onBack={!splitView ? onOpenDrawer : undefined}
          action={
            <View style={styles.topBarActions}>
              {!isOverview && effectiveItemId !== undefined && (
                <IconButton
                  dense
                  label={strings.grind.openCourseSession}
                  icon={MessageSquare}
                  disabled={busy}
                  onPress={() => void handleOpenCourseSession()}
                />
              )}
              <RefreshAction refreshing={loading || topicLoading} onPress={() => void handleRefresh()} />
              {onOpenSettings !== undefined && (
                <IconButton
                  dense
                  label={strings.extensions.grindSettingsTitle}
                  icon={Settings}
                  onPress={onOpenSettings}
                />
              )}
            </View>
          }
        />
      }
    >
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={loading || topicLoading}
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

        {uploadProgress !== undefined && (
          <View style={styles.uploadBanner}>
            <View style={styles.uploadBannerCopy}>
              <Text style={styles.uploadBannerTitle} numberOfLines={1}>
                {strings.grind.uploadingMaterial(uploadProgress.name)}
              </Text>
              <Text style={styles.metaCaption}>
                {strings.grind.uploadProgress(uploadProgress.sentChunks, uploadProgress.totalChunks)}
              </Text>
            </View>
            <IconButton
              dense
              label={strings.common.cancel}
              icon={X}
              onPress={() => useGrindStore.getState().cancelUpload()}
            />
          </View>
        )}

        {isOverview ? (
          <View style={styles.column}>
            <View style={styles.card}>
              <View style={styles.cardHeaderRow}>
                <View style={styles.cardTitleGroup}>
                  <CalendarClock size={18} color={colors.primary} />
                  <Text style={styles.cardTitle}>{strings.grind.todayRecall}</Text>
                </View>
                <View style={styles.pillInfo}>
                  <Text style={styles.pillInfoText}>
                    {recall && recall.dueCount > 0 ? strings.grind.dueCards(recall.dueCount) : strings.grind.noDueCards}
                  </Text>
                </View>
              </View>

              {recall !== undefined && recall.reviewedToday > 0 && (
                <Text style={styles.metaCaption}>{strings.grind.recallReviewedToday(recall.reviewedToday)}</Text>
              )}

              {currentRecallCard !== undefined ? (
                <View style={styles.recallCardBody}>
                  {currentRecallCard.topicTitle !== undefined && (
                    <Text style={styles.metaCaption}>{currentRecallCard.topicTitle}</Text>
                  )}
                  <Text style={styles.promptText}>{currentRecallCard.prompt}</Text>
                  {currentRecallCard.hint !== undefined && (
                    <Text style={styles.hintCaption}>{currentRecallCard.hint}</Text>
                  )}

                  {!recallRevealed ? (
                    <View style={styles.stackSm}>
                      <TextInput
                        value={recallAnswer}
                        onChangeText={setRecallAnswer}
                        placeholder={strings.grind.answerPlaceholder}
                        placeholderTextColor={colors.subtle}
                        style={styles.input}
                        multiline
                        editable={!busy}
                      />
                      <View style={styles.rowWrap}>
                        <Button
                          label={strings.grind.showAnswer}
                          icon={Eye}
                          variant="secondary"
                          onPress={() => setRecallRevealed(true)}
                        />
                        {recallAnswer.trim().length > 0 && (
                          <Button
                            label={strings.grind.submitAnswer}
                            icon={Send}
                            variant="primary"
                            loading={busy}
                            disabled={busy}
                            onPress={() => void handleSubmitRecall(currentRecallCard.id)}
                          />
                        )}
                      </View>
                    </View>
                  ) : (
                    <View style={styles.stackSm}>
                      {currentRecallCard.answer !== undefined && (
                        <View style={styles.answerBox}>
                          <Text style={styles.answerText}>{currentRecallCard.answer}</Text>
                        </View>
                      )}
                      <View style={styles.ratingRow}>
                        {([
                          ['again', strings.grind.rateAgain],
                          ['hard', strings.grind.rateHard],
                          ['good', strings.grind.rateGood],
                          ['easy', strings.grind.rateEasy],
                        ] as const).map(([rating, label]) => (
                          <Pressable
                            key={rating}
                            accessibilityRole="button"
                            disabled={busy}
                            onPress={() => void handleSubmitRecall(currentRecallCard.id, rating)}
                            style={({ pressed }) => [styles.ratingBtn, pressed && styles.pressed, busy && styles.disabled]}
                          >
                            <Text style={styles.ratingBtnText}>{label}</Text>
                          </Pressable>
                        ))}
                      </View>
                    </View>
                  )}
                </View>
              ) : (
                <View style={styles.doneBanner}>
                  <CheckCircle2 size={18} color={colors.success} />
                  <Text style={styles.doneText}>{strings.grind.noDueCards}</Text>
                </View>
              )}
            </View>

            <View style={styles.card}>
              <View style={styles.cardTitleGroup}>
                <Sparkles size={17} color={colors.ink} />
                <Text style={styles.cardTitle}>{strings.grind.recentActivity}</Text>
              </View>
              {activity.length === 0 ? (
                <Text style={styles.metaCaption}>{strings.grind.noActivity}</Text>
              ) : (
                <View style={styles.activityList}>
                  {activity.map(item => (
                    <Pressable
                      key={item.id}
                      accessibilityRole="button"
                      disabled={item.topicId === undefined}
                      onPress={() => {
                        if (item.topicId !== undefined) {
                          useGrindStore.getState().setSelectedItemId(item.topicId)
                          onSelectItem(item.topicId)
                        }
                      }}
                      style={({ pressed }) => [styles.activityRow, pressed && item.topicId !== undefined && styles.pressed]}
                    >
                      <View style={styles.activityCopy}>
                        <Text style={styles.activityTitle}>{item.title}</Text>
                        {item.detail !== undefined && <Text style={styles.metaCaption}>{item.detail}</Text>}
                      </View>
                      {item.timestamp !== undefined && (
                        <Text style={styles.metaCaption}>{item.timestamp}</Text>
                      )}
                    </Pressable>
                  ))}
                </View>
              )}
            </View>
          </View>
        ) : (
          <View style={styles.column}>
            <View style={styles.rowWrap}>
              <Button
                label={strings.grind.openCourseSession}
                icon={MessageSquare}
                variant="secondary"
                disabled={busy}
                onPress={() => void handleOpenCourseSession()}
              />
              <Button
                label={strings.grind.uploadMaterial}
                icon={Upload}
                variant="quiet"
                disabled={busy}
                onPress={() => void handleUploadDocument()}
              />
              <Button
                label={strings.grind.uploadPhotos}
                icon={ImageIcon}
                variant="quiet"
                disabled={busy}
                onPress={() => void handleUploadPhoto()}
              />
              <Button
                label={strings.grind.exportCourse}
                icon={Download}
                variant="quiet"
                disabled={busy}
                onPress={() => void handleExportCourse()}
              />
              <Button
                label={strings.grind.exportLesson}
                icon={Download}
                variant="quiet"
                disabled={busy}
                onPress={() => void handleExportLesson()}
              />
              <Button
                label={strings.grind.exportNotes}
                icon={Download}
                variant="quiet"
                disabled={busy}
                onPress={() => void handleExportNotes()}
              />
            </View>

            <View style={styles.tabBar}>
              {([
                ['course', strings.grind.courseTab, BookOpen],
                ['whiteboard', strings.grind.whiteboardTab, Layers],
                ['notes', strings.grind.notesTab, FileText],
              ] as const).map(([key, label, Icon]) => {
                const active = subTab === key
                return (
                  <Pressable
                    key={key}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: active }}
                    onPress={() => {
                      setSubTab(key)
                      if (key === 'whiteboard' && effectiveItemId !== undefined) {
                        void useGrindStore.getState().loadLecture(effectiveItemId)
                      }
                    }}
                    style={[styles.tabItem, active && styles.tabItemActive]}
                  >
                    <Icon size={15} color={active ? colors.primary : colors.muted} />
                    <Text style={[styles.tabLabel, active && styles.tabLabelActive]}>{label}</Text>
                  </Pressable>
                )
              })}
            </View>

            {subTab === 'whiteboard' && effectiveItemId !== undefined ? (
              <GrindWhiteboardView
                topicId={effectiveItemId}
                lectureState={lectureState}
                jots={lectureJots}
                efforts={lectureEfforts}
                labArt={lectureLabArt}
                busy={busy}
              />
            ) : subTab === 'notes' ? (
              <View style={styles.column}>
                <View style={styles.readonlyBanner}>
                  <FileText size={15} color={colors.muted} />
                  <Text style={styles.readonlyBannerText}>{strings.grind.notesReadonlyBanner}</Text>
                </View>
                {courseNotes.length === 0 ? (
                  <View style={styles.card}>
                    <Text style={styles.metaCaption}>{strings.grind.noNotes}</Text>
                  </View>
                ) : (
                  courseNotes.map(note => (
                    <View key={note.id} style={styles.card}>
                      <Text style={styles.cardTitle}>{note.title}</Text>
                      <Text style={styles.bodyText} selectable>{note.body}</Text>
                    </View>
                  ))
                )}
              </View>
            ) : topicLoading && courseState === undefined ? (
              <View style={styles.loadingCard}>
                <ActivityIndicator size="small" color={colors.primary} />
              </View>
            ) : (
              <CourseStagePanel
                courseState={courseState}
                courseInput={courseInput}
                onChangeCourseInput={setCourseInput}
                selectedOptionId={selectedOptionId}
                onSelectOptionId={setSelectedOptionId}
                busy={busy}
                onCourseAction={runCourseAction}
                onApiAction={runApiAction}
                onOpenWhiteboard={() => {
                  setSubTab('whiteboard')
                  if (effectiveItemId !== undefined) {
                    void useGrindStore.getState().loadLecture(effectiveItemId)
                  }
                }}
              />
            )}
          </View>
        )}
      </ScrollView>
    </BlurHeaderFrame>
  )
}

function CourseStagePanel({
  courseState,
  courseInput,
  onChangeCourseInput,
  selectedOptionId,
  onSelectOptionId,
  busy,
  onCourseAction,
  onApiAction,
  onOpenWhiteboard,
}: {
  courseState?: GrindCourseState
  courseInput: string
  onChangeCourseInput: (value: string) => void
  selectedOptionId?: string
  onSelectOptionId: (id?: string) => void
  busy: boolean
  onCourseAction: (subpath: string, extra?: Record<string, unknown>) => Promise<void>
  onApiAction: (subpath: string, extra?: Record<string, unknown>) => Promise<void>
  onOpenWhiteboard: () => void
}) {
  const styles = useThemedStyles(createStyles)
  const { colors } = useTheme()
  const stage = courseState?.stage ?? 'unknown'

  return (
    <View style={styles.column}>
      <View style={styles.card}>
        <View style={styles.cardHeaderRow}>
          <View style={styles.stageBadge}>
            <Compass size={13} color={colors.primary} />
            <Text style={styles.stageBadgeText}>{grindStageLabel(stage)}</Text>
          </View>
          {courseState?.progressPercent !== undefined && (
            <Text style={styles.metaCaption}>{courseState.progressPercent}%</Text>
          )}
        </View>

        {courseState?.subtitle !== undefined && (
          <Text style={styles.cardTitle}>{courseState.subtitle}</Text>
        )}
        {courseState?.prompt !== undefined && (
          <Text style={styles.promptText}>{courseState.prompt}</Text>
        )}
        {courseState?.body !== undefined && (
          <Text style={styles.bodyText} selectable>{courseState.body}</Text>
        )}
        {courseState?.feedback !== undefined && (
          <View style={styles.answerBox}>
            <Text style={styles.answerText}>{courseState.feedback}</Text>
          </View>
        )}

        {courseState !== undefined && courseState.options.length > 0 && (
          <View style={styles.optionList}>
            {courseState.options.map(opt => {
              const selected = selectedOptionId === opt.id || (selectedOptionId === undefined && opt.selected === true)
              return (
                <Pressable
                  key={opt.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => onSelectOptionId(selected ? undefined : opt.id)}
                  style={[styles.optionRow, selected && styles.optionRowSelected]}
                >
                  <View style={styles.optionCopy}>
                    <Text style={[styles.optionLabel, selected && styles.optionLabelSelected]}>{opt.label}</Text>
                    {opt.detail !== undefined && <Text style={styles.metaCaption}>{opt.detail}</Text>}
                  </View>
                  {selected && <Check size={16} color={colors.primary} />}
                </Pressable>
              )
            })}
          </View>
        )}

        {courseState?.goalSummary !== undefined && (
          <View style={styles.subSection}>
            <Text style={styles.subLabel}>{strings.grind.goalLabel}</Text>
            <Text style={styles.bodyText}>{courseState.goalSummary}</Text>
          </View>
        )}

        {courseState !== undefined && (courseState.blueprintSummary !== undefined || courseState.planItems.length > 0) && (
          <View style={styles.subSection}>
            <Text style={styles.subLabel}>{strings.grind.blueprintLabel}</Text>
            {courseState.blueprintSummary !== undefined && (
              <Text style={styles.bodyText}>{courseState.blueprintSummary}</Text>
            )}
            {courseState.planItems.map((item, idx) => (
              <Text key={`${idx}-${item}`} style={styles.planBullet}>
                {idx + 1}. {item}
              </Text>
            ))}
          </View>
        )}
      </View>

      <View style={styles.card}>
        <TextInput
          value={courseInput}
          onChangeText={onChangeCourseInput}
          placeholder={strings.grind.inputPlaceholder}
          placeholderTextColor={colors.subtle}
          style={styles.input}
          multiline
          editable={!busy}
        />

        {stage === 'asking' && (
          <View style={styles.actionGrid}>
            <Button label={strings.grind.courseBasics} icon={Send} variant="primary" loading={busy} disabled={busy} onPress={() => void onCourseAction('basics')} />
            <Button label={strings.grind.courseWay} icon={Compass} variant="secondary" disabled={busy} onPress={() => void onCourseAction('way')} />
            <Button label={strings.grind.courseAnswers} icon={Check} variant="secondary" disabled={busy} onPress={() => void onCourseAction('answers')} />
            <Button label={strings.grind.courseSkipIntake} icon={SkipForward} variant="quiet" disabled={busy} onPress={() => void onCourseAction('intake/skip')} />
          </View>
        )}

        {(stage === 'picking' || stage === 'gauging') && (
          <View style={styles.actionGrid}>
            <Button label={strings.grind.gaugeAnswer} icon={Send} variant="primary" loading={busy} disabled={busy} onPress={() => void onCourseAction('gauge/answer')} />
            <Button label={strings.grind.gaugeMove} icon={Play} variant="secondary" disabled={busy} onPress={() => void onCourseAction('gauge/move')} />
            <Button label={strings.grind.gaugeSkip} icon={SkipForward} variant="secondary" disabled={busy} onPress={() => void onCourseAction('gauge/skip')} />
            <Button label={strings.grind.gaugeSettle} icon={CheckCircle2} variant="secondary" disabled={busy} onPress={() => void onCourseAction('gauge/settle')} />
            <Button label={strings.grind.gaugePace} icon={Compass} variant="quiet" disabled={busy} onPress={() => void onCourseAction('gauge/pace')} />
            <Button label={strings.grind.textbookDraft} icon={BookOpen} variant="quiet" disabled={busy} onPress={() => void onCourseAction('textbooks/draft')} />
            <Button label={strings.grind.textbookSearch} icon={BookOpen} variant="quiet" disabled={busy} onPress={() => void onCourseAction('textbooks/search')} />
            <Button label={strings.grind.textbookSelect} icon={Check} variant="quiet" disabled={busy} onPress={() => void onCourseAction('textbooks')} />
            <Button label={strings.grind.examPick} icon={ClipboardCheck} variant="quiet" disabled={busy} onPress={() => void onCourseAction('exam/pick')} />
            <Button label={strings.grind.examMove} icon={Play} variant="quiet" disabled={busy} onPress={() => void onCourseAction('exam/move')} />
          </View>
        )}

        {stage === 'draft' && (
          <View style={styles.actionGrid}>
            <Button label={strings.grind.planConfirm} icon={CheckCircle2} variant="primary" loading={busy} disabled={busy} onPress={() => void onCourseAction('plan/confirm')} />
            <Button label={strings.grind.planEdit} icon={Send} variant="secondary" disabled={busy} onPress={() => void onCourseAction('plan/edit')} />
            <Button label={strings.grind.planAsk} icon={HelpCircle} variant="secondary" disabled={busy} onPress={() => void onCourseAction('plan/ask')} />
            <Button label={strings.grind.planKeep} icon={Check} variant="secondary" disabled={busy} onPress={() => void onCourseAction('plan/keep')} />
            <Button label={strings.grind.planPreview} icon={Eye} variant="quiet" disabled={busy} onPress={() => void onApiAction('blueprint/preview')} />
          </View>
        )}

        {(stage === 'learning' || stage === 'finished' || stage === 'unknown') && (
          <View style={styles.actionGrid}>
            <Button label={strings.grind.lessonStart} icon={Play} variant="primary" loading={busy} disabled={busy} onPress={() => void onCourseAction('lesson')} />
            {courseState?.canStartLecture !== false && (
              <Button label={strings.grind.whiteboardTab} icon={Layers} variant="secondary" disabled={busy} onPress={onOpenWhiteboard} />
            )}
            <Button label={strings.grind.lessonAgain} icon={RefreshCw} variant="secondary" disabled={busy} onPress={() => void onCourseAction('lesson/again')} />
            <Button label={strings.grind.lessonKeep} icon={Check} variant="secondary" disabled={busy} onPress={() => void onCourseAction('lesson/keep')} />
            <Button label={strings.grind.lessonRest} icon={Sparkles} variant="quiet" disabled={busy} onPress={() => void onCourseAction('lesson/rest')} />
            <Button label={strings.grind.quizStart} icon={ClipboardCheck} variant="secondary" disabled={busy} onPress={() => void onCourseAction('quiz')} />
            <Button label={strings.grind.quizAnswer} icon={Send} variant="secondary" disabled={busy} onPress={() => void onCourseAction('quiz/answer')} />
            <Button label={strings.grind.quizCheck} icon={Check} variant="quiet" disabled={busy} onPress={() => void onCourseAction('check')} />
            <Button label={strings.grind.quizSkip} icon={SkipForward} variant="quiet" disabled={busy} onPress={() => void onCourseAction('quiz/skip')} />
            <Button label={strings.grind.workStart} icon={BookOpen} variant="secondary" disabled={busy} onPress={() => void onCourseAction('work')} />
            <Button label={strings.grind.workAgain} icon={RefreshCw} variant="quiet" disabled={busy} onPress={() => void onCourseAction('work/again')} />
            <Button label={strings.grind.workBridge} icon={Compass} variant="quiet" disabled={busy} onPress={() => void onCourseAction('work/bridge')} />
            <Button label={strings.grind.workSwitch} icon={Layers} variant="quiet" disabled={busy} onPress={() => void onCourseAction('work/switch')} />
            <Button label={strings.grind.workSkip} icon={SkipForward} variant="quiet" disabled={busy} onPress={() => void onCourseAction('work/skip')} />
            <Button label={strings.grind.askPrompt} icon={HelpCircle} variant="secondary" disabled={busy} onPress={() => void onCourseAction('ask')} />
            <Button label={strings.grind.nudgePrompt} icon={Lightbulb} variant="quiet" disabled={busy} onPress={() => void onCourseAction('nudge')} />
            <Button label={strings.grind.freshenCourse} icon={RefreshCw} variant="quiet" disabled={busy} onPress={() => void onCourseAction('freshen')} />
          </View>
        )}
      </View>
    </View>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    scroll: { flex: 1 },
    content: { padding: spacing.md, paddingBottom: spacing.xl + 24, gap: spacing.md },
    centeredContent: {
      flexGrow: 1,
      justifyContent: 'center',
      alignItems: 'center',
      padding: spacing.xl,
    },
    column: { gap: spacing.md, width: '100%', maxWidth: 760, alignSelf: 'center' },
    topBarActions: { flexDirection: 'row', alignItems: 'center', gap: 4 },
    uploadBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: colors.card,
      borderRadius: radius.md,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      gap: spacing.sm,
    },
    uploadBannerCopy: { flex: 1, gap: 2 },
    uploadBannerTitle: { ...type.caption, fontWeight: '600', color: colors.ink },
    unreadyCard: {
      width: '100%',
      maxWidth: 440,
      backgroundColor: colors.card,
      borderRadius: radius.xl,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      padding: spacing.xl,
      alignItems: 'center',
      gap: spacing.md,
    },
    statusPillMuted: {
      borderRadius: radius.pill,
      paddingHorizontal: spacing.sm,
      paddingVertical: 3,
      backgroundColor: colors.surfaceStrong,
    },
    statusPillTextMuted: { ...type.caption, fontWeight: '600', color: colors.muted },
    unreadyTitle: { ...type.title, color: colors.ink, textAlign: 'center' },
    unreadyBody: { ...type.body, color: colors.muted, textAlign: 'center', lineHeight: 22 },
    unreadyActions: { width: '100%', gap: spacing.sm, marginTop: spacing.xs },
    card: {
      backgroundColor: colors.card,
      borderRadius: radius.lg,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      padding: spacing.md,
      gap: spacing.sm,
    },
    loadingCard: { padding: spacing.xl, alignItems: 'center' },
    cardHeaderRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
    cardTitleGroup: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, flex: 1 },
    cardTitle: { ...type.title, fontSize: 16, color: colors.ink },
    pillInfo: {
      borderRadius: radius.pill,
      backgroundColor: colors.primarySoft,
      paddingHorizontal: spacing.sm,
      paddingVertical: 3,
    },
    pillInfoText: { ...type.caption, fontWeight: '700', color: colors.primary },
    metaCaption: { ...type.caption, color: colors.muted },
    hintCaption: { ...type.caption, color: colors.muted, fontStyle: 'italic' },
    recallCardBody: { gap: spacing.sm, paddingTop: spacing.xs },
    promptText: { ...type.body, fontWeight: '600', color: colors.ink, lineHeight: 22 },
    bodyText: { ...type.body, color: colors.ink, lineHeight: 22 },
    stackSm: { gap: spacing.sm },
    rowWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
    input: {
      minHeight: 44,
      maxHeight: 120,
      backgroundColor: colors.surface,
      borderRadius: radius.md,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs + 2,
      ...type.body,
      fontSize: 14,
      color: colors.ink,
    },
    answerBox: {
      backgroundColor: colors.surfaceStrong,
      borderRadius: radius.md,
      padding: spacing.sm,
    },
    answerText: { ...type.body, fontSize: 14, color: colors.ink, lineHeight: 20 },
    ratingRow: { flexDirection: 'row', gap: spacing.xs },
    ratingBtn: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: colors.surfaceStrong,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
    },
    ratingBtnText: { ...type.caption, fontWeight: '700', color: colors.ink },
    doneBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      backgroundColor: colors.successSoft,
      borderRadius: radius.md,
      padding: spacing.sm,
    },
    doneText: { ...type.caption, fontWeight: '600', color: colors.success },
    activityList: { gap: spacing.xs },
    activityRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: spacing.xs + 2,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.separator,
      gap: spacing.sm,
    },
    activityCopy: { flex: 1, gap: 2 },
    activityTitle: { ...type.body, fontSize: 14, color: colors.ink },
    tabBar: {
      flexDirection: 'row',
      backgroundColor: colors.surfaceStrong,
      borderRadius: radius.lg,
      padding: 4,
      gap: 4,
    },
    tabItem: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      paddingVertical: spacing.xs + 2,
      borderRadius: radius.md,
    },
    tabItemActive: { backgroundColor: colors.card },
    tabLabel: { ...type.caption, fontWeight: '600', color: colors.muted },
    tabLabelActive: { color: colors.primary },
    readonlyBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      backgroundColor: colors.surfaceStrong,
      borderRadius: radius.md,
      padding: spacing.sm,
    },
    readonlyBannerText: { ...type.caption, color: colors.muted, flex: 1, lineHeight: 18 },
    stageBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      backgroundColor: colors.primarySoft,
      paddingHorizontal: spacing.sm,
      paddingVertical: 3,
      borderRadius: radius.pill,
    },
    stageBadgeText: { ...type.caption, fontWeight: '700', color: colors.primary },
    optionList: { gap: spacing.xs },
    optionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: colors.surface,
      borderRadius: radius.md,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs + 2,
      gap: spacing.sm,
    },
    optionRowSelected: { backgroundColor: colors.primarySoft, borderColor: colors.primary },
    optionCopy: { flex: 1, gap: 2 },
    optionLabel: { ...type.body, fontSize: 14, color: colors.ink },
    optionLabelSelected: { color: colors.primary, fontWeight: '600' },
    subSection: { gap: 4, paddingTop: spacing.xs },
    subLabel: { ...type.caption, fontWeight: '700', color: colors.muted },
    planBullet: { ...type.body, fontSize: 14, color: colors.ink, lineHeight: 20 },
    actionGrid: { gap: spacing.xs },
    pressed: { opacity: 0.8 },
    disabled: { opacity: 0.45 },
  })
}
