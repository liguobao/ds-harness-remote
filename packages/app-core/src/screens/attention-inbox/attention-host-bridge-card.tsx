import { Pressable, Text, View } from 'react-native'
import { ArrowRightLeft } from 'lucide-react-native'
import { strings } from '../../locales/i18n'
import type { RemoteDevice } from '../../types'
import type { ThemeColors } from '../../ui/theme'
import type {
  DigestBreakdownDescriptor,
  DigestBreakdownKind,
  RemoteHintKind,
} from './model'
import type { AttentionInboxStyles } from './styles'
import type { AttentionSurfacePalette, AttentionToneTokens } from './theme'

function resolveDigestChipPresentation(
  kind: DigestBreakdownKind,
  palette: AttentionSurfacePalette,
): { label: string; tone: AttentionToneTokens } {
  switch (kind) {
    case 'approval':
      return { label: strings.attention.statusApproval, tone: palette.approval }
    case 'question':
      return { label: strings.attention.statusQuestion, tone: palette.question }
    case 'running':
      return { label: strings.attention.statusRunning, tone: palette.running }
    case 'failed':
      return { label: strings.attention.statusFailed, tone: palette.failed }
    case 'completed':
      return { label: strings.attention.statusCompleted, tone: palette.completed }
  }
}

function resolveRemoteHintText(hintKind: RemoteHintKind): string {
  switch (hintKind) {
    case 'none':
      return ''
    case 'untrusted':
      return strings.attention.hostUntrusted
    case 'offline':
      return strings.attention.hostOffline
    case 'snapshot-cleared':
      return strings.attention.hostSnapshotCleared
    case 'snapshot-recent':
      return strings.attention.hostSnapshotRecent
    case 'snapshot-stale':
      return strings.attention.hostSnapshotStale
    case 'blind':
      return strings.attention.hostBlindHint
  }
}

export function AttentionHostBridgeCard({
  host,
  canSwitch,
  onSwitchHost,
  onOpenRemoteHosts,
  digestDescriptors,
  remoteHintKind,
  colors,
  palette,
  styles,
}: {
  host: RemoteDevice
  canSwitch: boolean
  onSwitchHost?: (device: RemoteDevice) => void
  onOpenRemoteHosts?: () => void
  digestDescriptors: readonly DigestBreakdownDescriptor[]
  remoteHintKind: RemoteHintKind
  colors: ThemeColors
  palette: AttentionSurfacePalette
  styles: AttentionInboxStyles
}) {
  const remoteHintText = resolveRemoteHintText(remoteHintKind)

  return (
    <View style={styles.hostBridgeCard}>
      <View style={styles.hostBridgeTop}>
        <View style={styles.hostBridgeMeta}>
          <Text style={styles.hostBridgeName} numberOfLines={1}>{host.name}</Text>
          <Text style={styles.hostBridgeStatus} numberOfLines={1}>
            {!host.trusted
              ? strings.attention.hostUntrusted
              : host.online
                ? strings.attention.hostOnlineDigest
                : strings.attention.hostOffline}
          </Text>
        </View>
        {canSwitch && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.attention.hostSwitch}
            onPress={() => onSwitchHost?.(host)}
            style={({ pressed }) => [styles.switchHostBtn, pressed && styles.pressed]}
          >
            <ArrowRightLeft size={13} color={colors.onInverse} strokeWidth={2.2} />
            <Text style={styles.switchHostBtnText} numberOfLines={1}>
              {strings.attention.hostSwitch}
            </Text>
          </Pressable>
        )}
        {!host.trusted && onOpenRemoteHosts !== undefined && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.attention.hostManage}
            onPress={onOpenRemoteHosts}
            style={({ pressed }) => [styles.switchHostSecondaryBtn, pressed && styles.pressed]}
          >
            <Text style={styles.switchHostSecondaryText} numberOfLines={1}>
              {strings.attention.hostManage}
            </Text>
          </Pressable>
        )}
      </View>

      {digestDescriptors.length > 0 && (
        <View style={styles.digestChipsRow}>
          {digestDescriptors.map(descriptor => {
            const { label, tone } = resolveDigestChipPresentation(descriptor.kind, palette)
            return (
              <View
                key={descriptor.key}
                style={[
                  styles.digestChip,
                  { backgroundColor: tone.bg, borderColor: tone.border },
                ]}
              >
                <View style={[styles.digestChipDot, { backgroundColor: tone.dot }]} />
                <Text style={[styles.digestChipText, { color: tone.fg }]}>
                  {`${label} ${descriptor.count}`}
                </Text>
              </View>
            )
          })}
        </View>
      )}

      <Text style={styles.hostBridgeHint}>{remoteHintText}</Text>
    </View>
  )
}
