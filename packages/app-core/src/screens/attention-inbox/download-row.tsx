import { useState } from 'react'
import { Pressable, Text, View } from 'react-native'
import { CheckCircle2, Download, ExternalLink, MoreHorizontal, RefreshCw, Share2, Trash2, X } from 'lucide-react-native'
import { strings as t } from '../../locales/i18n'
import { sanitizeOpenFileName } from '../../services/workspace-file-preview'
import { dismissDownload, markDownloadsRead, type DownloadTask } from '../../state/download-tasks'
import { Alert } from '../../ui/alert'
import { useAppStore } from '../../state/store'
import { MenuActionRow } from '../../ui/menu-row'
import { SheetModal } from '../../ui/sheet'
import { FileViewerModal } from '../workspace-file-viewer'
import { IconButton } from '../../ui/components'
import { useTheme } from '../../ui/theme-context'
import { openAndroidDownload, saveAndroidDownload } from '../android-download'
import { formatSubmittedFileSize } from '../chat/submitted-files'
import type { AttentionInboxStyles } from './styles'

export function DownloadRow({ task, first, styles }: {
  task: DownloadTask
  first: boolean
  styles: AttentionInboxStyles
}) {
  const { colors } = useTheme()
  const running = task.state === 'running'
  const percent = task.totalBytes ? Math.min(100, Math.floor(task.receivedBytes * 100 / task.totalBytes)) : undefined
  const size = formatSubmittedFileSize(task.receivedBytes) ?? '0 B'
  const total = task.totalBytes ? ' / ' + formatSubmittedFileSize(task.totalBytes) : ''
  const speed = task.speed ? ' · ' + formatSubmittedFileSize(task.speed) + '/s' : ''
  const Status = task.uri ? CheckCircle2 : Download
  const [panel, setPanel] = useState<'preview' | 'menu' | null>(null)
  const connected = useAppStore(state => state.connection.phase === 'connected')
  const close = () => setPanel(null)
  const open = async (action: 'open' | 'choose' | 'share') => {
    close()
    if (!task.uri) return
    markDownloadsRead(task)
    try {
      await openAndroidDownload(task.uri, sanitizeOpenFileName(task.filename), task.controller.signal, action)
    } catch {
      if (action === 'share') Alert.alert(t.tools.shareFile, t.tools.shareDownloadFailed)
      else Alert.alert(t.tools.openDownload, t.tools.openExternalUnavailable)
    }
  }
  return (
    <View style={[styles.row, !first && styles.rowBorder]}>
      <Pressable
        style={({ pressed }) => [styles.downloadBody, pressed && styles.pressed]}
        accessibilityRole={task.uri ? 'button' : undefined}
        disabled={!task.uri}
        onPress={() => {
          markDownloadsRead(task)
          setPanel('preview')
        }}
      >
        <Status size={20} color={task.read ? colors.muted : colors.primary} />
        <View style={styles.rowBody}>
          <Text style={styles.rowTitle} numberOfLines={1} ellipsizeMode="middle">{task.filename}</Text>
          {running && percent !== undefined && (
            <View accessibilityRole="progressbar" accessibilityLabel={t.tools.downloading}
              accessibilityValue={{ min: 0, max: 100, now: percent }}
              style={{ height: 4, borderRadius: 2, overflow: 'hidden', backgroundColor: colors.surfaceStrong }}>
              <View style={{ height: 4, width: `${percent}%`, backgroundColor: colors.primary }} />
            </View>
          )}
          <Text style={styles.rowSummary} numberOfLines={2}>
            {running ? size + total + speed + (percent === undefined ? '' : ' · ' + percent + '%')
              : task.error ?? t.tools.savedToDownloads}
          </Text>
        </View>
      </Pressable>
      {task.uri && (
        <>
          <IconButton label={t.tools.openDownload} icon={ExternalLink} onPress={() => void open('open')} />
          <IconButton label={t.settings.more} icon={MoreHorizontal} onPress={() => setPanel('menu')} />
          {panel === 'preview' && (
            <FileViewerModal visible sessionId={task.sessionId} file={task.path} offline={!connected} onClose={close} />
          )}
          <SheetModal visible={panel === 'menu'} onClose={close}>
            <Text style={styles.rowTitle} numberOfLines={1} ellipsizeMode="middle">{task.filename}</Text>
            <MenuActionRow label={t.tools.shareFile} icon={<Share2 size={19} color={colors.ink} />}
              style={styles.row} labelStyle={styles.rowTitle} pressedStyle={styles.rowPressed} onPress={() => void open('share')} />
            <MenuActionRow label={t.tools.openExternal} icon={<ExternalLink size={19} color={colors.ink} />}
              style={styles.row} labelStyle={styles.rowTitle} pressedStyle={styles.rowPressed} onPress={() => void open('choose')} />
            <MenuActionRow label={t.tools.removeDownloadRecord} icon={<Trash2 size={19} color={colors.danger} />}
              style={styles.row} labelStyle={styles.rowTitle} pressedStyle={styles.rowPressed} danger
              dangerLabelStyle={{ color: colors.danger }} onPress={() => dismissDownload(task)} />
          </SheetModal>
        </>
      )}
      {task.state === 'attention' && <IconButton label={t.common.retry} icon={RefreshCw} onPress={() => void saveAndroidDownload(task)} />}
      {!task.uri && !task.publishing && <IconButton label={running ? t.common.cancel : t.common.close} icon={X} onPress={() => dismissDownload(task)} />}
    </View>
  )
}
