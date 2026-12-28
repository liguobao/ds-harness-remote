import { StyleSheet, View } from 'react-native'
import { Download, ImagePlus, Share } from 'lucide-react-native'
import { strings } from '../locales/i18n'
import type { IosFileDestination } from '../services/ios-file-export'
import { Button } from './components'
import { spacing } from './theme'

export const iosFileActionLabel = {
  get share() { return strings.tools.shareFile },
  get files() { return strings.tools.saveToFiles },
  get photos() { return strings.tools.saveToPhotos },
}

export function IosFileActions({ image, busy, disabled, inverse, downloading, onDownload, onExport }: {
  image: boolean
  busy: IosFileDestination | undefined
  disabled?: boolean
  inverse?: boolean
  downloading?: boolean
  onDownload?: () => void
  onExport: (destination: IosFileDestination) => void
}) {
  const variant = inverse ? 'inverse' : 'secondary'
  return (
    <View style={styles.row}>
      {image && (
        <Button label={iosFileActionLabel.photos} loadingLabel={strings.tools.downloading} icon={ImagePlus} variant={variant}
          disabled={disabled || busy !== undefined} loading={busy === 'photos'} onPress={() => onExport('photos')} />
      )}
      <Button label={iosFileActionLabel.share} icon={Share} variant={variant}
        disabled={disabled || busy !== undefined} loading={busy === 'share'} onPress={() => onExport('share')} />
      <Button label={onDownload ? strings.tools.downloadFile : iosFileActionLabel.files} loadingLabel={strings.tools.downloading} icon={Download} variant={variant}
        disabled={disabled || busy !== undefined} loading={downloading || busy === 'files'} onPress={onDownload ?? (() => onExport('files'))} />
    </View>
  )
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: spacing.xs },
})
