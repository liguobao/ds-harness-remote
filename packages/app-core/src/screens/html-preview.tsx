import { useCallback, useMemo, useState } from 'react'
import { Platform, StyleSheet, Text, View } from 'react-native'
import { WebView } from 'react-native-webview'
import { strings as t } from '../locales/i18n'
import { allowsHtmlPreviewNavigation, prepareHtmlPreviewDocument } from '../services/html-preview'
import { Button } from '../ui/components'
import { spacing } from '../ui/theme'
import { useTheme } from '../ui/theme-context'

export function HtmlPreview({ source, label }: { source: string; label: string }) {
  const { colors } = useTheme()
  const html = useMemo(() => prepareHtmlPreviewDocument(source), [source])
  const [revision, setRevision] = useState(0)
  const [failed, setFailed] = useState(false)
  const fail = useCallback(() => setFailed(true), [])
  const retry = () => {
    setFailed(false)
    setRevision(value => value + 1)
  }

  if (failed) {
    return <View style={styles.error}>
      <Text accessibilityRole="alert" style={{ color: colors.danger }}>{t.tools.previewFailed}</Text>
      <Button label={t.tools.retry} variant="secondary" onPress={retry} />
    </View>
  }

  return <WebView
    accessibilityLabel={label}
    key={revision}
    source={{ html, baseUrl: 'about:blank' }}
    style={styles.viewer}
    originWhitelist={['*']}
    javaScriptEnabled={false}
    incognito
    cacheEnabled={false}
    domStorageEnabled={false}
    thirdPartyCookiesEnabled={false}
    sharedCookiesEnabled={false}
    allowFileAccess={false}
    allowFileAccessFromFileURLs={false}
    allowUniversalAccessFromFileURLs={false}
    javaScriptCanOpenWindowsAutomatically={false}
    mixedContentMode="never"
    setSupportMultipleWindows={false}
    setBuiltInZoomControls
    setDisplayZoomControls={false}
    allowsLinkPreview={false}
    {...(Platform.OS === 'ios' ? { dataDetectorTypes: 'none' as const } : {})}
    allowsBackForwardNavigationGestures={false}
    onOpenWindow={() => undefined}
    onShouldStartLoadWithRequest={request => allowsHtmlPreviewNavigation(request.url)}
    onError={fail}
    onRenderProcessGone={fail}
    onContentProcessDidTerminate={fail}
  />
}

const styles = StyleSheet.create({
  viewer: { flex: 1, backgroundColor: '#FFFFFF' },
  error: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.md, padding: spacing.md },
})
