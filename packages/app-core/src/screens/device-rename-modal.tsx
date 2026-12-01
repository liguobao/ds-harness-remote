import { useRef, useState } from 'react'
import { StyleSheet, Text, TextInput } from 'react-native'
import { MAX_DEVICE_NAME_LENGTH } from '@dsh-remote/protocol'
import { strings } from '../locales/i18n'
import { useAppStore } from '../state/store'
import type { RemoteDevice } from '../types'
import { Button } from '../ui/components'
import { FormDialog } from '../ui/form-dialog'
import { radius, spacing, type, type ThemeColors } from '../ui/theme'
import { useTheme } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'

export function DeviceRenameModal({ device, onClose }: { device: RemoteDevice; onClose: () => void }) {
  const [visible, setVisible] = useState(true)
  const [name, setName] = useState(device.name)
  const [error, setError] = useState<string>()
  const pending = useRef(false)
  const rename = useAppStore(state => state.renameDevice)
  const busyAction = useAppStore(state => state.busyAction)
  const busy = busyAction === `rename-device:${device.deviceId}`
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const trimmed = name.trim()
  // The protocol validates the name in UTF-8 bytes (packages/protocol's
  // boundedUtf8Schema), while String#length counts UTF-16 code units. One CJK
  // character is 1 code unit but 3 bytes, so a 43-character Chinese name passed
  // here and was rejected by the Host. Measure the same unit the wire uses.
  const byteLength = new TextEncoder().encode(trimmed).byteLength
  const valid = trimmed.length > 0 && byteLength <= MAX_DEVICE_NAME_LENGTH
  const close = () => { if (!pending.current) setVisible(false) }
  const save = async () => {
    if (!valid || pending.current || busyAction !== undefined) return
    pending.current = true
    setError(undefined)
    try {
      if (await rename(device.deviceId, trimmed)) setVisible(false)
      else setError(useAppStore.getState().error ?? strings.tools.failed)
    } finally {
      pending.current = false
    }
  }

  return (
    <FormDialog visible={visible} onClosed={onClose} title={strings.devices.renameTitle} onClose={close} busy={busy}>
      <TextInput
        style={styles.input}
        accessibilityLabel={strings.devices.namePlaceholder}
        value={name}
        onChangeText={value => { setName(value); setError(undefined) }}
        placeholder={strings.devices.namePlaceholder}
        placeholderTextColor={colors.muted}
        autoFocus
        selectTextOnFocus
        maxLength={MAX_DEVICE_NAME_LENGTH}
        editable={busyAction === undefined}
        returnKeyType="done"
        onSubmitEditing={() => void save()}
      />
      <Text style={styles.hint}>{strings.devices.renameHint}</Text>
      {error !== undefined && <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.error}>{error}</Text>}
      {/* Save/Cancel live in the scroll body: a landscape window with the
          IME open can be shorter than the title fixes plus both buttons. */}
      <Button label={strings.devices.saveName} onPress={() => void save()} loading={busy} disabled={!valid || busyAction !== undefined} />
      <Button label={strings.common.cancel} variant="quiet" onPress={close} disabled={busy} />
    </FormDialog>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    input: { ...type.body, color: colors.ink, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, padding: spacing.sm, minHeight: 48 },
    hint: { ...type.small, color: colors.muted },
    error: { ...type.small, color: colors.danger },
  })
}
