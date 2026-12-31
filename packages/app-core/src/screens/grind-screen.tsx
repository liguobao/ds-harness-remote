import { useEffect, useMemo, useRef, useState } from 'react'
import { DeviceEventEmitter, Modal, NativeModules, Platform, ScrollView, Text } from 'react-native'
import WebView from 'react-native-webview'
import { SafeAreaView } from 'react-native-safe-area-context'
import { Info } from 'lucide-react-native'
import { grindRequestSchema, MAX_SECURE_MESSAGE_BYTES } from '@ds-harness-remote/protocol'
import { grindHtml, grindNotices } from '../generated/grind-html'
import { getActiveLanguage, strings } from '../locales/i18n'
import { getConnectionGeneration, requireConnectionRpc } from '../state/store'
import { ErrorBanner, IconButton, TopBar } from '../ui/components'
import { useTheme } from '../ui/theme-context'

const speech = Platform.OS === 'android' ? NativeModules.GrindSpeech : undefined
const source = { html: grindHtml }

export function GrindScreen({ workspaceId, onClose }: { workspaceId: string; onClose: () => void }) {
  const { colors } = useTheme()
  const web = useRef<WebView>(null)
  const [notices, setNotices] = useState(false)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [rpc] = useState(() => requireConnectionRpc())
  const [generation] = useState(getConnectionGeneration)
  const abort = useRef(new AbortController())
  useEffect(() => {
    const controller = new AbortController()
    abort.current = controller
    const subscription = speech && DeviceEventEmitter.addListener('grindSpeech', event => {
      web.current?.injectJavaScript(`window.grindSpeechEvent?.(${JSON.stringify(event)});true;`)
    })
    return () => {
      controller.abort()
      subscription?.remove()
      speech?.close()
    }
  }, [attempt])
  const start = useMemo(() => `window.startGrind(${JSON.stringify(workspaceId)},${JSON.stringify(getActiveLanguage())});true;`, [workspaceId])
  const last = useRef(0)
  const receive = async (data: string) => {
    const controller = abort.current
    if (data.length > MAX_SECURE_MESSAGE_BYTES || controller.signal.aborted || generation !== getConnectionGeneration()) return
    let message
    try { message = JSON.parse(data) } catch { return }
    if (message?.failed === true) { controller.abort(); setFailed(true); return }
    if (speech && message?.speech === 'stop') { speech.stop(); return }
    if (speech && message?.speech === 'speak') {
      if (typeof message.id === 'string' && /^\d{1,10}$/.test(message.id) && typeof message.text === 'string'
        && message.text.length <= 4000 && typeof message.name === 'string' && message.name.length <= 256
        && Number.isFinite(message.rate)) speech.speak(message.id, message.text, message.name, message.rate)
      return
    }
    const id = message?.id
    if (!Number.isSafeInteger(id) || id <= last.current) return
    last.current = id
    const parsed = grindRequestSchema.safeParse(message.body)
    let status = 403
    let json: unknown = { ok: false }
    if (parsed.success) {
      const body = parsed.data
      if (body.method === 'POST' && body.operation === 'study/room') body.payload = { workspaceId }
      try {
        const reply = await rpc('plugin.route.call', { route: 'grind', body }, controller.signal) as { status: number; json: unknown }
        status = reply.status
        json = reply.json
      } catch {
        status = 503
      }
      if (body.operation === 'study/topics' && status !== 200 && !controller.signal.aborted) {
        controller.abort()
        setFailed(true)
      }
    }
    if (controller.signal.aborted || generation !== getConnectionGeneration()) return
    const value = JSON.stringify([id, status, json]).replaceAll('<', '\\u003c')
    web.current?.injectJavaScript(`window.grindReply(...JSON.parse(${JSON.stringify(value)}));true;`)
  }
  const back = () => notices ? setNotices(false) : onClose()
  return (
    <Modal visible onRequestClose={back}>
      <SafeAreaView edges={['left', 'right', 'bottom']} style={{ flex: 1, backgroundColor: colors.background }}>
        <TopBar title="Grind" onBack={back} action={<IconButton label="Grind · LICENSE" icon={Info} onPress={() => setNotices(true)} />} />
        {notices && <ScrollView contentContainerStyle={{ padding: 16 }}><Text selectable style={{ color: colors.ink }}>{grindNotices}</Text></ScrollView>}
        {failed ? <ErrorBanner message={strings.grindUnavailable} onRetry={() => {
          last.current = 0
          setAttempt(n => n + 1)
          setFailed(false)
        }} /> : <WebView key={attempt} ref={web} source={source} injectedJavaScript={start}
          containerStyle={notices ? { display: 'none' } : undefined}
          allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
          originWhitelist={['*']} onShouldStartLoadWithRequest={request => request.url === 'about:blank'}
          onOpenWindow={() => {}} incognito domStorageEnabled={false} mixedContentMode="never"
          onLoad={() => {
            const controller = abort.current
            void speech?.open().then((voices: unknown) => {
              if (!controller.signal.aborted) web.current?.injectJavaScript(`window.grindVoices(${JSON.stringify(voices)});true;`)
            }).catch(() => {})
          }}
          onMessage={event => void receive(event.nativeEvent.data)} onError={() => setFailed(true)}
          onRenderProcessGone={() => setFailed(true)} onContentProcessDidTerminate={() => setFailed(true)} />}
      </SafeAreaView>
    </Modal>
  )
}
