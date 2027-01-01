import { useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Alert, DeviceEventEmitter, Modal, NativeModules, Platform, ScrollView, StyleSheet, Text, View } from 'react-native'
import WebView from 'react-native-webview'
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context'
import { ExternalLink, FileText, Info, MessageSquare, Share, UserRound } from 'lucide-react-native'
import { grindRequestSchema, MAX_SECURE_MESSAGE_BYTES } from '@ds-harness-remote/protocol'
import { grindHtml, grindInfo, grindNotices } from '../generated/grind-html'
import { getActiveLanguage, strings } from '../locales/i18n'
import { getConnectionGeneration, requireConnectionRpc, requireProxy, useAppStore } from '../state/store'
import type { RemoteSession } from '../types'
import { GroupCard, GroupRow, IconButton, TopBar } from '../ui/components'
import { browseScope } from '../services/browse-memory'
import { loadGrindPreferences, saveGrindPreferences } from '../services/storage'
import { iosSpeech, saveGrindFile, type GrindSpeech } from '../services/grind-native'
import { openSettingsUrl } from '../services/membership'
import { PluginInstallCard } from './plugin-install-card'
import { useAndroidModalBack } from '../ui/android-modal-back'
import { GrindIcon } from '../ui/grind-icon'
import { SETTINGS_DETAIL_MAX_WIDTH } from '../ui/responsive'
import { spacing, type } from '../ui/theme'
import { useTheme } from '../ui/theme-context'

const speech: GrindSpeech | null = Platform.OS === 'android' ? NativeModules.GrindSpeech : iosSpeech
const source = { html: grindHtml }

export function GrindScreen({ workspaceId, onClose, onChat }: {
  workspaceId: string
  onClose: () => void
  onChat: (session: RemoteSession) => void
}) {
  const { colors } = useTheme()
  const web = useRef<WebView>(null)
  const [page, setPage] = useState<'class' | 'about' | 'licenses'>('class')
  const [navigation, setNavigation] = useState<{ title: string; back: string; share: string; chat: string } | null>(null)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'failed'>('loading')
  const failed = phase === 'failed'
  const [attempt, setAttempt] = useState(0)
  const [rpc] = useState(() => requireConnectionRpc())
  const [generation] = useState(getConnectionGeneration)
  const [scope] = useState(() => browseScope(useAppStore.getState()))
  const [initialPrefs, setInitialPrefs] = useState<Awaited<ReturnType<typeof loadGrindPreferences>>>()
  const abort = useRef(new AbortController())
  useEffect(() => {
    if (failed) return
    const controller = new AbortController()
    abort.current = controller
    void loadGrindPreferences(scope).catch(() => null).then(value => {
      if (!controller.signal.aborted) setInitialPrefs(value)
    })
    const subscription = speech && (iosSpeech ?? DeviceEventEmitter).addListener('grindSpeech', event => {
      web.current?.injectJavaScript(`window.grindSpeechEvent?.(${JSON.stringify(event)});true;`)
    })
    return () => {
      controller.abort()
      subscription?.remove()
      speech?.close()
    }
  }, [attempt, failed, scope])
  useEffect(() => {
    if (phase !== 'loading' || page !== 'class') return
    // A stalled WebView may never send its first frame or report an error.
    const timer = setTimeout(() => setPhase('failed'), 15_000)
    return () => clearTimeout(timer)
  }, [phase, page])
  const start = useMemo(() => `window.startGrind(${JSON.stringify(workspaceId)},${JSON.stringify(getActiveLanguage())},${JSON.stringify(initialPrefs)});true;`, [workspaceId, initialPrefs])
  const last = useRef(0)
  const receive = async (data: string) => {
    const controller = abort.current
    if (data.length > MAX_SECURE_MESSAGE_BYTES || controller.signal.aborted || generation !== getConnectionGeneration()) return
    let message
    try { message = JSON.parse(data) } catch { return }
    if (message?.ready === true) {
      setPhase(current => current === 'loading' ? 'ready' : current)
      return
    }
    if (message?.openRepository === true) {
      void openSettingsUrl(grindInfo.url)
      return
    }
    if (message?.preferences !== undefined) {
      saveGrindPreferences(scope, message.preferences)
      return
    }
    if (message?.navigation === null) { setNavigation(null); return }
    const nav = message?.navigation
    if (nav && [nav.title, nav.back, nav.share, nav.chat].every(value => typeof value === 'string' && value.length <= 512)) {
      setNavigation({ title: nav.title, back: nav.back, share: nav.share, chat: nav.chat })
      return
    }
    if (typeof message?.chat === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(message.chat)) {
      const id: string = message.chat
      try {
        // Grind owns side conversations that are deliberately absent from the workspace tree.
        const result = await rpc('plugin.route.call', {
          route: 'grind', body: { method: 'GET', operation: 'study/topic', query: { sessionId: id } },
        }, controller.signal) as { status: number; json?: { topic?: { sessionId?: string; deletedAt?: string } } }
        if (controller.signal.aborted || generation !== getConnectionGeneration()) return
        const topic = result.json?.topic
        if (result.status !== 200 || !topic || topic.sessionId !== id || topic.deletedAt !== undefined) throw new Error()
        const session = (await requireProxy().sessionList()).find(item => item.sessionId === id)
        if (!session) throw new Error()
        if (!controller.signal.aborted && generation === getConnectionGeneration()) onChat(session)
      } catch {
        if (!controller.signal.aborted && generation === getConnectionGeneration()) Alert.alert(strings.errors.SESSION_NOT_FOUND)
      }
      return
    }
    if (message?.failed === true) { controller.abort(); setPhase('failed'); return }
    if (speech && message?.speech === 'stop') { speech.stop(); return }
    if (speech && message?.speech === 'prepare') {
      if (typeof message.id === 'string' && /^\d{1,10}$/.test(message.id)
        && Array.isArray(message.lines) && message.lines.length <= 2
        && message.lines.every((line: unknown) => typeof line === 'string' && line.length > 0 && line.length <= 4000)) {
        speech.prepare?.(message.id, message.lines)
      }
      return
    }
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
        if (['course/share', 'share/lesson', 'share/notes'].includes(body.operation) && status === 200 && !controller.signal.aborted && generation === getConnectionGeneration()) {
          const course = body.operation === 'course/share'
          const { file, html } = json as { file?: { topic?: unknown }; html?: unknown }
          const content = course ? JSON.stringify(file) : html
          if (typeof content !== 'string' || (course && typeof file?.topic !== 'string')) throw new Error('Invalid Grind export')
          const bytes = new TextEncoder().encode(content)
          const name = course ? String(file?.topic).slice(0, 64) + ' (DSH Grind).json' : 'DSH Grind ' + body.operation.slice(6) + '.html'
          const saved = await saveGrindFile(name, bytes, course, controller.signal)
          if (!course) json = { ok: saved }
          if (!saved) { status = 409; json = { ok: false } }
        }
      } catch {
        status = 503
      }
      if (body.operation === 'study/topics' && status !== 200 && !controller.signal.aborted) {
        controller.abort()
        setPhase('failed')
      }
    }
    if (controller.signal.aborted || generation !== getConnectionGeneration()) return
    const value = JSON.stringify([id, status, json]).replaceAll('<', '\\u003c')
    web.current?.injectJavaScript(`window.grindReply(...JSON.parse(${JSON.stringify(value)}));true;`)
  }
  const bar = page === 'class' && !failed ? navigation : null
  const navigate = (action: 'back' | 'share' | 'chat') => {
    web.current?.injectJavaScript(`window.grindNavigate?.('${action}');true;`)
  }
  const back = () => {
    if (page === 'licenses') setPage('about')
    else if (page === 'about') setPage('class')
    else if (bar && generation === getConnectionGeneration()) navigate('back')
    else onClose()
  }
  useAndroidModalBack(true, back)
  return (
    <Modal visible presentationStyle="fullScreen" onRequestClose={back}>
      <SafeAreaProvider>
        <SafeAreaView edges={['left', 'right', 'bottom']} style={{ flex: 1, backgroundColor: colors.background }}>
          <TopBar
            title={page === 'licenses' ? strings.grindLicenses : page === 'about' ? strings.settings.about : bar?.title || 'DSH Grind'}
            titleAlign={bar ? 'left' : 'center'}
            backLabel={bar?.back || undefined}
            onBack={back}
            action={page !== 'class' ? undefined : !bar ? (
              <IconButton label={`${strings.settings.about} DSH Grind`} icon={Info} onPress={() => setPage('about')} />
            ) : bar.share || bar.chat ? <>
              {bar.share ? <IconButton dense label={bar.share} icon={Share} onPress={() => navigate('share')} /> : null}
              {bar.chat ? <IconButton dense label={bar.chat} icon={MessageSquare} onPress={() => navigate('chat')} /> : null}
            </> : undefined}
          />
          {page === 'about' && (
            <ScrollView contentContainerStyle={{ padding: spacing.lg, maxWidth: SETTINGS_DETAIL_MAX_WIDTH, width: '100%', alignSelf: 'center' }}>
              <View style={{ alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.xl }}>
                <GrindIcon size={52} color={colors.primary} />
                <Text style={[type.heading, { color: colors.ink }]}>DSH Grind</Text>
                <Text style={[type.smallStrong, { color: colors.muted }]}>v{grindInfo.version}</Text>
              </View>
              <Text style={[type.body, { color: colors.ink, marginBottom: spacing.xl }]}>{strings.grindDescription}</Text>
              <GroupCard>
                <GroupRow first icon={UserRound} label={strings.settings.developer} detail={grindInfo.developer} chevron={false} />
                <GroupRow icon={ExternalLink} label="GitHub" detail={grindInfo.url} onPress={() => void openSettingsUrl(grindInfo.url)} />
                <GroupRow icon={FileText} label={strings.grindLicenses} onPress={() => setPage('licenses')} />
              </GroupCard>
            </ScrollView>
          )}
          {page === 'licenses' && <ScrollView contentContainerStyle={{ padding: spacing.lg }}><Text selectable style={{ color: colors.ink }}>{grindNotices}</Text></ScrollView>}
          {failed ? page === 'class' && (
            <ScrollView contentContainerStyle={{ padding: spacing.sm, maxWidth: SETTINGS_DETAIL_MAX_WIDTH, width: '100%', alignSelf: 'center' }}>
              <PluginInstallCard
                packageName="dsh-grind"
                github={grindInfo.url}
                status={strings.grindUnavailable}
                onRetry={() => {
                  setInitialPrefs(undefined)
                  setNavigation(null)
                  last.current = 0
                  setAttempt(n => n + 1)
                  setPhase('loading')
                }}
              />
              <Text accessibilityRole="link" onPress={() => void openSettingsUrl(grindInfo.url)}
                style={[type.caption, { color: colors.primary, textAlign: 'center', padding: spacing.md }]}>
                {grindInfo.credit}
              </Text>
            </ScrollView>
          ) : <View style={{ flex: 1, display: page === 'class' ? 'flex' : 'none' }}>
            {initialPrefs !== undefined && <WebView key={attempt} ref={web} source={source}
              automaticallyAdjustContentInsets={false} contentInsetAdjustmentBehavior="never" bounces={false}
              {...(Platform.OS === 'ios' ? { dataDetectorTypes: 'none' as const, allowsLinkPreview: false } : {})}
              allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
              originWhitelist={['*']} onShouldStartLoadWithRequest={request => request.url === 'about:blank'}
              onOpenWindow={() => {}} incognito domStorageEnabled={false} mixedContentMode="never"
              onLoad={() => {
                const controller = abort.current
                web.current?.injectJavaScript(start)
                void speech?.open().then(voices => {
                  if (!controller.signal.aborted && generation === getConnectionGeneration()) {
                    web.current?.injectJavaScript(`window.grindVoices(${JSON.stringify(voices)});true;`)
                  }
                }).catch(() => {})
              }}
              onMessage={event => void receive(event.nativeEvent.data)} onError={() => setPhase('failed')}
              onRenderProcessGone={() => setPhase('failed')} onContentProcessDidTerminate={() => setPhase('failed')} />}
            {phase === 'loading' && (
              <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background, alignItems: 'center', justifyContent: 'center', gap: spacing.sm }]}>
                <ActivityIndicator color={colors.muted} />
                <Text accessibilityLiveRegion="polite" style={[type.body, { color: colors.muted }]}>{strings.plugins.loading}</Text>
                <Text style={[type.caption, { color: colors.muted, textAlign: 'center' }]}>{grindInfo.credit}</Text>
              </View>
            )}
          </View>}
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  )
}
