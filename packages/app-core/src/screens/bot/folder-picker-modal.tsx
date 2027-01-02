import { useEffect, useState } from 'react'
import { Modal, Pressable, ScrollView, Text, View } from 'react-native'
import { ThemedTextInput } from '../../ui/themed-text-input'
import { Check, ChevronLeft, ChevronRight, FileText, Folder, X } from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import type { BotRemoteClient } from '../../services/bot-catalog'
import { Button } from '../../ui/components'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { ModalSurface } from '../chat/modal'
import { createSharedPanelStyles, type SharedPanelStyles } from './panel-styles'
import {
  parseFolderBrowseResponse,
  parseKnownFoldersResponse,
  type BrowseFolderEntry,
  type KnownFolderItem,
} from './panel-utils'

function FolderListStep({
  teamMode,
  value,
  knownFolders,
  colors,
  styles,
  onPickAndClose,
  onStartBrowse,
  onStartType,
}: {
  teamMode?: boolean
  value?: string
  knownFolders: KnownFolderItem[]
  colors: ThemeColors
  styles: SharedPanelStyles
  onPickAndClose: (folder: string) => void
  onStartBrowse: () => void
  onStartType: () => void
}) {
  return (
    <ScrollView style={{ maxHeight: 380 }} contentContainerStyle={{ gap: 8 }}>
      {!teamMode && (
        <Pressable onPress={() => onPickAndClose('')} style={styles.listRow}>
          <Folder size={18} color={colors.muted} />
          <Text style={[styles.rowTitle, { flex: 1 }]}>{s.bots.teamWorkspace}</Text>
          {!value && <Check size={18} color={colors.primary} />}
        </Pressable>
      )}
      {knownFolders.map(folder => (
        <Pressable key={folder.path} onPress={() => onPickAndClose(folder.path)} style={styles.listRow}>
          <Folder size={18} color={colors.muted} />
          <View style={{ flex: 1 }}>
            <Text style={styles.rowTitle}>{folder.title}</Text>
            <Text style={styles.rowSub} numberOfLines={1}>{folder.path}</Text>
          </View>
          {value === folder.path && <Check size={18} color={colors.primary} />}
        </Pressable>
      ))}
      <View style={styles.divider} />
      <Pressable onPress={onStartBrowse} style={styles.listRow}>
        <Folder size={18} color={colors.ink} />
        <Text style={[styles.rowTitle, { flex: 1 }]}>{s.bots.browseFolders}</Text>
        <ChevronRight size={16} color={colors.muted} />
      </Pressable>
      <Pressable onPress={onStartType} style={styles.listRow}>
        <FileText size={18} color={colors.ink} />
        <Text style={[styles.rowTitle, { flex: 1 }]}>{s.bots.enterPath}</Text>
        <ChevronRight size={16} color={colors.muted} />
      </Pressable>
    </ScrollView>
  )
}

function FolderBrowseStep({
  browsePath,
  browseParent,
  browseEntries,
  colors,
  styles,
  onNavigate,
  onBackToList,
  onPickCurrent,
}: {
  browsePath: string
  browseParent: string | null
  browseEntries: BrowseFolderEntry[]
  colors: ThemeColors
  styles: SharedPanelStyles
  onNavigate: (targetPath: string) => void
  onBackToList: () => void
  onPickCurrent: () => void
}) {
  return (
    <View style={{ gap: 10, maxHeight: 420, flexShrink: 1, minHeight: 0 }}>
      <Text style={styles.rowSub} numberOfLines={1}>{browsePath}</Text>
      <ScrollView style={{ maxHeight: 280 }}>
        {browseParent ? (
          <Pressable onPress={() => onNavigate(browseParent)} style={styles.listRow}>
            <ChevronLeft size={16} color={colors.muted} />
            <Text style={styles.rowTitle}>..</Text>
          </Pressable>
        ) : null}
        {browseEntries.map(entry => (
          <Pressable key={entry.path} onPress={() => onNavigate(entry.path)} style={styles.listRow}>
            <Folder size={17} color={colors.muted} />
            <Text style={[styles.rowTitle, { flex: 1 }]}>{entry.name}</Text>
            <ChevronRight size={16} color={colors.muted} />
          </Pressable>
        ))}
      </ScrollView>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
        <Button label={s.bots.cancel} variant="secondary" onPress={onBackToList} />
        <Button label={s.bots.useThisFolder} disabled={!browsePath} onPress={onPickCurrent} />
      </View>
    </View>
  )
}

function FolderTypeStep({
  draftPath,
  colors,
  styles,
  onChangeDraft,
  onBackToList,
  onConfirm,
}: {
  draftPath: string
  colors: ThemeColors
  styles: SharedPanelStyles
  onChangeDraft: (value: string) => void
  onBackToList: () => void
  onConfirm: () => void
}) {
  return (
    <View style={{ gap: 12 }}>
      <ThemedTextInput
        value={draftPath}
        onChangeText={onChangeDraft}
        placeholder="/path/to/workspace"
        placeholderTextColor={colors.muted}
        autoCapitalize="none"
        autoCorrect={false}
        style={styles.input}
      />
      <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
        <Button label={s.bots.cancel} variant="secondary" onPress={onBackToList} />
        <Button label={s.bots.useThisFolder} disabled={!draftPath.trim()} onPress={onConfirm} />
      </View>
    </View>
  )
}

/**
 * Folder picker modal modeled on DS-Bot's `folder-menu.js`.
 */
export function BotFolderPickerModal({
  visible,
  value,
  teamMode,
  client,
  onPick,
  onClose,
}: {
  visible: boolean
  value?: string
  teamMode?: boolean
  client?: BotRemoteClient
  onPick: (folder: string) => void
  onClose: () => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createSharedPanelStyles)
  const [mode, setMode] = useState<'list' | 'browse' | 'type'>('list')
  const [knownFolders, setKnownFolders] = useState<KnownFolderItem[]>([])
  const [browsePath, setBrowsePath] = useState('')
  const [browseParent, setBrowseParent] = useState<string | null>(null)
  const [browseEntries, setBrowseEntries] = useState<BrowseFolderEntry[]>([])
  const [draftPath, setDraftPath] = useState(value ?? '')

  useEffect(() => {
    if (!visible || !client) return
    setMode('list')
    setDraftPath(value ?? '')
    void client
      .call('folders')
      .then(res => setKnownFolders(parseKnownFoldersResponse(res)))
      .catch(() => setKnownFolders([]))
  }, [visible, client, value])

  const loadBrowse = async (targetPath?: string) => {
    if (!client) return
    try {
      const res = await client.call('folder-list', targetPath ? { path: targetPath } : {})
      const parsed = parseFolderBrowseResponse(res)
      setBrowsePath(parsed.path)
      setBrowseParent(parsed.parent)
      setBrowseEntries(parsed.entries)
      setMode('browse')
    } catch {
      setMode('type')
    }
  }

  const pickAndClose = (folder: string) => {
    onPick(folder)
    onClose()
  }

  if (!visible) return null

  return (
    <Modal transparent animationType="fade" visible onRequestClose={onClose}>
      <ModalSurface onClose={onClose}>
        <View style={{ gap: 14, flexShrink: 1, minHeight: 0 }}>
          <View style={styles.sheetHeader}>
            <Text style={styles.sheetTitle}>{teamMode ? s.bots.teamWorkspace : s.bots.workingFolder}</Text>
            <Pressable onPress={onClose} hitSlop={8}>
              <X size={20} color={colors.muted} />
            </Pressable>
          </View>

          {mode === 'list' && (
            <FolderListStep
              teamMode={teamMode}
              value={value}
              knownFolders={knownFolders}
              colors={colors}
              styles={styles}
              onPickAndClose={pickAndClose}
              onStartBrowse={() => void loadBrowse(value)}
              onStartType={() => setMode('type')}
            />
          )}

          {mode === 'browse' && (
            <FolderBrowseStep
              browsePath={browsePath}
              browseParent={browseParent}
              browseEntries={browseEntries}
              colors={colors}
              styles={styles}
              onNavigate={targetPath => void loadBrowse(targetPath)}
              onBackToList={() => setMode('list')}
              onPickCurrent={() => pickAndClose(browsePath)}
            />
          )}

          {mode === 'type' && (
            <FolderTypeStep
              draftPath={draftPath}
              colors={colors}
              styles={styles}
              onChangeDraft={setDraftPath}
              onBackToList={() => setMode('list')}
              onConfirm={() => pickAndClose(draftPath.trim())}
            />
          )}
        </View>
      </ModalSurface>
    </Modal>
  )
}
