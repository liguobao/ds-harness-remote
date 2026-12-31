import { useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { Check, Pencil, Plus, Server, SlidersHorizontal, Trash2, X } from 'lucide-react-native'
import { normalizeServerUrl } from '../lib/server-url'
import { useAppStore } from '../state/store'
import type { ServerProfile } from '../types'
import { strings } from '../locales/i18n'
import { Alert } from '../ui/alert'
import { Button, ErrorBanner, Field, GroupCard, GroupRow, IconButton } from '../ui/components'
import { SheetModal } from '../ui/sheet'
import { useResponsiveLayout } from '../ui/responsive'
import { radius, spacing, type, type ThemeColors } from '../ui/theme'
import { useTheme } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'

function profileSubtitle(profile: ServerProfile): string {
  const host = profile.baseUrl.replace(/^https?:\/\//, '')
  const status = profile.account
    ? strings.serverProfiles.signedInAs(profile.account)
    : strings.serverProfiles.notSignedIn
  return `${host} · ${status}`
}

export interface ServerProfileEditorProps {
  profile?: ServerProfile
  onSaved: (profile?: ServerProfile) => void
  onCancel: () => void
}

function ServerProfileEditor({ profile, onSaved, onCancel }: ServerProfileEditorProps) {
  const addServerProfile = useAppStore(state => state.addServerProfile)
  const updateServerProfile = useAppStore(state => state.updateServerProfile)
  const styles = useThemedStyles(createStyles)

  const [name, setName] = useState(profile?.name ?? '')
  const [url, setUrl] = useState(profile?.baseUrl ?? '')
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string>()

  const isEditing = profile !== undefined
  let urlChanged = false
  if (isEditing && url.trim() !== '') {
    try {
      urlChanged = normalizeServerUrl(url) !== profile.baseUrl
    } catch {
      urlChanged = url.trim() !== profile.baseUrl
    }
  }

  const handleSave = async () => {
    setFormError(undefined)
    if (url.trim() === '') {
      setFormError(strings.validation.serverRequired)
      return
    }
    setSaving(true)
    try {
      if (isEditing) {
        const ok = await updateServerProfile(profile.id, { name, baseUrl: url })
        if (!ok) {
          setFormError(useAppStore.getState().error ?? strings.tools.failed)
          return
        }
        onSaved(profile)
      } else {
        const created = await addServerProfile({ name, baseUrl: url })
        if (created === undefined) {
          setFormError(useAppStore.getState().error ?? strings.tools.failed)
          return
        }
        onSaved(created)
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <View style={styles.editor}>
      <Field
        label={strings.serverProfiles.nameLabel}
        value={name}
        onChangeText={text => {
          setName(text)
          setFormError(undefined)
        }}
        placeholder={strings.serverProfiles.namePlaceholder}
        editable={!saving}
        autoCapitalize="words"
        autoCorrect={false}
      />
      <Field
        label={strings.serverProfiles.urlLabel}
        value={url}
        onChangeText={text => {
          setUrl(text)
          setFormError(undefined)
        }}
        placeholder={strings.serverProfiles.urlPlaceholder}
        editable={!saving}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        hint={strings.serverProfiles.offlineHint}
      />
      {urlChanged && (
        <Text style={styles.warningNote} accessibilityRole="alert">
          {strings.serverProfiles.urlChangeWarning}
        </Text>
      )}
      {formError !== undefined && (
        <Text style={styles.errorNote} accessibilityRole="alert">
          {formError}
        </Text>
      )}
      <View style={styles.editorActions}>
        <View style={styles.flex}>
          <Button
            label={strings.setup.saveServer}
            loading={saving}
            disabled={url.trim() === ''}
            onPress={() => void handleSave()}
          />
        </View>
        <View style={styles.flex}>
          <Button
            label={strings.common.cancel}
            variant="secondary"
            disabled={saving}
            onPress={onCancel}
          />
        </View>
      </View>
    </View>
  )
}

export interface ServerProfilesManagerProps {
  onSwitched?: (outcome: 'switched' | 'reauth') => void
}

export function ServerProfilesManager({ onSwitched }: ServerProfilesManagerProps) {
  useAppStore(state => state.language)
  const serverProfiles = useAppStore(state => state.serverProfiles)
  const activeServerProfileId = useAppStore(state => state.activeServerProfileId)
  const busy = useAppStore(state => state.busyAction === 'server')
  const error = useAppStore(state => state.error)
  const clearError = useAppStore(state => state.clearError)
  const switchServerProfile = useAppStore(state => state.switchServerProfile)
  const deleteServerProfile = useAppStore(state => state.deleteServerProfile)

  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)

  const [mode, setMode] = useState<'list' | 'add' | 'edit'>('list')
  const [editing, setEditing] = useState<ServerProfile>()

  const handleSwitch = async (profile: ServerProfile) => {
    if (busy) return
    const result = await switchServerProfile(profile.id)
    if (result === 'failed') return
    onSwitched?.(result)
  }

  const confirmDelete = (profile: ServerProfile) => {
    const isActive = profile.id === activeServerProfileId
    Alert.alert(
      strings.serverProfiles.deleteTitle,
      isActive
        ? strings.serverProfiles.deleteActiveBody(profile.name)
        : strings.serverProfiles.deleteBody(profile.name),
      [
        { text: strings.common.cancel, style: 'cancel' },
        {
          text: strings.common.delete,
          style: 'destructive',
          onPress: () => {
            void deleteServerProfile(profile.id)
          },
        },
      ],
    )
  }

  if (mode === 'add' || (mode === 'edit' && editing !== undefined)) {
    return (
      <View style={styles.managerContainer}>
        <Text style={styles.formHeading}>
          {mode === 'add' ? strings.serverProfiles.addAction : strings.serverProfiles.editTitle}
        </Text>
        <ServerProfileEditor
          profile={mode === 'edit' ? editing : undefined}
          onSaved={() => {
            setEditing(undefined)
            setMode('list')
          }}
          onCancel={() => {
            setEditing(undefined)
            setMode('list')
          }}
        />
      </View>
    )
  }

  return (
    <View style={styles.managerContainer}>
      {error !== undefined && (
        <ErrorBanner message={error} onDismiss={clearError} />
      )}
      <GroupCard>
        {serverProfiles.length === 0 ? (
          <View style={styles.emptyState}>
            <Text style={styles.emptyTitle}>{strings.serverProfiles.emptyTitle}</Text>
            <Text style={styles.emptyBody}>{strings.serverProfiles.emptyBody}</Text>
          </View>
        ) : (
          serverProfiles.map((profile, index) => {
            const isActive = profile.id === activeServerProfileId
            return (
              <View key={profile.id}>
                <GroupRow
                  first={index === 0}
                  icon={Server}
                  label={profile.name}
                  detail={profileSubtitle(profile)}
                  selected={isActive}
                  chevron={false}
                  disabled={busy}
                  onPress={() => void handleSwitch(profile)}
                  accessory={
                    <View style={styles.rowActions}>
                      {isActive && (
                        <View style={styles.currentBadge}>
                          <Text style={styles.currentBadgeText}>{strings.serverProfiles.currentTag}</Text>
                        </View>
                      )}
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={strings.serverProfiles.editTitle}
                        hitSlop={6}
                        disabled={busy}
                        onPress={() => {
                          clearError()
                          setEditing(profile)
                          setMode('edit')
                        }}
                        style={({ pressed }) => [styles.actionBtn, pressed && styles.actionBtnPressed]}
                      >
                        <Pencil size={16} color={colors.muted} strokeWidth={1.8} />
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={strings.serverProfiles.deleteTitle}
                        hitSlop={6}
                        disabled={busy}
                        onPress={() => confirmDelete(profile)}
                        style={({ pressed }) => [styles.actionBtn, pressed && styles.actionBtnPressed]}
                      >
                        <Trash2 size={16} color={colors.danger} strokeWidth={1.8} />
                      </Pressable>
                    </View>
                  }
                />
              </View>
            )
          })
        )}
      </GroupCard>
      <Text style={styles.hint}>{strings.serverProfiles.offlineHint}</Text>
      <GroupCard>
        <GroupRow
          first
          icon={Plus}
          label={strings.serverProfiles.addAction}
          disabled={busy}
          chevron={false}
          onPress={() => {
            clearError()
            setEditing(undefined)
            setMode('add')
          }}
        />
      </GroupCard>
    </View>
  )
}

export interface ServerSwitcherSheetProps {
  visible: boolean
  onClose: () => void
  onSwitched?: (outcome: 'switched' | 'reauth') => void
  onManageServers?: () => void
}

export function ServerSwitcherSheet({ visible, onClose, onSwitched, onManageServers }: ServerSwitcherSheetProps) {
  useAppStore(state => state.language)
  const serverProfiles = useAppStore(state => state.serverProfiles)
  const activeServerProfileId = useAppStore(state => state.activeServerProfileId)
  const busy = useAppStore(state => state.busyAction === 'server')
  const error = useAppStore(state => state.error)
  const clearError = useAppStore(state => state.clearError)
  const switchServerProfile = useAppStore(state => state.switchServerProfile)

  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const { sheetAsDialog } = useResponsiveLayout()

  const [adding, setAdding] = useState(false)
  const [switchingId, setSwitchingId] = useState<string>()

  const dismiss = () => {
    if (busy) return
    setAdding(false)
    setSwitchingId(undefined)
    onClose()
  }

  const handleSelect = async (profile: ServerProfile) => {
    if (busy) return
    setSwitchingId(profile.id)
    try {
      const result = await switchServerProfile(profile.id)
      if (result === 'failed') return
      setAdding(false)
      onClose()
      onSwitched?.(result)
    } finally {
      setSwitchingId(undefined)
    }
  }

  return (
    <SheetModal
      visible={visible}
      onClose={dismiss}
      backdropStyle={styles.backdrop}
      sheetStyle={[
        styles.sheet,
        sheetAsDialog ? { paddingTop: spacing.lg, paddingBottom: spacing.lg } : undefined,
      ]}
    >
      <View style={styles.sheetHeader}>
        <Text style={styles.title} numberOfLines={1}>
          {adding ? strings.serverProfiles.addAction : strings.serverProfiles.switchTitle}
        </Text>
        <IconButton label={strings.common.close} icon={X} onPress={dismiss} />
      </View>

      {error !== undefined && !adding && (
        <ErrorBanner
          message={error}
          onDismiss={clearError}
          style={styles.errorBanner}
        />
      )}

      {adding ? (
        <View style={styles.editorWrap}>
          <ServerProfileEditor
            onSaved={() => {
              setAdding(false)
            }}
            onCancel={() => setAdding(false)}
          />
        </View>
      ) : (
        <>
          <View style={styles.listViewport}>
            <ScrollView
              style={styles.scroll}
              contentContainerStyle={styles.scrollContent}
              showsVerticalScrollIndicator={false}
            >
              <GroupCard>
                {serverProfiles.length === 0 ? (
                  <View style={styles.emptyState}>
                    <Text style={styles.emptyTitle}>{strings.serverProfiles.emptyTitle}</Text>
                    <Text style={styles.emptyBody}>{strings.serverProfiles.emptyBody}</Text>
                  </View>
                ) : (
                  serverProfiles.map((profile, index) => {
                    const isActive = profile.id === activeServerProfileId
                    const isSwitching = switchingId === profile.id && busy
                    return (
                      <GroupRow
                        key={profile.id}
                        first={index === 0}
                        icon={Server}
                        label={profile.name}
                        detail={profileSubtitle(profile)}
                        selected={isActive}
                        chevron={false}
                        disabled={busy}
                        onPress={() => void handleSelect(profile)}
                        accessory={
                          isSwitching
                            ? <ActivityIndicator size="small" color={colors.primary} />
                            : isActive
                              ? <Check size={19} color={colors.primary} strokeWidth={2.2} />
                              : undefined
                        }
                      />
                    )
                  })
                )}
              </GroupCard>
            </ScrollView>
          </View>
          <View style={styles.bottomCard}>
            <GroupCard>
              <GroupRow
                first
                icon={Plus}
                label={strings.serverProfiles.addAction}
                disabled={busy}
                chevron={false}
                onPress={() => {
                  clearError()
                  setAdding(true)
                }}
              />
              {onManageServers !== undefined && (
                <GroupRow
                  icon={SlidersHorizontal}
                  label={strings.serverProfiles.manageTitle}
                  disabled={busy}
                  onPress={() => {
                    setAdding(false)
                    onClose()
                    onManageServers()
                  }}
                />
              )}
            </GroupCard>
          </View>
        </>
      )}
    </SheetModal>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    flex: { flex: 1 },
    backdrop: { flex: 1, backgroundColor: colors.modalBackdrop, justifyContent: 'flex-end' },
    sheet: {
      paddingHorizontal: 0,
      paddingTop: 0,
      gap: spacing.md,
    },
    sheetHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.xs,
      paddingHorizontal: spacing.lg,
    },
    errorBanner: { marginHorizontal: spacing.lg },
    title: { ...type.heading, fontSize: 18, fontWeight: '700', color: colors.ink, flex: 1 },
    listViewport: { flexShrink: 1, marginHorizontal: spacing.lg, borderRadius: radius.xl, overflow: 'hidden' },
    scroll: { flexGrow: 0, flexShrink: 1 },
    scrollContent: { gap: spacing.md },
    bottomCard: { paddingHorizontal: spacing.lg },
    editorWrap: { paddingHorizontal: spacing.lg },
    managerContainer: { gap: spacing.md },
    formHeading: { ...type.heading, fontSize: 16, fontWeight: '700', color: colors.ink },
    editor: { gap: spacing.md },
    editorActions: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.xs },
    warningNote: { ...type.caption, color: colors.warning, paddingHorizontal: spacing.xs },
    errorNote: { ...type.caption, color: colors.danger, paddingHorizontal: spacing.xs },
    hint: { ...type.caption, color: colors.muted, paddingHorizontal: spacing.md },
    emptyState: { paddingVertical: spacing.xl, paddingHorizontal: spacing.md, alignItems: 'center', gap: spacing.xs },
    emptyTitle: { ...type.bodyStrong, color: colors.ink, textAlign: 'center' },
    emptyBody: { ...type.small, color: colors.muted, textAlign: 'center' },
    rowActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    currentBadge: {
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: radius.pill,
      backgroundColor: colors.primarySoft,
    },
    currentBadgeText: { ...type.caption, fontSize: 11, fontWeight: '600', color: colors.primary },
    actionBtn: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
    actionBtnPressed: { backgroundColor: colors.surfaceMuted },
  })
}
