import { useRef, useState } from 'react'
import { Pressable, Text, useWindowDimensions, View } from 'react-native'
import { CheckCircle2, Download, ExternalLink, MoreHorizontal, RefreshCw, Share2, Trash2, X } from 'lucide-react-native'
import { strings as t } from '../../locales/i18n'
import { sanitizeOpenFileName } from '../../services/workspace-file-preview'
import { dismissDownload, markDownloadsRead, type DownloadTask } from '../../state/download-tasks'
import { Alert } from '../../ui/alert'
import { findSavedDownload, findSavedPreview, type LocalDownload } from '../../services/download-cache'
import { MenuActionRow } from '../../ui/menu-row'
import { SheetModal } from '../../ui/sheet'
import { FileViewerModal } from '../workspace-file-viewer'
import { IconButton } from '../../ui/components'
import { useTheme } from '../../ui/theme-context'
import { openAndroidDownload, saveWorkspaceDownload } from '../workspace-download'
import type { AttentionInboxStyles } from './styles'

export function DownloadRow({ task, first, styles }: {
  task: DownloadTask
  first: boolean
  styles: AttentionInboxStyles
}) {
  const { colors } = useTheme()
  const running = task.state === 'running'
  const finished = task.state === 'finished'
  const Status = finished ? CheckCircle2 : Download
  const [panel, setPanel] = useState<{ local: LocalDownload; uri?: string } | 'menu' | null>(null)
  const opening = useRef(false)
  const close = () => setPanel(null)
  const open = async (action: 'open' | 'choose' | 'share') => {
    close()
    if (!finished || opening.current) return
    opening.current = true
    markDownloadsRead(task)
    try {
      if (action === 'open') {
        const local = task.uri ? await findSavedPreview(task.ref, task.path, task.stat)
          : await findSavedDownload(task.ref, task.stat)
        if (task.controller.signal.aborted) return
        if (local) {
          setPanel({ local, uri: task.uri })
          return
        }
      }
      if (!task.uri) {
        Alert.alert(t.tools.openDownload, t.tools.noLocalCopy, [
          { text: t.common.cancel, style: 'cancel' },
          { text: t.tools.redownload, onPress: () => void saveWorkspaceDownload(task) },
        ])
        return
      }
      await openAndroidDownload(task.uri, sanitizeOpenFileName(task.filename), task.controller.signal, action)
    } catch {
      if (action === 'share') Alert.alert(t.tools.shareFile, t.tools.shareDownloadFailed)
      else Alert.alert(t.tools.openDownload, t.tools.openExternalUnavailable)
    } finally {
      opening.current = false
    }
  }
  return (
    <View style={[styles.row, !first && styles.rowBorder]}>
      <Pressable
        style={({ pressed }) => [styles.downloadBody, pressed && styles.pressed]}
        accessibilityRole={finished ? 'button' : undefined}
        disabled={!finished}
        accessibilityLabel={finished ? t.tools.openDownload + ' ' + task.filename : undefined}
        onPress={() => void open('open')}
      >
        <Status size={20} color={task.read ? colors.muted : colors.primary} />
        <View style={styles.rowBody}>
          <Text style={styles.rowTitle} numberOfLines={1} ellipsizeMode="middle">{task.filename}</Text>
          {running ? <DownloadProgress task={task} styles={styles} /> : (
            <Text style={styles.rowSummary} numberOfLines={2}>{task.error ?? (task.uri ? t.tools.savedToDownloads : t.tools.localCopy)}</Text>
          )}
        </View>
      </Pressable>
      {finished && (
        <>
          {task.uri ? <IconButton label={t.settings.more} icon={MoreHorizontal} onPress={() => setPanel('menu')} />
            : <IconButton label={t.tools.removeDownloadRecord} icon={Trash2} onPress={() => dismissDownload(task)} />}
          {panel && panel !== 'menu' && (
            <FileViewerModal visible sessionId={task.sessionId} file={task.path} offline
              savedFile={panel} onClose={close} />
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
      {task.state === 'attention' && <IconButton label={t.common.retry} icon={RefreshCw} onPress={() => void saveWorkspaceDownload(task)} />}
      {!finished && <IconButton disabled={task.publishing} label={running ? t.common.cancel : t.common.close} icon={X} onPress={() => dismissDownload(task)} />}
    </View>
  )
}

// At most seven monospace cells, including the unit. Keep trailing zeros
// so the decimal point stays in place between consecutive samples.
function downloadSize(bytes: number) {
  if (bytes <= 0) return '0B'
  if (bytes < 1024) return bytes + 'B'
  const unit = bytes >= 1024 ** 3 ? 3 : bytes >= 1024 ** 2 ? 2 : 1
  const value = bytes / 1024 ** unit
  const label = value.toFixed(2)
  const number = label.length <= 5 ? label : value.toFixed(1)
  return (number.length <= 5 ? number : value.toFixed(0)) + ['B', 'KB', 'MB', 'GB'][unit]
}

function DownloadProgress({ task, styles }: { task: DownloadTask; styles: AttentionInboxStyles }) {
  const { colors } = useTheme()
  const { fontScale } = useWindowDimensions()
  const [width, setWidth] = useState(0)
  const percent = task.totalBytes ? Math.min(100, Math.floor(task.receivedBytes * 100 / task.totalBytes)) : undefined
  const size = downloadSize(task.receivedBytes)
  const total = task.totalBytes === undefined ? '—' : downloadSize(task.totalBytes)
  const speed = task.speed === undefined ? '—' : downloadSize(task.speed) + '/s'
  const progress = percent === undefined ? '—' : percent + '%'
  // Only available space and system text scaling affect layout, never the values.
  const compact = width > 0 && width < 228 * fontScale
  return (
    <>
      <View accessibilityRole="progressbar" accessibilityLabel={t.tools.downloading}
        accessibilityValue={percent === undefined ? { text: size } : { min: 0, max: 100, now: percent }}
        onLayout={event => setWidth(event.nativeEvent.layout.width)}
        style={{ height: 4, borderRadius: 2, overflow: 'hidden', backgroundColor: colors.surfaceStrong }}>
        <View style={{ height: 4, width: `${percent ?? 0}%`, backgroundColor: colors.primary }} />
      </View>
      <View style={compact ? undefined : styles.downloadNumbers}>
        <Text style={[styles.downloadValue, !compact && { flex: 16 }]} numberOfLines={1} adjustsFontSizeToFit>
          {size.padStart(7, '\u00a0') + '/' + total.padStart(7, '\u00a0')}
        </Text>
        <Text style={[styles.downloadValue, !compact && { flex: 15 }, { textAlign: 'right' }]} numberOfLines={1} adjustsFontSizeToFit>
          {speed.padStart(9, '\u00a0') + ' ' + progress.padStart(4, '\u00a0')}
        </Text>
      </View>
    </>
  )
}
