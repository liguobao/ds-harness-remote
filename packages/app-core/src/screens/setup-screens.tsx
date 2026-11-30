import { useEffect, useRef, useState } from 'react'
import { connectionLogEntries, connectionLogText, subscribeConnectionLog } from '../services/connection-log'
import { exportConnectionLog } from '../services/export-connection-log'
import { useBrowseMemory, browsePreference } from '../services/browse-memory'
import * as Application from 'expo-application'
import * as Clipboard from 'expo-clipboard'
import { File, Paths } from 'expo-file-system'
import { getContentUriAsync } from 'expo-file-system/legacy'
import * as IntentLauncher from 'expo-intent-launcher'
import { ActivityIndicator, Animated, AppState, Easing, Image, KeyboardAvoidingView, Linking, Modal, PixelRatio, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { Alert } from '../ui/alert'
import { Toggle } from '../ui/toggle'
import { AlertTriangle, ArrowUp, BatteryCharging, Bell, BellRing, Bot, Cable, Check, ChevronDown, ChevronUp, Clock, Copy, Download, ExternalLink, Fingerprint, FolderPen, Globe, Hash, History, Info, KeyRound, Languages, Laptop, Layers, ListCollapse, LogOut, Mail, MoreVertical, Network, Palette, PanelTop, Puzzle, QrCode as QrCodeIcon, RotateCcw, Route, Server, Settings, ShieldAlert, ShieldCheck, SlidersHorizontal, Smartphone, Terminal, UserRound, X, Zap, type LucideIcon } from 'lucide-react-native'
import appPackage from '../../package.json'
import { ChatAppearanceScreen } from './chat-appearance-screen'
import { useAppStore } from '../state/store'
import { useBotTeamStore } from '../state/bot-store'
import { DsBotSettingsModal } from './bot/ds-bot-settings-screen'
import type { QrLoginStart } from '../state/store-state'
import { SOURCE_CODE_URL } from '../lib/links'
import { foregroundService } from '../services/foreground-service'
import { serverSession } from '../services/server-session'
import type { AccountMembership, OAuthProviderInfo } from '../services/api'
import { BlurHeaderFrame, Button, Field, GroupCard, GroupRow, IconButton, Screen, SectionTitle, TopBar } from '../ui/components'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { transportPreferenceOptions } from '../types'
import type { DefaultPermissionPreset, DeviceIdentity, LoginMethod } from '../types'
import { QrCode } from '../ui/qr-code'
import Svg, { Path, Polygon } from 'react-native-svg'
import { FISH_LOGO_PATH, FISH_LOGO_VIEWBOX } from '../ui/fish-logo'
import { GithubIcon, GoogleIcon, ZhihuIcon } from '../ui/brand-icons'
import {
  COLOR_PALETTES,
  PALETTE_STOPS,
  THEME_PALETTE_IDS,
  buildThemeFromPalette,
  floatingShadow,
  radius,
  resolveThemeColors,
  spacing,
  type,
  type ActivityDockMode,
  type ThemePaletteId,
  type ThemePreference,
} from '../ui/theme'
import { monoFontFamily, tabularNumsStyle } from '../ui/platform-style'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { useResponsiveLayout } from '../ui/responsive'
import { useThemedStyles } from '../ui/use-themed-styles'
import { easingCurve, resolveMotion } from '../ui/motion'
import { useReduceMotion } from '../ui/use-reduce-motion'
import { SheetModal } from '../ui/sheet'
import { strings as zhCN, type LanguagePreference } from '../locales/i18n'
import type { BusySendMode, QuickPromptActionMode } from '../services/storage'

/** Default DSH Remote Server; a build can override it via EXPO_PUBLIC_DSH_REMOTE_SERVER. */
const defaultServerUrl = 'https://dsh.r2049.cn'
const updateUrl = 'https://github.com/liguobao/ds-harness-remote/releases/latest'
const testFlightUrl = 'https://testflight.apple.com/join/aSkJfmUJ'
const releaseApiUrl = 'https://api.github.com/repos/liguobao/ds-harness-remote/releases/latest'
const developerUrl = 'https://www.zhihu.com/people/codelover'
const twitterUrl = 'https://x.com/liguobao2077'

type SetupLoginMethod = LoginMethod

function qrProviderFor(method: SetupLoginMethod): string | undefined {
  if (method === 'oauth') return 'zhihu'
  if (method === 'github-oauth') return 'github'
  if (method === 'google-oauth') return 'google'
  if (method === 'qq-oauth') return 'qq'
  return undefined
}

function loginMethodLabel(method?: LoginMethod): string {
  if (method === 'oauth') return zhCN.setup.oauth
  if (method === 'github-oauth') return zhCN.setup.githubOAuth
  if (method === 'google-oauth') return 'Google'
  if (method === 'qq-oauth') return 'QQ'
  if (method === 'password') return zhCN.setup.passwordMethod
  return zhCN.common.unknown
}

export function ServerSetupScreen({ onComplete, onBack, onMore, serverExpanded, setServerExpanded }: { onComplete: () => void; onBack?: () => void; onMore: () => void; serverExpanded: boolean; setServerExpanded: (expanded: boolean) => void }) {
  const config = useAppStore(state => state.config)
  const busy = useAppStore(state => state.busyAction === 'server')
  const language = useAppStore(state => state.language)
  const oauthBusy = useAppStore(state => state.busyAction === 'oauth')
  const pendingOAuthLoginMethod = useAppStore(state => state.pendingOAuthLoginMethod)
  const oauthFlowBusy = oauthBusy || pendingOAuthLoginMethod !== undefined
  const selectServer = useAppStore(state => state.selectServer)
  const configure = useAppStore(state => state.configureServer)
  const startOAuth = useAppStore(state => state.startOAuth)
  const startGithubOAuth = useAppStore(state => state.startGithubOAuth)
  const startGoogleOAuth = useAppStore(state => state.startGoogleOAuth)
  const startQQOAuth = useAppStore(state => state.startQQOAuth)
  const listLoginProviders = useAppStore(state => state.listLoginProviders)
  const listQrProviders = useAppStore(state => state.listQrProviders)
  const startQrLogin = useAppStore(state => state.startQrLogin)
  const pollQrLogin = useAppStore(state => state.pollQrLogin)
  const completeQrLogin = useAppStore(state => state.completeQrLogin)
  const [serverUrl, setServerUrl] = useState(config?.baseUrl ?? process.env.EXPO_PUBLIC_DSH_REMOTE_SERVER ?? defaultServerUrl)
  const [serverDraft, setServerDraft] = useState(serverUrl)
  const [serverError, setServerError] = useState<string>()
  const serverDirty = serverDraft.trim() !== serverUrl
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [challenge, setChallenge] = useState<string>()
  const [code, setCode] = useState('')
  const clearVerification = () => {
    setChallenge(undefined)
    setCode('')
  }
  const [showPassword, setShowPassword] = useState(false)
  const preferredLoginMethod: SetupLoginMethod = language.startsWith('zh-') ? 'oauth' : 'google-oauth'
  const [loginMethod, setLoginMethod] = useState<SetupLoginMethod>(preferredLoginMethod)
  const [showQr, setShowQr] = useState(false)
  const [loginProviders, setLoginProviders] = useState<OAuthProviderInfo[]>([])
  const [providersPhase, setProvidersPhase] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [providerReload, setProviderReload] = useState(0)
  const availableMethods: SetupLoginMethod[] = ([preferredLoginMethod, 'oauth', 'github-oauth', 'google-oauth', 'qq-oauth'] as const)
    .filter((method, index, methods) => methods.indexOf(method) === index)
    .filter(method => loginProviders.some(provider => provider.id === qrProviderFor(method)))
  availableMethods.push('password')
  const supportsQrAny = loginProviders.some(provider => provider.qrStartUrl !== undefined && availableMethods.some(method => qrProviderFor(method) === provider.id))

  const [qrLogin, setQrLogin] = useState<QrLoginStart>()
  const [qrPhase, setQrPhase] = useState<'idle' | 'loading' | 'waiting' | 'expired' | 'unsupported' | 'failed'>('idle')
  const qrRun = useRef(0)
  const lastServerUrl = useRef(serverUrl)
  // Keep navigation out of the polling effect dependencies: completing QR
  // sign-in updates the store (and re-renders the app), which must not cancel
  // the in-flight registration and re-poll an already-consumed one-time token.
  const onCompleteRef = useRef(onComplete)
  onCompleteRef.current = onComplete
  const qrCompleted = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const { width, height, sheetMaxHeight } = useResponsiveLayout()
  // Give tablets a larger code while keeping the same login tabs on all screens.
  const largeScreen = Math.min(width, height) >= 600
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)

  useEffect(() => {
    let cancelled = false
    qrRun.current += 1
    setQrLogin(undefined)
    setShowQr(false)
    setLoginProviders([])
    setProvidersPhase('loading')
    void listLoginProviders(serverUrl).then(result => {
      if (cancelled) return
      if (result === undefined) {
        qrRun.current += 1
        setProvidersPhase('failed')
        setLoginMethod('password')
        setShowPassword(false)
        setShowQr(false)
        setQrLogin(undefined)
        setQrPhase('idle')
        return
      }
      setLoginProviders(result.providers)
      setProvidersPhase('ready')
      const nextMethod = ([preferredLoginMethod, 'oauth', 'github-oauth', 'google-oauth', 'qq-oauth'] as const)
        .find(method => result.providers.some(provider => provider.id === qrProviderFor(method))) ?? 'password'
      setLoginMethod(nextMethod)
      setShowPassword(nextMethod === 'password')
      setShowQr(false)
    }).catch(() => {
      if (cancelled) return
      qrRun.current += 1
      setProvidersPhase('failed')
      setLoginMethod('password')
      setShowPassword(false)
      setShowQr(false)
      setQrLogin(undefined)
      setQrPhase('idle')
    })
    return () => { cancelled = true }
  }, [serverUrl, providerReload, listLoginProviders, preferredLoginMethod, largeScreen])

  const closeServerEditor = () => {
    if (busy) return
    setServerDraft(serverUrl)
    setServerError(undefined)
    setServerExpanded(false)
  }

  const saveServer = async () => {
    setServerError(undefined)
    const saved = await selectServer(serverDraft)
    if (saved === undefined) {
      setServerError(useAppStore.getState().error ?? zhCN.tools.failed)
      return
    }
    setServerUrl(saved)
    setServerDraft(saved)
    setProviderReload(value => value + 1)
    setPassword('')
    clearVerification()
    setServerExpanded(false)
  }

  const submit = async () => {
    if (serverDirty || busy || oauthFlowBusy) return
    const result = await configure(serverUrl, email, password, challenge === undefined ? undefined : { challenge, code })
    if (!mounted.current) return
    if (typeof result === 'object' && 'challenge' in result) {
      setChallenge(result.challenge)
      setPassword('')
    } else if (result === true) {
      clearVerification()
      onComplete()
    } else if (result !== false) {
      clearVerification()
    }
  }

  const signInWithZhihu = async () => {
    if (serverDirty) return
    const url = await startOAuth(serverUrl)
    if (url === undefined) return
    if (Platform.OS === 'android') {
      try {
        // Zhihu's hybrid route takes zh_url; an unknown route only opens its home screen.
        // Keep the server OAuth entry and nested return_to intact.
        await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
          data: `zhihu://hybrid?zh_url=${encodeURIComponent(url)}`,
          packageName: 'com.zhihu.android',
        })
        return
      } catch {
        // Zhihu may be missing or unable to handle this link; use the browser.
      }
    }
    await Linking.openURL(url)
  }

  const signInWithGithub = async () => {
    if (serverDirty) return
    const url = await startGithubOAuth(serverUrl)
    if (url !== undefined) await Linking.openURL(url)
  }

  const signInWithGoogle = async () => {
    if (serverDirty) return
    const url = await startGoogleOAuth(serverUrl)
    if (url !== undefined) await Linking.openURL(url)
  }
  const signInWithQQ = async () => {
    if (serverDirty) return
    if (!loginProviders.some(provider => provider.id === 'qq' && provider.qrStartUrl)) {
      const url = await startQQOAuth(serverUrl)
      if (url !== undefined) await Linking.openURL(url)
      return
    }
    const run = ++qrRun.current
    qrCompleted.current = false
    setQrLogin(undefined)
    setQrPhase('loading')
    const started = await startQrLogin(serverUrl, 'qq')
    if (!mounted.current || qrRun.current !== run) return
    if (!started) {
      setQrPhase('failed')
      return
    }
    setQrLogin(started)
    setQrPhase('waiting')
    try {
      await Linking.openURL(started.session.scanUrl)
    } catch {
      if (mounted.current && qrRun.current === run) {
        setQrLogin(undefined)
        setQrPhase('failed')
      }
    }
  }

  const canSubmit = challenge === undefined
    ? email.trim().length > 0 && password.length > 0
    : code.trim().length > 0

  const startQrFor = async (provider: OAuthProviderInfo, run: number) => {
    qrCompleted.current = false
    setQrPhase('loading')
    setQrLogin(undefined)
    const started = await startQrLogin(serverUrl, provider.id)
    if (run !== qrRun.current) return
    if (started === undefined) {
      setQrPhase('failed')
      return
    }
    setQrLogin(started)
    setQrPhase('waiting')
  }

  const refreshQr = async (method = loginMethod) => {
    if (serverDirty) return
    const run = ++qrRun.current
    qrCompleted.current = false
    setQrPhase('loading')
    setQrLogin(undefined)
    const result = await listQrProviders(serverUrl)
    if (run !== qrRun.current) return
    if (result === undefined) {
      setQrPhase('failed')
      return
    }
    const preferred = result.providers.find(provider => provider.id === qrProviderFor(method))
    if (preferred === undefined) {
      setQrPhase('unsupported')
      return
    }
    await startQrFor(preferred, run)
  }

  // Changing the Server invalidates every provider and QR session on screen.
  useEffect(() => {
    if (lastServerUrl.current === serverUrl) return
    lastServerUrl.current = serverUrl
    qrRun.current += 1
    qrCompleted.current = false
    setShowQr(false)
    setQrLogin(undefined)
    setQrPhase('idle')
  }, [serverUrl])

  // The QQ button opens the scan URL on this phone and claims the result on return.
  useEffect(() => {
    if (serverDirty || (!showQr && loginMethod !== 'qq-oauth') || qrLogin === undefined || qrLogin.provider.id !== qrProviderFor(loginMethod) || qrCompleted.current) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let failures = 0
    let waitingForForeground = false
    const poll = async () => {
      if (cancelled || qrCompleted.current) return
      if (!showQr && AppState.currentState !== 'active') {
        waitingForForeground = true
        return
      }
      const result = await pollQrLogin(qrLogin.baseUrl, qrLogin.session.qrId)
      if (cancelled || qrCompleted.current) return
      if (result === undefined) {
        failures += 1
        if (failures >= 5) {
          setQrPhase('failed')
          return
        }
        timer = setTimeout(() => void poll(), 3000)
        return
      }
      failures = 0
      if (result.status === 'expired') {
        setQrPhase('expired')
        return
      }
      if (result.status === 'complete') {
        // The one-time token can only be claimed once. From here on the app
        // must not poll again while device registration is in flight; the
        // registration also re-renders the app, so navigation is read from a
        // ref instead of being an effect dependency.
        qrCompleted.current = true
        const method = loginMethod
        if (method === 'password') return
        const ok = await completeQrLogin(qrLogin.baseUrl, result.token, method)
        if (ok) {
          // Finish navigation even if this render's tab was switched while the
          // registration was in flight; the account is already signed in.
          if (mounted.current) onCompleteRef.current()
        } else {
          qrCompleted.current = false
          if (mounted.current && !cancelled) setQrPhase('failed')
        }
        return
      }
      timer = setTimeout(() => void poll(), 2000)
    }
    const subscription = showQr ? undefined : AppState.addEventListener('change', state => {
      if (state === 'active' && waitingForForeground) {
        waitingForForeground = false
        void poll()
      }
    })
    timer = setTimeout(() => void poll(), 1200)
    return () => {
      subscription?.remove()
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [completeQrLogin, loginMethod, pollQrLogin, qrLogin, showQr, serverDirty])

  const chooseLoginMethod = (method: SetupLoginMethod) => {
    if (method === loginMethod) return
    qrRun.current += 1
    setLoginMethod(method)
    setQrLogin(undefined)
    setQrPhase('idle')
    if (method === 'password') {
      setShowQr(false)
      setShowPassword(true)
    }
    else if (showQr) void refreshQr(method)
  }

  const qrMethods = availableMethods.filter(method => loginProviders.some(provider => provider.id === qrProviderFor(method) && provider.qrStartUrl !== undefined))
  const oauthMethods = availableMethods.filter(method => method !== 'password')

  const signInWithProvider = (method: SetupLoginMethod) => {
    qrRun.current += 1
    setShowQr(false)
    setQrLogin(undefined)
    setQrPhase('idle')
    setLoginMethod(method)
    setShowPassword(false)
    clearVerification()
    if (method === 'oauth') void signInWithZhihu()
    else if (method === 'github-oauth') void signInWithGithub()
    else if (method === 'google-oauth') void signInWithGoogle()
    else if (method === 'qq-oauth') void signInWithQQ()
  }

  const closeQr = () => {
    qrRun.current += 1
    setShowQr(false)
    setQrLogin(undefined)
    setQrPhase('idle')
  }

  const openQr = () => {
    const method = qrMethods.includes(loginMethod) ? loginMethod : qrMethods[0]
    if (method === undefined) return
    setLoginMethod(method)
    setShowPassword(false)
    setShowQr(true)
    clearVerification()
    void refreshQr(method)
  }

  // Third-party sign-in is the primary path; email is a collapsed fallback
  // (the Server has no email sign-up). QR is offered on large screens only.
  const qrVisible = largeScreen && showQr
  const emailVisible = challenge !== undefined || showPassword || (providersPhase === 'ready' && oauthMethods.length === 0)
  const controlsDisabled = busy || oauthBusy || serverDirty

  const providerIcon = (method: SetupLoginMethod, size = 22) => method === 'oauth'
    ? <ZhihuIcon size={size} color="#1772F6" />
    : method === 'github-oauth'
      ? <GithubIcon size={size} color={colors.ink} />
      : method === 'qq-oauth' ? <Text style={{ color: colors.ink }}>QQ</Text> : <GoogleIcon size={size} />

  const providerLabel = (method: SetupLoginMethod) => method === 'oauth'
    ? zhCN.setup.zhihu
    : method === 'github-oauth' ? zhCN.setup.github : method === 'qq-oauth' ? zhCN.setup.qq : zhCN.setup.google

  const providerShortName = (method: SetupLoginMethod) => method === 'oauth'
    ? zhCN.setup.oauth
    : method === 'github-oauth' ? zhCN.setup.githubOAuth : method === 'qq-oauth' ? 'QQ' : 'Google'

  const qrContent = !qrVisible ? null : (
    <View style={styles.qrPanel}>
      <Text style={styles.qrTitle} accessibilityRole="header">{zhCN.setup.qrScanTitle}</Text>
      {qrMethods.length > 1 && (
        <View style={styles.segmentRow} accessibilityRole="tablist">
          {qrMethods.map(method => (
            <Pressable
              key={method}
              accessibilityRole="tab"
              accessibilityState={{ selected: loginMethod === method }}
              onPress={() => chooseLoginMethod(method)}
              style={[styles.qrSegment, loginMethod === method && styles.segmentButtonActive]}
            >
              {providerIcon(method, 16)}
              <Text style={[styles.segmentButtonText, loginMethod === method && styles.segmentButtonTextActive]}>{providerShortName(method)}</Text>
            </Pressable>
          ))}
        </View>
      )}
      <View style={styles.qrFrame}>
        {qrPhase === 'waiting' && qrLogin !== undefined
          ? <QrCode value={qrLogin.session.scanUrl} size={232} label={`${zhCN.setup.qrScanTitle}. ${zhCN.setup.qrScanHint}`} />
          : qrPhase === 'loading' || qrPhase === 'idle'
            ? <ActivityIndicator color={colors.primary} accessibilityLabel={zhCN.setup.qrWaiting} />
            : <Text style={styles.qrMessage}>{qrPhase === 'unsupported' ? zhCN.setup.qrUnsupported : qrPhase === 'expired' ? zhCN.setup.qrExpired : zhCN.setup.qrFailed}</Text>}
      </View>
      <Text style={styles.qrHint}>{zhCN.setup.qrScanHint}</Text>
      <View style={styles.qrActions}>
        <Pressable accessibilityRole="button" onPress={closeQr} style={styles.textLink}>
          <Text style={styles.textLinkLabel}>{zhCN.common.back}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={busy || serverDirty || qrPhase === 'loading'}
          onPress={() => void refreshQr()}
          style={styles.textLink}
        >
          <Text style={[styles.textLinkLabel, qrPhase === 'loading' && styles.textLinkDisabled]}>{zhCN.setup.qrRefresh}</Text>
        </Pressable>
      </View>
    </View>
  )

  const emailContent = (
    <View style={styles.emailForm}>
      {challenge === undefined ? <>
        <TextInput
          style={styles.loginInput}
          value={email}
          onChangeText={setEmail}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
          textContentType="username"
          placeholder={zhCN.setup.emailPlaceholder}
          placeholderTextColor={colors.muted}
          accessibilityLabel={zhCN.setup.email}
        />
        <TextInput
          style={styles.loginInput}
          value={password}
          onChangeText={setPassword}
          secureTextEntry
          textContentType="password"
          returnKeyType="go"
          onSubmitEditing={() => { if (canSubmit) void submit() }}
          placeholder={zhCN.setup.passwordPlaceholder}
          placeholderTextColor={colors.muted}
          accessibilityLabel={zhCN.setup.password}
        />
      </> : <TextInput
        style={styles.loginInput}
        value={code}
        onChangeText={setCode}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="one-time-code"
        maxLength={64}
        editable={!busy}
        returnKeyType="go"
        onSubmitEditing={() => { if (canSubmit && !busy) void submit() }}
        placeholder={zhCN.setup.twoFactorCode}
        placeholderTextColor={colors.muted}
        accessibilityLabel={zhCN.setup.twoFactorCode}
      />}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={zhCN.setup.title}
        accessibilityState={{ disabled: !canSubmit || serverDirty || busy, busy }}
        disabled={!canSubmit || serverDirty || busy}
        onPress={() => void submit()}
        style={({ pressed }) => [styles.emailSubmit, canSubmit && styles.emailSubmitReady, pressed && styles.providerButtonPressed]}
      >
        {busy
          ? <ActivityIndicator color={colors.onPrimary ?? colors.white} />
          : <Text style={[styles.emailSubmitText, canSubmit && styles.emailSubmitTextReady]}>{zhCN.setup.title}</Text>}
      </Pressable>
      {challenge === undefined ? <Text style={styles.passwordHint}>{zhCN.setup.passwordHint}</Text> :
        <Pressable accessibilityRole="button" disabled={busy} onPress={clearVerification} style={styles.textLink}>
          <Text style={styles.textLinkLabel}>{zhCN.setup.twoFactorRestart}</Text>
        </Pressable>}
    </View>
  )

  const whaleWidth = largeScreen ? 168 : 128

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame header={<TopBar title="" onBack={onBack} action={<IconButton label={zhCN.settings.more} icon={MoreVertical} onPress={onMore} />} />}>
        <Screen fill refreshing={providersPhase === 'loading'} onRefresh={() => setProviderReload(value => value + 1)}>
          <View style={styles.hero}>
            <Svg
              width={whaleWidth}
              height={(whaleWidth * FISH_LOGO_VIEWBOX.height) / FISH_LOGO_VIEWBOX.width}
              viewBox={`0 0 ${FISH_LOGO_VIEWBOX.width} ${FISH_LOGO_VIEWBOX.height}`}
              accessible={false}
            >
              <Path d={FISH_LOGO_PATH} fill={colors.ink} />
            </Svg>
            <View style={styles.wordmarkRow} accessible accessibilityRole="header" accessibilityLabel="DS Harness Remote">
              <Text style={styles.wordmark}>DSH REMOTE</Text>
            </View>
            <Text style={styles.heroLead}>{zhCN.setup.lead}</Text>
          </View>

          <View style={styles.loginCard}>
            {providersPhase === 'loading'
              ? <View style={styles.loginLoading}><ActivityIndicator color={colors.primary} /></View>
              : qrVisible
                ? qrContent
                : <>
                    {providersPhase === 'ready' && oauthMethods.map(method => {
                      const preparing = oauthBusy && loginMethod === method
                      return (
                        <Pressable
                          key={method}
                          accessibilityRole="button"
                          accessibilityLabel={providerLabel(method)}
                          accessibilityState={{ disabled: controlsDisabled, busy: preparing }}
                          disabled={controlsDisabled}
                          onPress={() => signInWithProvider(method)}
                          style={({ pressed }) => [styles.providerButton, pressed && styles.providerButtonPressed, controlsDisabled && !preparing && styles.providerButtonDisabled]}
                        >
                          <View style={styles.providerIcon}>
                            {preparing ? <ActivityIndicator size="small" color={colors.muted} /> : providerIcon(method)}
                          </View>
                          <Text style={styles.providerButtonText} numberOfLines={1}>{providerLabel(method)}</Text>
                        </Pressable>
                      )
                    })}
                    {providersPhase === 'ready' && oauthMethods.length > 0 && (
                      <Text style={styles.oauthHint}>{loginMethod === 'qq-oauth' && qrPhase !== 'idle' ? (qrPhase === 'failed' ? zhCN.setup.qrFailed : qrPhase === 'expired' ? zhCN.setup.qrExpired : zhCN.setup.qqReturnHint) : zhCN.setup.oauthHint}</Text>
                    )}
                    {providersPhase === 'failed' && (
                      <View style={styles.retryRow}><Button label={zhCN.common.retry} variant="secondary" onPress={() => setProviderReload(value => value + 1)} /></View>
                    )}
                    {(providersPhase === 'failed' || oauthMethods.length > 0) && (
                      <View style={styles.orDivider}>
                        <View style={styles.orLine} />
                        <Text style={styles.orText}>{zhCN.setup.or}</Text>
                        <View style={styles.orLine} />
                      </View>
                    )}
                    {emailVisible && emailContent}
                    {((largeScreen && qrMethods.length > 0) || providersPhase === 'failed' || oauthMethods.length > 0) && (
                      <View style={styles.altRow}>
                        {largeScreen && qrMethods.length > 0 && (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={zhCN.setup.qr}
                            accessibilityHint={zhCN.setup.qrEntryHint}
                            disabled={controlsDisabled}
                            onPress={openQr}
                            style={({ pressed }) => [styles.altButton, pressed && styles.providerButtonPressed]}
                          >
                            <QrCodeIcon size={18} color={colors.ink} />
                            <Text style={styles.altButtonText}>{zhCN.setup.qr}</Text>
                          </Pressable>
                        )}
                        {(providersPhase === 'failed' || oauthMethods.length > 0) && (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={emailVisible ? zhCN.setup.emailSignInCollapse : zhCN.setup.emailSignIn}
                            disabled={busy}
                            onPress={() => {
                              if (emailVisible) {
                                clearVerification()
                                setShowPassword(false)
                              } else {
                                setShowPassword(true)
                                setLoginMethod('password')
                              }
                            }}
                            style={({ pressed }) => [styles.altButton, pressed && styles.providerButtonPressed]}
                          >
                            <Mail size={18} color={colors.ink} />
                            <Text style={styles.altButtonText}>
                              {emailVisible ? zhCN.setup.emailSignInCollapse : zhCN.setup.emailSignIn}
                            </Text>
                          </Pressable>
                        )}
                      </View>
                    )}
                  </>}
          </View>


          <View style={styles.loginFooter}>
            <Pressable accessibilityRole="link" accessibilityLabel={zhCN.app.credit}
              onPress={() => void Linking.openURL('https://github.com/liguobao').catch(() => {
                Alert.alert(zhCN.settings.linkFailedTitle, zhCN.settings.linkFailedBody)
              })} style={styles.loginCreditLink}>
              <Text style={styles.loginCreditName}>{zhCN.app.credit}</Text>
            </Pressable>
          </View>
        </Screen>
      </BlurHeaderFrame>
      <Modal visible={serverExpanded} transparent animationType="fade" onRequestClose={closeServerEditor} statusBarTranslucent>
        <KeyboardAvoidingView behavior="padding" style={styles.serverBackdrop}>
          <Pressable style={StyleSheet.absoluteFill} accessibilityRole="button" accessibilityLabel={zhCN.common.close} onPress={closeServerEditor} />
          <View style={[styles.serverDialog, { maxHeight: sheetMaxHeight }]} accessibilityViewIsModal>
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.serverDialogContent}>
              <Text style={styles.serverDialogTitle} accessibilityRole="header">{zhCN.setup.switchServer}</Text>
                <Field label={zhCN.setup.server} value={serverDraft} onChangeText={value => {
                  qrRun.current += 1
                  setQrLogin(undefined)
                  setQrPhase('idle')
                  setShowQr(false)
                  setServerDraft(value)
                  setServerError(undefined)
                }} editable={!busy && !oauthFlowBusy} autoCapitalize="none" autoCorrect={false} keyboardType="url" hint={zhCN.setup.switchServerHint} placeholder="https://remote.example.com" />
                {serverError !== undefined && <Text accessibilityRole="alert" style={styles.preferenceError}>{serverError}</Text>}
                <View style={styles.serverActions}>
                  <View style={styles.flex}>
                    <Button label={zhCN.setup.saveServer} onPress={() => void saveServer()} loading={busy} disabled={oauthFlowBusy || !serverDirty || serverDraft.trim() === ''} />
                  </View>
                  <View style={styles.flex}>
                    <Button label={zhCN.common.cancel} variant="secondary" disabled={busy} onPress={closeServerEditor} />
                  </View>
                </View>
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  )
}

async function openSettingsUrl(url: string) {
  try {
    await Linking.openURL(url)
  } catch {
    Alert.alert(zhCN.settings.linkFailedTitle, zhCN.settings.linkFailedBody)
  }
}

let membershipPageOpening = false

export async function openMembershipPlan() {
  if (membershipPageOpening) return
  const { config, identity, account } = useAppStore.getState()
  if (!config || !identity || !account) {
    await openSettingsUrl(`${config?.baseUrl ?? defaultServerUrl}/pricing`)
    return
  }
  membershipPageOpening = true
  try {
    const { api } = await serverSession.authenticate(config.baseUrl, identity)
    const url = await api.membershipPageUrl()
    const current = useAppStore.getState()
    if (current.config?.baseUrl === config.baseUrl && current.identity?.deviceId === identity.deviceId && current.account === account) {
      await Linking.openURL(url)
    }
  } catch {
    Alert.alert(zhCN.settings.linkFailedTitle, zhCN.settings.linkFailedBody)
  } finally {
    membershipPageOpening = false
  }
}

function copySettingsValue(value: string, onCopied?: () => void) {
  void Clipboard.setStringAsync(value).then(
    onCopied,
    () => Alert.alert(zhCN.settings.identityCopyFailed),
  )
}

function AccountMembershipRows({ active, baseUrl, identity }: { active: boolean; baseUrl: string; identity: DeviceIdentity }) {
  const language = useAppStore(state => state.language)
  const [membership, setMembership] = useState<AccountMembership | null>()
  useEffect(() => {
    if (!active) return
    let current = true
    setMembership(undefined)
    void useAppStore.getState().refreshAccountMembership()
      .then(result => { if (current && result !== undefined) setMembership(result) })
      .catch(() => { if (current) setMembership(null) })
    return () => { current = false }
  }, [active, baseUrl, identity])

  const labels = zhCN.settings.membership
  const value = membership === undefined ? labels.loading : membership === null ? zhCN.common.unavailable : labels[membership.status]
  return <>
    <GroupRow
      icon={ShieldCheck}
      label={labels.title}
      value={value}
      accessibilityLabel={`${labels.title} · ${value}`}
      onPress={() => void openMembershipPlan()}
    />
    {membership?.expiresAt !== undefined && (
      <GroupRow icon={Clock} label={labels.expiresAt} value={new Date(membership.expiresAt).toLocaleDateString(language)} />
    )}
  </>
}

export function SettingsScreen({
  active = true,
  onBack,
  onReset,
  onSigningOutChange,
  onOpenAppearance,
  onOpenDiagnostics,
  onOpenAbout,
}: {
  active?: boolean
  onBack: () => void
  onReset: () => void
  onSigningOutChange?: (busy: boolean) => void
  onOpenAppearance?: () => void
  onOpenDiagnostics?: () => void
  onOpenAbout?: () => void
}) {
  const config = useAppStore(state => state.config)
  const identity = useAppStore(state => state.identity)
  const account = useAppStore(state => state.account)
  const comfort = useBrowseMemory()
  const preference = useAppStore(state => state.transportPreference)
  const setPreference = useAppStore(state => state.setTransportPreference)
  const languagePreference = useAppStore(state => state.languagePreference)
  const setLanguagePreference = useAppStore(state => state.setLanguagePreference)
  const [languagePickerOpen, setLanguagePickerOpen] = useState(false)
  const currentLanguageLabel = languageOptions().find(o => o.value === languagePreference)?.name ?? zhCN.settings.languageSystem
  const themePreference = useAppStore(state => state.themePreference)
  const setThemePreference = useAppStore(state => state.setThemePreference)
  const { phase: updatePhase, progress: updateProgress, latestVersion, checkForUpdates } = useUpdateCheck()
  const appVersion = Application.nativeApplicationVersion ?? zhCN.common.unavailable
  const buildVersion = Application.nativeBuildVersion
  const versionLabel = buildVersion === null ? appVersion : `${appVersion} (${buildVersion})`
  const showIdentity = (label: string, value?: string) => {
    if (!value) return
    Alert.alert(label, value, [
      { text: zhCN.common.close, style: 'cancel' },
      { text: zhCN.settings.copyIdentity, onPress: () => copySettingsValue(value, () => Alert.alert(zhCN.diagram.copied)) },
    ])
  }
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const [aboutOpen, setAboutOpen] = useState(false)
  const [appearanceOpen, setAppearanceOpen] = useState(false)
  const [networkDetailsExpanded, setNetworkDetailsExpanded] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const currentTransportLabel = transportPreferenceOptions().find(option => option.value === preference)?.name ?? zhCN.transport.auto
  const chatAppearance = useAppStore(state => state.chatAppearance)
  const setChatAppearance = useAppStore(state => state.setChatAppearance)
  const [logCount, setLogCount] = useState(() => connectionLogEntries().length)
  useEffect(() => {
    setLogCount(connectionLogEntries().length)
    return subscribeConnectionLog(() => setLogCount(connectionLogEntries().length))
  }, [])
  const activityDockMode = useAppStore(state => state.activityDockMode)
  const setActivityDockMode = useAppStore(state => state.setActivityDockMode)
  const [activityDockSaving, setActivityDockSaving] = useState(false)
  const [activityDockPickerOpen, setActivityDockPickerOpen] = useState(false)
  const currentActivityDockLabel = activityDockMode === 'cards'
    ? zhCN.settings.activityDockCards
    : activityDockMode === 'hidden'
      ? zhCN.settings.activityDockHidden
      : zhCN.settings.activityDockCompact
  const quickPromptActionMode = useAppStore(state => state.quickPromptActionMode)
  const setQuickPromptActionMode = useAppStore(state => state.setQuickPromptActionMode)
  const [quickPromptActionSaving, setQuickPromptActionSaving] = useState(false)
  const [quickPromptActionPickerOpen, setQuickPromptActionPickerOpen] = useState(false)
  const currentQuickPromptActionLabel = quickPromptActionMode === 'send'
    ? zhCN.settings.quickPromptActionSend
    : zhCN.settings.quickPromptActionFill
  const busySendMode = useAppStore(state => state.busySendMode)
  const setBusySendMode = useAppStore(state => state.setBusySendMode)
  const [busySendSaving, setBusySendSaving] = useState(false)
  const [busySendPickerOpen, setBusySendPickerOpen] = useState(false)
  const currentBusySendLabel = busySendMode === 'steer'
    ? zhCN.settings.busySendSteer
    : zhCN.settings.busySendQueue
  const compactHistory = useAppStore(state => state.compactHistory)
  const setCompactHistory = useAppStore(state => state.setCompactHistory)
  const [compactSaving, setCompactSaving] = useState(false)
  const statusBarVisible = useAppStore(state => state.statusBarVisible)
  const setStatusBarVisible = useAppStore(state => state.setStatusBarVisible)
  const [statusBarSaving, setStatusBarSaving] = useState(false)
  const defaultPermission = useAppStore(state => state.defaultPermissionPreset)
  const setDefaultPermission = useAppStore(state => state.setDefaultPermissionPreset)
  const [permissionSaving, setPermissionSaving] = useState(false)
  const [dsBotSettingsOpen, setDsBotSettingsOpen] = useState(false)
  const botTeamState = useBotTeamStore(state => state.state)
  const mainBotName = botTeamState?.bots.find(b => b.main)?.name ?? botTeamState?.bots[0]?.name ?? 'Chief'
  const reset = useAppStore(state => state.resetLocalData)
  const signOut = useAppStore(state => state.signOut)
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  // Cap the read-only info column on wide landscape tablets; phone portrait
  // already fits inside contentMaxWidth, so nothing changes there.
  const { contentMaxWidth, landscape, sheetMaxHeight } = useResponsiveLayout()

  const openNotificationSettings = async () => {
    if (Platform.OS === 'android' && Application.applicationId) {
      try {
        await IntentLauncher.startActivityAsync(IntentLauncher.ActivityAction.APP_NOTIFICATION_SETTINGS, {
          extra: { 'android.provider.extra.APP_PACKAGE': Application.applicationId },
        })
        return
      } catch { /* Some Android variants only expose the app details page. */ }
    }
    await Linking.openSettings()
  }

  const toggleCompactHistory = async (value: boolean) => {
    if (compactSaving) return
    setCompactSaving(true)
    try { await setCompactHistory(value) }
    catch { Alert.alert(zhCN.settings.compactHistorySaveFailed, zhCN.settings.statusBarSaveFailedBody) }
    finally { setCompactSaving(false) }
  }

  const toggleActivityDockMode = async (value: ActivityDockMode) => {
    if (activityDockSaving || value === activityDockMode) return
    setActivityDockSaving(true)
    try { await setActivityDockMode(value) }
    catch { Alert.alert(zhCN.settings.activityDockModeSaveFailed, zhCN.settings.statusBarSaveFailedBody) }
    finally { setActivityDockSaving(false) }
  }

  const toggleQuickPromptActionMode = async (value: QuickPromptActionMode) => {
    if (quickPromptActionSaving || value === quickPromptActionMode) return
    setQuickPromptActionSaving(true)
    try { await setQuickPromptActionMode(value) }
    catch { Alert.alert(zhCN.settings.quickPromptActionSaveFailed, zhCN.settings.statusBarSaveFailedBody) }
    finally { setQuickPromptActionSaving(false) }
  }

  const toggleBusySendMode = async (value: BusySendMode) => {
    if (busySendSaving || value === busySendMode) return
    setBusySendSaving(true)
    try { await setBusySendMode(value) }
    catch { Alert.alert(zhCN.settings.busySendModeSaveFailed, zhCN.settings.statusBarSaveFailedBody) }
    finally { setBusySendSaving(false) }
  }

  const toggleStatusBar = async (visible: boolean) => {
    if (statusBarSaving) return
    setStatusBarSaving(true)
    try {
      await setStatusBarVisible(visible)
    } catch {
      Alert.alert(zhCN.settings.statusBarSaveFailed, zhCN.settings.statusBarSaveFailedBody)
    } finally {
      setStatusBarSaving(false)
    }
  }

  const pickDefaultPermission = (preset: DefaultPermissionPreset) => {
    if (permissionSaving || preset === defaultPermission) return
    const save = async () => {
      setPermissionSaving(true)
      try {
        await setDefaultPermission(preset)
      } catch {
        Alert.alert(zhCN.settings.defaultPermissionSaveFailed, zhCN.settings.defaultPermissionSaveFailedBody)
      } finally {
        setPermissionSaving(false)
      }
    }
    if (preset === 'danger-full-access') {
      Alert.alert(zhCN.settings.defaultPermissionFullAccessTitle, zhCN.settings.defaultPermissionFullAccessBody, [
        { text: zhCN.common.cancel, style: 'cancel' },
        { text: zhCN.chat.enable, style: 'destructive', onPress: () => void save() },
      ])
    } else void save()
  }

  const runSignOutOrReset = async (action: () => Promise<void>) => {
    if (signingOut) return
    setSigningOut(true)
    onSigningOutChange?.(true)
    try {
      await action()
      onReset()
    } finally {
      setSigningOut(false)
      onSigningOutChange?.(false)
    }
  }

  const confirmReset = () => Alert.alert(
    zhCN.settings.resetTitle,
    zhCN.settings.resetBody,
    [
      { text: zhCN.common.cancel, style: 'cancel' },
      { text: zhCN.settings.reset, style: 'destructive', onPress: () => void runSignOutOrReset(reset) },
    ],
  )

  const confirmSignOut = () => Alert.alert(
    zhCN.settings.signOutTitle,
    zhCN.settings.signOutBody,
    [
      { text: zhCN.common.cancel, style: 'cancel' },
      { text: zhCN.settings.signOut, style: 'destructive', onPress: () => void runSignOutOrReset(signOut) },
    ],
  )

  const switchColors = { trackColor: { false: colors.disabled, true: colors.primary }, thumbColor: colors.white } as const
  const inlineSubpageOpen = (diagnosticsOpen && !onOpenDiagnostics) || (aboutOpen && !onOpenAbout) || (appearanceOpen && !onOpenAppearance)

  const fontLabel = chatAppearance.fontScale === 'sm' ? zhCN.settings.fontSizeSm
    : chatAppearance.fontScale === 'lg' ? zhCN.settings.fontSizeLg
      : chatAppearance.fontScale === 'xl' ? zhCN.settings.fontSizeXl
        : zhCN.settings.fontSizeMd
  const bubbleLabel = chatAppearance.bubbleStyle === 'tinted' ? zhCN.settings.bubbleTinted
    : chatAppearance.bubbleStyle === 'solid' ? zhCN.settings.bubbleSolid
      : chatAppearance.bubbleStyle === 'minimal' ? zhCN.settings.bubbleMinimal
        : zhCN.settings.bubbleSoft
  const chatAppearanceSummary = `${COLOR_PALETTES[chatAppearance.accent].name} · ${fontLabel} · ${bubbleLabel}`

  return (
    <View style={styles.flex}>
      <View
        style={styles.flex}
        pointerEvents={inlineSubpageOpen || signingOut ? 'none' : 'auto'}
        accessibilityElementsHidden={inlineSubpageOpen}
        importantForAccessibility={inlineSubpageOpen ? 'no-hide-descendants' : 'auto'}
      >
      <BlurHeaderFrame header={<TopBar title={zhCN.settings.title} onBack={signingOut ? undefined : onBack} />}>
        <Screen>
          <View style={[styles.contentColumn, landscape && { maxWidth: contentMaxWidth }]}>
            <SectionTitle>{zhCN.settings.appearance}</SectionTitle>
            <GroupCard style={styles.themeCard}>
              <View style={styles.themeTiles} accessibilityRole="radiogroup">
                {themeOptions().map(option => (
                  <ThemeTile
                    key={option.value}
                    value={option.value}
                    paletteId={chatAppearance.accent}
                    label={option.name}
                    selected={option.value === themePreference}
                    onPress={() => void setThemePreference(option.value)}
                  />
                ))}
              </View>
              <View style={styles.paletteSection}>
                <View style={styles.paletteSectionHeader}>
                  <Text style={styles.paletteSectionTitle}>{zhCN.settings.colorPalette}</Text>
                  <Text style={styles.paletteSectionCurrent}>{COLOR_PALETTES[chatAppearance.accent].name}</Text>
                </View>
                <View style={styles.paletteGrid} accessibilityRole="radiogroup">
                  {THEME_PALETTE_IDS.map(id => {
                    const def = COLOR_PALETTES[id]
                    const chosen = id === chatAppearance.accent
                    return (
                      <Pressable
                        key={id}
                        accessibilityRole="radio"
                        accessibilityLabel={def.name}
                        accessibilityState={{ checked: chosen }}
                        onPress={() => void setChatAppearance({ accent: id })}
                        style={({ pressed }) => [
                          styles.paletteCard,
                          chosen && styles.paletteCardSelected,
                          pressed && styles.paletteCardPressed,
                        ]}
                      >
                        <View style={styles.paletteCardHeader}>
                          <Text style={[styles.paletteCardName, chosen && styles.paletteCardNameSelected]} numberOfLines={1}>
                            {def.name}
                          </Text>
                          {chosen && <Check size={14} color={colors.primary} strokeWidth={2.5} />}
                        </View>
                        <View style={styles.paletteStrip}>
                          {PALETTE_STOPS.map(stop => (
                            <View key={stop} style={[styles.paletteStripStop, { backgroundColor: def.scale[stop] }]} />
                          ))}
                        </View>
                      </Pressable>
                    )
                  })}
                </View>
              </View>
            </GroupCard>
            <GroupCard style={styles.settingsGap}>
              <GroupRow
                first
                icon={Palette}
                label={zhCN.settings.chatAppearance}
                value={chatAppearanceSummary}
                chevron
                onPress={() => {
                  if (onOpenAppearance) onOpenAppearance()
                  else setAppearanceOpen(true)
                }}
              />
              <GroupRow
                icon={Languages}
                label={zhCN.settings.language}
                value={currentLanguageLabel}
                chevron
                onPress={() => setLanguagePickerOpen(true)}
              />
              <GroupRow
                icon={Layers}
                label={zhCN.settings.activityDockMode}
                value={currentActivityDockLabel}
                chevron
                onPress={() => setActivityDockPickerOpen(true)}
              />
              <GroupRow
                icon={Zap}
                label={zhCN.settings.quickPromptActionMode}
                value={currentQuickPromptActionLabel}
                chevron
                onPress={() => setQuickPromptActionPickerOpen(true)}
              />
              <GroupRow
                icon={ArrowUp}
                label={zhCN.settings.busySendMode}
                value={currentBusySendLabel}
                chevron
                onPress={() => setBusySendPickerOpen(true)}
              />
              {Platform.OS === 'android' && (
                <GroupRow
                  icon={PanelTop}
                  label={zhCN.settings.statusBar}
                  accessory={<Toggle accessibilityLabel={zhCN.settings.statusBar} value={statusBarVisible} disabled={statusBarSaving}
                    onValueChange={visible => void toggleStatusBar(visible)} {...switchColors} />}
                />
              )}
            </GroupCard>

            <SectionTitle>{zhCN.comfort.continueWork}</SectionTitle>
            <GroupCard>
              <GroupRow
                first
                icon={History}
                label={zhCN.comfort.resume}
                accessory={<Toggle accessibilityLabel={zhCN.comfort.resume} value={comfort.resume}
                  onValueChange={resume => browsePreference({ resume })} {...switchColors} />}
              />
              <GroupRow
                icon={ListCollapse}
                label={zhCN.settings.compactHistory}
                detail={zhCN.settings.compactHistoryNote}
                accessory={<Toggle accessibilityLabel={zhCN.settings.compactHistory} value={compactHistory}
                  disabled={compactSaving} onValueChange={value => void toggleCompactHistory(value)} {...switchColors} />}
              />
              <GroupRow
                icon={Bell}
                label={zhCN.comfort.notifications}
                detail={zhCN.comfort.notificationsNote}
                accessory={<Toggle accessibilityLabel={zhCN.comfort.notifications} value={comfort.notifications}
                  onValueChange={notifications => browsePreference({ notifications })} {...switchColors} />}
              />
              <GroupRow
                icon={BellRing}
                label={zhCN.comfort.systemNotifications}
                accessory={<ExternalLink size={17} color={colors.subtle} />}
                onPress={() => void openNotificationSettings()}
              />
              {Platform.OS === 'android' && (
                <GroupRow
                  icon={BatteryCharging}
                  label={zhCN.comfort.batteryOptimization}
                  detail={zhCN.comfort.batteryOptimizationDescription}
                  accessory={<ExternalLink size={17} color={colors.subtle} />}
                  onPress={async () => {
                    const ok = await foregroundService.requestIgnoreBatteryOptimizations()
                    if (!ok) {
                      Alert.alert(
                        zhCN.comfort.batteryOptimization,
                        zhCN.comfort.batteryOptimizationFailed,
                      )
                    }
                  }}
                />
              )}
              <GroupRow
                icon={Bot}
                label={zhCN.bots.dsBotSettings}
                detail={
                  botTeamState
                    ? zhCN.bots.dsBotSettingsSummary(mainBotName, botTeamState.bots.length)
                    : zhCN.bots.dsBotSettingsDisconnected
                }
                chevron
                onPress={() => setDsBotSettingsOpen(true)}
              />
            </GroupCard>
            {comfort.error !== undefined && <Text style={styles.preferenceError} accessibilityRole="alert">{comfort.error}</Text>}

            <SectionTitle>{zhCN.settings.defaultPermission}</SectionTitle>
            <GroupCard>
              <View accessibilityRole="radiogroup">
                {([
                  { value: 'default', name: zhCN.settings.defaultPermissionHost, description: zhCN.settings.defaultPermissionHostDescription, icon: ShieldCheck },
                  { value: 'workspace-write', name: zhCN.chat.permissionWorkspaceWrite, description: zhCN.chat.permissionWorkspaceWriteDescription, icon: FolderPen },
                  { value: 'danger-full-access', name: zhCN.chat.permissionFullAccess, description: zhCN.chat.permissionFullAccessDescription, icon: ShieldAlert },
                ] satisfies Array<{ value: DefaultPermissionPreset; name: string; description: string; icon: LucideIcon }>).map((option, index) => {
                  const chosen = option.value === defaultPermission
                  return (
                    <GroupRow
                      key={option.value}
                      first={index === 0}
                      icon={option.icon}
                      label={option.name}
                      detail={option.description}
                      selected={chosen}
                      chevron={false}
                      disabled={permissionSaving}
                      accessory={chosen ? <Check size={19} color={colors.primary} strokeWidth={2.2} /> : undefined}
                      onPress={() => pickDefaultPermission(option.value)}
                    />
                  )
                })}
              </View>
            </GroupCard>
            <Text style={styles.preferenceNote}>{zhCN.settings.defaultPermissionNote}</Text>

            <SectionTitle>{zhCN.devices.secureConnection}</SectionTitle>
            <GroupCard>
              <GroupRow
                first
                icon={Network}
                label={zhCN.devices.networkDetails}
                value={currentTransportLabel}
                chevron={false}
                accessory={networkDetailsExpanded
                  ? <ChevronUp size={18} color={colors.subtle} />
                  : <ChevronDown size={18} color={colors.subtle} />}
                onPress={() => setNetworkDetailsExpanded(prev => !prev)}
              />
              <GroupRow
                icon={Terminal}
                label={zhCN.settings.connectionLog}
                detail={zhCN.settings.diagnosticsLead}
                value={zhCN.settings.logLineCount(logCount)}
                chevron
                onPress={() => {
                  if (onOpenDiagnostics) onOpenDiagnostics()
                  else setDiagnosticsOpen(true)
                }}
              />
            </GroupCard>
            {networkDetailsExpanded && (
              <View style={styles.expandedDetailsWrap}>
                <Text style={styles.subSectionLabel}>{zhCN.settings.transport}</Text>
                <GroupCard>
                  {transportPreferenceOptions().map((option, index) => {
                    const chosen = option.value === preference
                    return (
                      <GroupRow
                        key={option.value}
                        first={index === 0}
                        icon={option.value === 'auto' ? Route : option.value === 'turn' ? Network : Server}
                        label={option.name}
                        detail={option.description}
                        selected={chosen}
                        chevron={false}
                        accessory={chosen ? <Check size={19} color={colors.primary} strokeWidth={2.2} /> : undefined}
                        onPress={() => void setPreference(option.value)}
                      />
                    )
                  })}
                </GroupCard>
                <Text style={styles.preferenceNote}>{zhCN.settings.transportNote}</Text>

                <Text style={styles.subSectionLabel}>{zhCN.settings.identity}</Text>
                <GroupCard>
                  <GroupRow first icon={Smartphone} label={zhCN.settings.thisPhone} value={identity?.name ?? zhCN.settings.androidDevice} onPress={() => showIdentity(zhCN.settings.thisPhone, identity?.name)} disabled={!identity?.name} />
                  <GroupRow icon={Hash} label={zhCN.settings.deviceId} value={identity?.deviceId ?? zhCN.common.unavailable} onPress={() => showIdentity(zhCN.settings.deviceId, identity?.deviceId)} disabled={!identity?.deviceId} />
                  <GroupRow icon={Fingerprint} label={zhCN.settings.publicKey} value={identity?.publicKey || zhCN.common.unavailable} onPress={() => showIdentity(zhCN.settings.publicKey, identity?.publicKey)} disabled={!identity?.publicKey} />
                </GroupCard>
                <Text style={styles.preferenceNote}>{zhCN.settings.identityHint}</Text>
                <Text style={styles.preferenceNote}>{zhCN.settings.keyNote}</Text>
              </View>
            )}

            <SectionTitle>{zhCN.settings.accountAndServer}</SectionTitle>
            <GroupCard>
              <GroupRow
                first
                icon={Globe}
                label={zhCN.settings.server}
                value={config?.baseUrl.replace(/^https?:\/\//, '') ?? zhCN.settings.notConfigured}
                onPress={config === undefined ? undefined : () => void openSettingsUrl(config.baseUrl)}
              />
              <GroupRow
                icon={UserRound}
                label={zhCN.settings.account}
                value={account ?? zhCN.settings.notSignedIn}
                accessibilityLabel={account === undefined ? undefined : `${zhCN.settings.account} · ${zhCN.settings.copyIdentity}`}
                accessory={account === undefined ? undefined : <Copy size={18} color={colors.muted} />}
                onPress={account === undefined ? undefined : () => copySettingsValue(account)}
              />
              {account !== undefined && config !== undefined && identity !== undefined && (
                <AccountMembershipRows key={JSON.stringify([config.baseUrl, account, identity.deviceId])} active={active} baseUrl={config.baseUrl} identity={identity} />
              )}
              <GroupRow icon={KeyRound} label={zhCN.settings.loginMethod} value={loginMethodLabel(config?.loginMethod)} />
              <GroupRow icon={Cable} label={zhCN.settings.protocol} value="DSH Remote v1" />
            </GroupCard>

            <GroupCard style={styles.settingsGap}>
              <GroupRow
                first
                icon={Download}
                label={zhCN.settings.checkUpdates}
                detail={
                  updatePhase === 'checking'
                    ? zhCN.settings.checkingUpdates
                    : updatePhase === 'downloading'
                      ? updateProgress === null
                        ? zhCN.settings.downloadingUpdate
                        : `${zhCN.settings.downloadingUpdate} ${updateProgress}%`
                      : latestVersion !== null
                        ? `${zhCN.settings.updateFoundTitle} v${latestVersion}`
                        : undefined
                }
                value={versionLabel}
                disabled={updatePhase !== 'idle'}
                chevron={updatePhase === 'idle'}
                accessory={updatePhase !== 'idle' ? <ActivityIndicator size="small" color={colors.primary} /> : undefined}
                onPress={() => void checkForUpdates()}
              />
              <GroupRow
                icon={Info}
                label={zhCN.settings.about}
                detail={zhCN.settings.aboutLead}
                chevron
                onPress={() => {
                  if (onOpenAbout) onOpenAbout()
                  else setAboutOpen(true)
                }}
              />
            </GroupCard>

            <GroupCard style={styles.signOutCard}>
              <GroupRow first icon={LogOut} label={zhCN.settings.signOut} danger chevron={false} disabled={signingOut} onPress={confirmSignOut} />
              <GroupRow icon={RotateCcw} label={zhCN.settings.resetLocal} danger chevron={false} disabled={signingOut} onPress={confirmReset} />
            </GroupCard>
          </View>
        </Screen>
      </BlurHeaderFrame>
      <SheetModal
        visible={languagePickerOpen}
        onClose={() => setLanguagePickerOpen(false)}
        sheetStyle={[styles.languageDialog, { maxHeight: sheetMaxHeight }]}
      >
            <View style={styles.languageHeader}>
              <Text style={styles.languageTitle} accessibilityRole="header">{zhCN.settings.language}</Text>
              <IconButton label={zhCN.common.close} icon={X} onPress={() => setLanguagePickerOpen(false)} />
            </View>
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.languageList}>
              <GroupCard>
                {languageOptions().map((option, index) => {
                  const chosen = option.value === languagePreference
                  return (
                    <GroupRow
                      key={option.value}
                      first={index === 0}
                      label={option.name}
                      selected={chosen}
                      chevron={false}
                      accessory={chosen ? <Check size={19} color={colors.primary} strokeWidth={2.2} /> : undefined}
                      onPress={() => {
                        setLanguagePickerOpen(false)
                        void setLanguagePreference(option.value)
                      }}
                    />
                  )
                })}
              </GroupCard>
            </ScrollView>
      </SheetModal>
      <DsBotSettingsModal visible={dsBotSettingsOpen} onClose={() => setDsBotSettingsOpen(false)} />
      <SheetModal
        visible={activityDockPickerOpen}
        onClose={() => setActivityDockPickerOpen(false)}
        sheetStyle={[styles.languageDialog, { maxHeight: sheetMaxHeight }]}
      >
            <View style={styles.languageHeader}>
              <Text style={styles.languageTitle} accessibilityRole="header">{zhCN.settings.activityDockMode}</Text>
              <IconButton label={zhCN.common.close} icon={X} onPress={() => setActivityDockPickerOpen(false)} />
            </View>
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.languageList}>
              <GroupCard>
                {([
                  { value: 'compact' as const, name: zhCN.settings.activityDockCompact },
                  { value: 'cards' as const, name: zhCN.settings.activityDockCards },
                  { value: 'hidden' as const, name: zhCN.settings.activityDockHidden },
                ]).map((option, index) => {
                  const chosen = option.value === activityDockMode
                  return (
                    <GroupRow
                      key={option.value}
                      first={index === 0}
                      label={option.name}
                      selected={chosen}
                      chevron={false}
                      accessory={chosen ? <Check size={19} color={colors.primary} strokeWidth={2.2} /> : undefined}
                      onPress={() => {
                        setActivityDockPickerOpen(false)
                        void toggleActivityDockMode(option.value)
                      }}
                    />
                  )
                })}
              </GroupCard>
            </ScrollView>
      </SheetModal>
      <SheetModal
        visible={quickPromptActionPickerOpen}
        onClose={() => setQuickPromptActionPickerOpen(false)}
        sheetStyle={[styles.languageDialog, { maxHeight: sheetMaxHeight }]}
      >
            <View style={styles.languageHeader}>
              <Text style={styles.languageTitle} accessibilityRole="header">{zhCN.settings.quickPromptActionMode}</Text>
              <IconButton label={zhCN.common.close} icon={X} onPress={() => setQuickPromptActionPickerOpen(false)} />
            </View>
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.languageList}>
              <GroupCard>
                {([
                  { value: 'fill' as const, name: zhCN.settings.quickPromptActionFill },
                  { value: 'send' as const, name: zhCN.settings.quickPromptActionSend },
                ]).map((option, index) => {
                  const chosen = option.value === quickPromptActionMode
                  return (
                    <GroupRow
                      key={option.value}
                      first={index === 0}
                      label={option.name}
                      selected={chosen}
                      chevron={false}
                      accessory={chosen ? <Check size={19} color={colors.primary} strokeWidth={2.2} /> : undefined}
                      onPress={() => {
                        setQuickPromptActionPickerOpen(false)
                        void toggleQuickPromptActionMode(option.value)
                      }}
                    />
                  )
                })}
              </GroupCard>
            </ScrollView>
      </SheetModal>
      <SheetModal
        visible={busySendPickerOpen}
        onClose={() => setBusySendPickerOpen(false)}
        sheetStyle={[styles.languageDialog, { maxHeight: sheetMaxHeight }]}
      >
            <View style={styles.languageHeader}>
              <Text style={styles.languageTitle} accessibilityRole="header">{zhCN.settings.busySendMode}</Text>
              <IconButton label={zhCN.common.close} icon={X} onPress={() => setBusySendPickerOpen(false)} />
            </View>
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.languageList}>
              <GroupCard>
                {([
                  { value: 'queue' as const, name: zhCN.settings.busySendQueue, detail: zhCN.settings.busySendQueueNote },
                  { value: 'steer' as const, name: zhCN.settings.busySendSteer, detail: zhCN.settings.busySendSteerNote },
                ]).map((option, index) => {
                  const chosen = option.value === busySendMode
                  return (
                    <GroupRow
                      key={option.value}
                      first={index === 0}
                      label={option.name}
                      detail={option.detail}
                      selected={chosen}
                      chevron={false}
                      accessory={chosen ? <Check size={19} color={colors.primary} strokeWidth={2.2} /> : undefined}
                      onPress={() => {
                        setBusySendPickerOpen(false)
                        void toggleBusySendMode(option.value)
                      }}
                    />
                  )
                })}
              </GroupCard>
            </ScrollView>
      </SheetModal>
      </View>
      {diagnosticsOpen && !onOpenDiagnostics && (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background, zIndex: 20 }]}>
          <DiagnosticsScreen onBack={() => setDiagnosticsOpen(false)} />
        </View>
      )}
      {aboutOpen && !onOpenAbout && (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background, zIndex: 20 }]}>
          <AboutScreen onBack={() => setAboutOpen(false)} />
        </View>
      )}
      {appearanceOpen && !onOpenAppearance && (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background, zIndex: 20 }]}>
          <ChatAppearanceScreen active={active && appearanceOpen} onBack={() => setAppearanceOpen(false)} />
        </View>
      )}
    </View>
  )
}

/** Appearance choice drawn as a miniature page, as in the reference settings. */
function ThemeTile({ value, paletteId, label, selected, onPress }: { value: ThemePreference; paletteId: ThemePaletteId; label: string; selected: boolean; onPress: () => void }) {
  const styles = useThemedStyles(createStyles)
  const light = resolveThemeColors('light', paletteId)
  const dark = resolveThemeColors('dark', paletteId)
  const page = (palette: ThemeColors) => (
    <View style={[StyleSheet.absoluteFill, styles.themeTilePage]}>
      <View style={[styles.themeTileLine, { width: '58%', backgroundColor: palette.subtle }]} />
      <View style={[styles.themeTileLine, { width: '38%', backgroundColor: palette.subtle, opacity: 0.6 }]} />
      <View style={[styles.themeTileDot, { backgroundColor: palette.primary }]} />
    </View>
  )
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={{ checked: selected }}
      onPress={onPress}
      style={({ pressed }) => [styles.themeTile, pressed && { opacity: 0.8 }]}
    >
      <View style={[styles.themeTileFrame, selected && styles.themeTileFrameSelected]}>
        <View style={[styles.themeTileScreen, { backgroundColor: value === 'dark' ? dark.background : light.background }]}>
          {value !== 'system' && page(value === 'dark' ? dark : light)}
          {value === 'system' && <>
            {page(light)}
            <Svg style={StyleSheet.absoluteFill} viewBox="0 0 100 64" preserveAspectRatio="none">
              <Polygon points="100,0 100,64 0,64" fill={dark.background} />
            </Svg>
            <View style={[styles.themeTileDot, { backgroundColor: dark.primary }]} />
          </>}
        </View>
      </View>
      <Text style={[styles.themeTileLabel, selected && styles.themeTileLabelSelected]} numberOfLines={1}>{label}</Text>
    </Pressable>
  )
}

export function HomeActionsMenu({ visible, onClose, onSettings, onAbout, onDevices, onRemoteHosts, onSwitchServer, onPlugins, pluginsDisabled = false, onAutomationTasks }: {
  visible: boolean
  onClose: () => void
  onSettings: () => void
  onAbout: () => void
  onDevices?: () => void
  onRemoteHosts?: () => void
  onSwitchServer?: () => void
  onPlugins?: () => void
  pluginsDisabled?: boolean
  onAutomationTasks?: () => void
}) {
  const language = useAppStore(state => state.language)
  const insets = useSafeAreaInsets()
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const { phase, progress, checkForUpdates } = useUpdateCheck()
  const { width: windowWidth, height: windowHeight, landscape, compactHeight } = useResponsiveLayout()
  const reduceMotion = useReduceMotion()
  // The menu is anchored under the toolbar chip; growing from that corner
  // avoids a card that pops in from nowhere.
  const entrance = useRef(new Animated.Value(1)).current
  useEffect(() => {
    if (!visible) return
    entrance.setValue(0)
    const animation = Animated.timing(entrance, {
      toValue: 1,
      duration: resolveMotion('micro', reduceMotion).duration,
      easing: Easing.bezier(...easingCurve('expand')),
      useNativeDriver: true,
    })
    animation.start()
    return () => animation.stop()
  }, [visible, entrance, reduceMotion])

  if (!visible) return null

  // Landscape phones are short: keep the fixed-position menu below the bar but
  // inside the window, and let its rows scroll if they still cannot all fit.
  const shortWindow = landscape || compactHeight
  const menuTop = insets.top + (shortWindow ? 48 : 56)
  const menuMaxHeight = Math.max(120, windowHeight - menuTop - insets.bottom - spacing.xs)
  const menuWidth = Math.min(/^(zh|ja)-/.test(language) ? 210 : 224, windowWidth - spacing.md * 2)

  return (
    <View style={styles.homeMenuLayer} pointerEvents="box-none">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={zhCN.common.close}
        onPress={onClose}
        pointerEvents="box-only"
        style={styles.homeMenuDismiss}
      />
      <Animated.View
        accessibilityRole="menu"
        pointerEvents="box-none"
        style={[styles.homeMenuCard, {
          top: menuTop,
          width: menuWidth,
          maxHeight: menuMaxHeight,
          opacity: entrance,
          transform: [
            { scale: entrance.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1] }) },
            { translateY: entrance.interpolate({ inputRange: [0, 1], outputRange: [-6, 0] }) },
          ],
        }]}
      >
        <ScrollView style={styles.homeMenuScroll} bounces={false} showsVerticalScrollIndicator={false} nestedScrollEnabled>
          {onPlugins !== undefined && (
            <HomeMenuRow
              icon={Puzzle}
              label={zhCN.plugins.nav}
              subtitle={pluginsDisabled ? zhCN.plugins.connectHostFirst : undefined}
              disabled={pluginsDisabled}
              onPress={onPlugins}
            />
          )}
          {onAutomationTasks !== undefined && (
            <HomeMenuRow icon={Clock} label={zhCN.automation.nav} onPress={onAutomationTasks} />
          )}
          {(onPlugins !== undefined || onAutomationTasks !== undefined) && (
            <View style={styles.homeMenuDivider} />
          )}
          {onDevices !== undefined && (
            <HomeMenuRow icon={Laptop} label={zhCN.devices.myDevices} onPress={onDevices} />
          )}
          {onRemoteHosts !== undefined && (
            <HomeMenuRow icon={SlidersHorizontal} label={zhCN.remoteHosts.title} onPress={onRemoteHosts} />
          )}
          {onSwitchServer !== undefined && <HomeMenuRow icon={RotateCcw} label={zhCN.setup.switchServer} onPress={onSwitchServer} />}
          <HomeMenuRow icon={ShieldCheck} label={zhCN.settings.membership.plan} onPress={() => {
            onClose()
            void openMembershipPlan()
          }} />
          <HomeMenuRow icon={Settings} label={zhCN.settings.title} onPress={onSettings} />
          <HomeMenuRow icon={Info} label={zhCN.settings.about} onPress={onAbout} />
          <HomeMenuRow
            icon={Download}
            label={zhCN.settings.checkUpdates}
            subtitle={phase === 'checking'
              ? zhCN.settings.checkingUpdates
              : phase === 'downloading'
                ? progress === null ? zhCN.settings.downloadingUpdate : `${zhCN.settings.downloadingUpdate} ${progress}%`
                : undefined}
            onPress={() => void checkForUpdates()}
            disabled={phase !== 'idle'}
            busy={phase !== 'idle'}
            last
          />
        </ScrollView>
      </Animated.View>
    </View>
  )
}

let cachedLatestVersion: string | null = null
let startupUpdateChecked = false

export function useStartupUpdateCheck(enabled = true) {
  const { checkForUpdates } = useUpdateCheck()
  useEffect(() => {
    if (!enabled || startupUpdateChecked) return
    startupUpdateChecked = true
    void checkForUpdates({ silent: true })
  }, [enabled])
}

function useUpdateCheck() {
  const [phase, setPhase] = useState<'idle' | 'checking' | 'downloading'>('idle')
  const [progress, setProgress] = useState<number | null>(null)
  const [latestVersion, setLatestVersion] = useState<string | null>(() => cachedLatestVersion)
  const appVersion = Application.nativeApplicationVersion ?? ''

  const checkForUpdates = async (options?: { silent?: boolean }) => {
    if (phase !== 'idle') return
    const silent = options?.silent === true
    if (!silent) setPhase('checking')
    try {
      if (Platform.OS === 'ios') {
        if (silent) return
        await Linking.openURL(testFlightUrl)
        setPhase('idle')
        return
      }
      const response = await fetch(releaseApiUrl)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const release = await response.json() as {
        tag_name?: unknown
        assets?: Array<{ name?: unknown; browser_download_url?: unknown }>
      }
      const latest = String(release.tag_name ?? '').replace(/^v/i, '')
      const apkAsset = Array.isArray(release.assets)
        ? release.assets.find(asset => typeof asset.name === 'string' && asset.name.toLowerCase().endsWith('.apk'))
        : undefined
      const downloadUrl = typeof apkAsset?.browser_download_url === 'string' ? apkAsset.browser_download_url : undefined
      if (!silent) setPhase('idle')
      if (latest !== '' && isNewerVersion(latest, appVersion)) {
        cachedLatestVersion = latest
        setLatestVersion(latest)
        Alert.alert(
          zhCN.settings.updateFoundTitle,
          zhCN.settings.updateFoundBody(latest, appVersion),
          [
            { text: zhCN.common.cancel, style: 'cancel' },
            downloadUrl !== undefined
              ? { text: zhCN.settings.downloadUpdate, onPress: () => void downloadAndInstall(downloadUrl) }
              : { text: zhCN.settings.openUpdates, onPress: () => void Linking.openURL(updateUrl) },
          ],
        )
      } else {
        cachedLatestVersion = null
        setLatestVersion(null)
        if (!silent) Alert.alert(zhCN.settings.upToDateTitle, zhCN.settings.upToDateBody)
      }
    } catch {
      if (!silent) {
        setPhase('idle')
        Alert.alert(zhCN.settings.checkFailedTitle, zhCN.settings.checkFailedBody)
      }
    }
  }

  const downloadAndInstall = async (url: string) => {
    setPhase('downloading')
    setProgress(null)
    try {
      const destination = new File(Paths.cache, 'dsh-remote-latest.apk')
      const file = await File.downloadFileAsync(url, destination, {
        idempotent: true,
        onProgress: ({ bytesWritten, totalBytes }) => {
          if (totalBytes > 0) setProgress(Math.round((bytesWritten / totalBytes) * 100))
        },
      })
      try {
        const contentUri = await getContentUriAsync(file.uri)
        await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
          data: contentUri,
          type: 'application/vnd.android.package-archive',
          flags: 1 | 2, // FLAG_ACTIVITY_NEW_TASK | FLAG_GRANT_READ_URI_PERMISSION
        })
      } catch {
        const applicationId = Application.applicationId
        Alert.alert(
          zhCN.settings.installFailedTitle,
          zhCN.settings.installFailedBody,
          applicationId === null
            ? [{ text: zhCN.common.close }]
            : [
                { text: zhCN.common.cancel, style: 'cancel' },
                {
                  text: zhCN.settings.openInstallSettings,
                  onPress: () => void IntentLauncher.startActivityAsync('android.settings.MANAGE_UNKNOWN_APP_SOURCES', {
                    data: `package:${applicationId}`,
                  }),
                },
              ],
        )
      }
    } catch {
      Alert.alert(zhCN.settings.downloadFailedTitle, zhCN.settings.downloadFailedBody)
    } finally {
      setPhase('idle')
      setProgress(null)
    }
  }

  return { phase, progress, latestVersion, checkForUpdates }
}

function HomeMenuRow({ icon: Icon, label, subtitle, onPress, disabled = false, busy = false, last = false }: {
  icon: LucideIcon
  label: string
  subtitle?: string
  onPress: () => void
  disabled?: boolean
  busy?: boolean
  last?: boolean
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={subtitle !== undefined ? `${label} · ${subtitle}` : label}
      accessibilityState={{ disabled, busy }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.homeMenuRow,
        !last && styles.homeMenuRowBorder,
        pressed && !disabled && styles.homeMenuRowPressed,
        disabled && styles.homeMenuRowDisabled,
      ]}
    >
      <View style={styles.homeMenuRowIcon}><Icon size={20} color={disabled ? colors.muted : colors.ink} strokeWidth={1.8} /></View>
      <View style={styles.homeMenuRowCopy}>
        <Text style={[styles.homeMenuRowLabel, disabled && styles.homeMenuRowLabelDisabled]}>{label}</Text>
        {subtitle !== undefined && <Text style={styles.homeMenuRowSubtitle}>{subtitle}</Text>}
      </View>
      {busy
        ? <ActivityIndicator size="small" color={colors.primary} />
        : null}
    </Pressable>
  )
}

function isNewerVersion(latest: string, current: string): boolean {
  const parse = (value: string): number[] => value.split('.').map(Number)
  const parseable = (parts: number[]) => parts.length > 0 && parts.every(part => Number.isFinite(part))
  const a = parse(latest)
  const b = parse(current)
  if (!parseable(a)) return false
  if (!parseable(b)) return true // installed version is unknown; assume an update is available
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x > y) return true
    if (x < y) return false
  }
  return false
}

function classifyLogLineColor(line: string, palette: ThemeColors): string {
  if (/ (disconnect|fallback|stream-failed|health-failed|secure-send-failed|secure-receive-failed) /.test(line)
    || /"keyMismatch":[1-9]|"lookupFailed":[1-9]|"status":[45]\d\d/.test(line)) {
    return palette.danger
  }
  if (/ selected-path |"(?:phase|connectionState)":"(?:ready|secure|connected)"/.test(line)) {
    return palette.success
  }
  return palette.ink
}

export function DiagnosticsScreen({ onBack }: { onBack: () => void }) {
  useAppStore(state => state.language)
  const config = useAppStore(state => state.config)
  const account = useAppStore(state => state.account)
  const devices = useAppStore(state => state.devices)
  const selectedDevice = useAppStore(state => state.selectedDevice)
  const connection = useAppStore(state => state.connection)
  const error = useAppStore(state => state.error)
  const { colors, paletteId } = useTheme()
  const terminalPalette = buildThemeFromPalette(paletteId, 'dark')
  const styles = useThemedStyles(createStyles)
  const { contentMaxWidth, landscape } = useResponsiveLayout()
  const appVersion = Application.nativeApplicationVersion ?? appPackage.version

  const [lines, setLines] = useState<readonly string[]>(() => connectionLogEntries())
  const [exportingLog, setExportingLog] = useState(false)
  const [copied, setCopied] = useState(false)
  const logScrollRef = useRef<ScrollView>(null)
  const stickToEndRef = useRef(true)

  useEffect(() => {
    setLines(connectionLogEntries())
    return subscribeConnectionLog(() => setLines(connectionLogEntries()))
  }, [])

  const copyLog = async () => {
    try {
      await Clipboard.setStringAsync(connectionLogText(appVersion))
      setCopied(true)
      Alert.alert(zhCN.settings.logCopied)
    } catch {
      Alert.alert(zhCN.settings.identityCopyFailed)
    }
  }

  const exportLog = async () => {
    if (exportingLog) return
    setExportingLog(true)
    try {
      if (await exportConnectionLog()) Alert.alert(zhCN.settings.logExported)
    } catch {
      Alert.alert(zhCN.settings.logExportFailed, zhCN.settings.logExportRetry)
    } finally {
      setExportingLog(false)
    }
  }

  const onlineCount = devices.filter(item => item.online).length
  const deviceSummary = selectedDevice !== undefined
    ? `${selectedDevice.name} · ${connection.phase === 'connected' ? zhCN.status.online : connection.phase === 'connecting' || connection.phase === 'reconnecting' ? zhCN.status.waiting : zhCN.status.offline}`
    : zhCN.devices.summary(devices.length, onlineCount)

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame header={<TopBar title={zhCN.settings.diagnostics} onBack={onBack} />}>
        <Screen>
          <View style={[styles.contentColumn, landscape && { maxWidth: contentMaxWidth }]}>
            <SectionTitle>{zhCN.devices.secureConnection}</SectionTitle>
            <GroupCard>
              <GroupRow
                first
                icon={Globe}
                label={zhCN.settings.server}
                value={config?.baseUrl?.replace(/^https?:\/\//, '') ?? zhCN.settings.notConfigured}
              />
              <GroupRow
                icon={UserRound}
                label={zhCN.settings.account}
                value={account ?? zhCN.settings.notSignedIn}
              />
              <GroupRow
                icon={Laptop}
                label={zhCN.devices.title}
                value={deviceSummary}
              />
              <GroupRow
                icon={Route}
                label={zhCN.settings.transport}
                value={connection.stats.mode}
              />
              {error !== undefined && (
                <GroupRow
                  icon={AlertTriangle}
                  label={zhCN.devices.connectionInterrupted}
                  detail={error}
                  danger
                  chevron={false}
                />
              )}
            </GroupCard>

            <SectionTitle action={<Text style={styles.logCountMeta}>{zhCN.settings.logLineCount(lines.length)}</Text>}>
              {zhCN.settings.connectionLog}
            </SectionTitle>
            <View style={[styles.terminalCard, { backgroundColor: terminalPalette.codeSurface ?? terminalPalette.background, borderColor: terminalPalette.border }]}>
              {lines.length === 0 ? (
                <View style={styles.terminalEmpty}>
                  <Text style={[styles.terminalEmptyText, { color: terminalPalette.muted }]}>{zhCN.settings.logEmpty}</Text>
                </View>
              ) : (
                <ScrollView
                  ref={logScrollRef}
                  style={styles.terminalScroll}
                  contentContainerStyle={styles.terminalScrollContent}
                  nestedScrollEnabled
                  scrollEventThrottle={16}
                  onScroll={event => {
                    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent
                    stickToEndRef.current = contentSize.height - layoutMeasurement.height - contentOffset.y <= 32
                  }}
                  onContentSizeChange={() => {
                    if (stickToEndRef.current) logScrollRef.current?.scrollToEnd({ animated: false })
                  }}
                >
                  {lines.map((line, index) => (
                    <Text
                      key={`${index}-${line.slice(0, 24)}`}
                      selectable
                      style={[styles.terminalLine, { color: classifyLogLineColor(line, terminalPalette) }]}
                    >
                      {line}
                    </Text>
                  ))}
                </ScrollView>
              )}
            </View>

            <GroupCard style={styles.settingsGap}>
              <GroupRow
                first
                icon={copied ? Check : Copy}
                label={zhCN.settings.copyLog}
                detail={zhCN.settings.copyLogNote}
                chevron={!copied}
                accessory={copied ? <Check size={18} color={colors.success} strokeWidth={2.2} /> : undefined}
                onPress={() => void copyLog()}
              />
              {Platform.OS === 'android' && (
                <GroupRow
                  icon={Download}
                  label={exportingLog ? zhCN.settings.logExporting : zhCN.settings.exportLog}
                  detail={zhCN.settings.exportLogNote}
                  disabled={exportingLog}
                  accessory={exportingLog ? <ActivityIndicator size="small" color={colors.primary} /> : undefined}
                  chevron={!exportingLog}
                  onPress={() => void exportLog()}
                />
              )}
            </GroupCard>
          </View>
        </Screen>
      </BlurHeaderFrame>
    </View>
  )
}

export function AboutScreen({ onBack }: { onBack: () => void }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const { contentMaxWidth, landscape } = useResponsiveLayout()
  const { phase, progress, latestVersion, checkForUpdates } = useUpdateCheck()
  const appVersion = Application.nativeApplicationVersion ?? zhCN.common.unavailable
  const buildVersion = Application.nativeBuildVersion
  const versionLabel = buildVersion === null ? appVersion : `${appVersion} (${buildVersion})`
  const updateSubtitle = phase === 'checking'
    ? zhCN.settings.checkingUpdates
    : phase === 'downloading'
      ? progress === null
        ? zhCN.settings.downloadingUpdate
        : `${zhCN.settings.downloadingUpdate} ${progress}%`
      : latestVersion !== null
        ? `${zhCN.settings.updateFoundTitle} v${latestVersion}`
        : versionLabel

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame header={<TopBar title={zhCN.settings.about} onBack={onBack} />}>
        <Screen>
          <View style={[styles.contentColumn, landscape && { maxWidth: contentMaxWidth }]}>
            <View style={styles.aboutHero}>
              <Image source={require('../../assets/icon.png')} style={styles.aboutLogo} resizeMode="contain" />
              <Text style={styles.aboutProductName}>DS Harness Remote</Text>
              <Text style={styles.aboutVersion}>{versionLabel}</Text>
            </View>

            <GroupCard>
              <GroupRow
                first
                icon={Download}
                label={zhCN.settings.checkUpdates}
                detail={updateSubtitle}
                disabled={phase !== 'idle'}
                chevron={phase === 'idle'}
                accessory={phase !== 'idle' ? <ActivityIndicator size="small" color={colors.primary} /> : undefined}
                onPress={() => void checkForUpdates()}
              />
              <GroupRow
                icon={UserRound}
                label={zhCN.settings.developer}
                detail={zhCN.settings.developerValue}
                chevron={false}
                accessory={<ExternalLink size={17} color={colors.subtle} />}
                onPress={() => void openSettingsUrl(developerUrl)}
              />
              <GroupRow
                icon={Globe}
                label={zhCN.settings.twitter}
                detail={twitterUrl}
                chevron={false}
                accessory={<ExternalLink size={17} color={colors.subtle} />}
                onPress={() => void openSettingsUrl(twitterUrl)}
              />
              <GroupRow
                icon={Terminal}
                label={zhCN.settings.sourceCodeUrl}
                detail={SOURCE_CODE_URL}
                chevron={false}
                accessory={<ExternalLink size={17} color={colors.subtle} />}
                onPress={() => void openSettingsUrl(SOURCE_CODE_URL)}
              />
              <GroupRow
                icon={Info}
                label={zhCN.settings.updateUrl}
                detail={updateUrl}
                chevron={false}
                accessory={<ExternalLink size={17} color={colors.subtle} />}
                onPress={() => void openSettingsUrl(updateUrl)}
              />
            </GroupCard>
          </View>
        </Screen>
      </BlurHeaderFrame>
    </View>
  )
}

function languageOptions(): Array<{ value: LanguagePreference; name: string }> {
  return [
    { value: 'system', name: zhCN.settings.languageSystem },
    { value: 'zh-CN', name: zhCN.settings.languageChinese },
    { value: 'en-US', name: zhCN.settings.languageEnglish },
    { value: 'ja-JP', name: '日本語' },
    { value: 'zh-TW', name: '繁體中文' },
    { value: 'es-ES', name: 'Español' },
    { value: 'de-DE', name: 'Deutsch' },
    { value: 'fr-FR', name: 'Français' },
    { value: 'ru-RU', name: 'Русский' },
    { value: 'uk-UA', name: 'Українська' },
  ]
}

function themeOptions(): Array<{ value: ThemePreference; name: string }> {
  return [
    { value: 'light', name: zhCN.settings.themeLight },
    { value: 'dark', name: zhCN.settings.themeDark },
    { value: 'system', name: zhCN.settings.themeSystem },
  ]
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  // Reading cap for wide landscape tablets; the live width style is applied by
  // the screens that opt in (portrait phones never exceed the cap).
  contentColumn: { width: '100%', alignSelf: 'center' },
  hero: { width: '100%', maxWidth: 400, alignSelf: 'center', alignItems: 'center', paddingTop: spacing.xl, paddingHorizontal: spacing.lg },
  wordmarkRow: { alignItems: 'center', marginTop: spacing.md },
  wordmark: { fontSize: 28, lineHeight: 34, fontWeight: '900', letterSpacing: -0.6, color: colors.ink },
  wordmarkSub: { ...type.caption, color: colors.muted, letterSpacing: 2, marginTop: 2, fontWeight: '600' },
  heroLead: { ...type.small, color: colors.muted, textAlign: 'center', marginTop: spacing.xs, maxWidth: 340 },
  loginCard: { width: '100%', maxWidth: 400, alignSelf: 'center', marginTop: spacing.xxl, gap: spacing.sm, paddingHorizontal: spacing.lg },
  loginLoading: { minHeight: 172, alignItems: 'center', justifyContent: 'center' },
  providerButton: { minHeight: 52, borderRadius: radius.md, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 52, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  providerIcon: { position: 'absolute', left: spacing.md + 2, width: 24, height: 24, alignItems: 'center', justifyContent: 'center' },
  providerButtonText: { ...type.smallStrong, fontSize: 16, color: colors.ink },
  providerButtonPressed: { opacity: 0.7 },
  providerButtonDisabled: { opacity: 0.5 },
  oauthHint: { ...type.caption, color: colors.muted, textAlign: 'center', marginTop: spacing.xxs },
  passwordHint: { ...type.caption, color: colors.muted, textAlign: 'center', marginTop: spacing.xs },
  retryRow: { alignSelf: 'stretch' },
  orDivider: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginVertical: spacing.sm },
  orLine: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  orText: { ...type.caption, color: colors.muted },
  altRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginTop: spacing.xxs },
  altButton: { flexGrow: 1, flexBasis: 'auto', minHeight: 44, borderRadius: radius.md, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.xs, paddingHorizontal: spacing.sm, backgroundColor: colors.surfaceStrong },
  altButtonText: { ...type.smallStrong, color: colors.ink },
  emailForm: { gap: spacing.sm },
  loginInput: { minHeight: 50, borderRadius: radius.md, paddingHorizontal: spacing.md, backgroundColor: colors.surfaceStrong, color: colors.ink, fontSize: 16 },
  emailSubmit: { minHeight: 50, borderRadius: radius.md, alignItems: 'center', justifyContent: 'center', marginTop: spacing.xxs, backgroundColor: colors.surfaceStrong },
  emailSubmitReady: { backgroundColor: colors.primary },
  emailSubmitText: { ...type.smallStrong, fontSize: 16, color: colors.muted },
  emailSubmitTextReady: { color: colors.onPrimary ?? colors.white },
  textLink: { minHeight: 40, justifyContent: 'center', paddingHorizontal: spacing.sm },
  textLinkLabel: { ...type.smallStrong, color: colors.primary },
  textLinkDisabled: { opacity: 0.5 },
  loginFooter: { marginTop: 'auto', paddingTop: spacing.lg, flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
  loginCreditLink: { minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.xs },
  loginCreditName: { ...type.caption, color: colors.primary, textDecorationLine: 'underline' },
  lead: { ...type.body, color: colors.muted, marginTop: spacing.sm },
  form: { marginTop: spacing.xxl, gap: spacing.md },
  methodTabs: { flexDirection: 'row', padding: 4, borderRadius: radius.md, backgroundColor: colors.surfaceStrong },
  methodTab: { flex: 1, minHeight: 42, alignItems: 'center', justifyContent: 'center', borderRadius: radius.sm },
  methodTabActive: { backgroundColor: colors.surface },
  methodTabText: { ...type.smallStrong, color: colors.muted },
  methodTabTextActive: { color: colors.primary },
  serverActions: { flexDirection: 'row', gap: spacing.sm },
  serverBackdrop: { flex: 1, justifyContent: 'center', padding: spacing.lg, backgroundColor: colors.modalBackdrop },
  serverDialog: { width: '100%', maxWidth: 560, alignSelf: 'center', backgroundColor: colors.surface, borderRadius: radius.lg, padding: spacing.lg },
  serverDialogContent: { gap: spacing.md },
  serverDialogTitle: { ...type.heading, color: colors.ink },
  serverLabel: { ...type.smallStrong, color: colors.muted },
  formLarge: { width: '100%', maxWidth: 560, alignSelf: 'center' },
  qrPanel: { alignItems: 'center', gap: spacing.md },
  qrTitle: { ...type.heading, fontSize: 18, color: colors.ink, textAlign: 'center' },
  qrSegment: { flex: 1, minHeight: 38, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, borderRadius: radius.sm, paddingHorizontal: spacing.sm },
  qrFrame: { width: 264, height: 264, borderRadius: radius.lg, alignItems: 'center', justifyContent: 'center', padding: spacing.md, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: colors.border },
  qrActions: { flexDirection: 'row', justifyContent: 'center', gap: spacing.lg },
  qrHint: { ...type.caption, color: colors.muted, textAlign: 'center', maxWidth: 420 },
  qrMessage: { ...type.small, color: colors.muted, textAlign: 'center', maxWidth: 420 },
  securityNoteLarge: { width: '100%', maxWidth: 560, alignSelf: 'center' },
  securityNote: { gap: spacing.xs, paddingVertical: spacing.md, marginTop: spacing.xxxl },
  securityHeading: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  securityTitle: { ...type.smallStrong, color: colors.ink },
  securityBody: { ...type.small, color: colors.muted, marginTop: 2 },
  groupLabel: { ...type.small, fontSize: 15, color: colors.muted, marginTop: spacing.xl, marginBottom: spacing.xs, paddingLeft: spacing.md },
  group: { borderRadius: radius.xl, backgroundColor: colors.grouped, paddingHorizontal: spacing.md },
  preferenceList: { gap: spacing.xs },
  preferenceOption: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, padding: spacing.sm, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  preferenceAction: { minHeight: 48 },
  preferenceActionPressed: { backgroundColor: colors.surfaceStrong },
  preferenceError: { ...type.caption, color: colors.danger },
  preferenceOptionChosen: { borderColor: colors.primary, backgroundColor: colors.primarySoft },
  permissionOption: { minHeight: 48 },
  preferenceCopy: { flex: 1 },
  preferenceName: { ...type.smallStrong, color: colors.ink },
  languageName: { flex: 1 },
  preferenceDescription: { ...type.caption, color: colors.muted, marginTop: 2 },
  preferenceNote: { ...type.caption, fontSize: 13, lineHeight: 18, color: colors.muted, marginTop: spacing.xs, paddingHorizontal: spacing.md },
  appearanceSegments: { marginBottom: spacing.xs },
  segmentRow: { flexDirection: 'row', padding: 3, borderRadius: radius.pill, backgroundColor: colors.surfaceStrong },
  segmentButton: { flex: 1, minHeight: 38, alignItems: 'center', justifyContent: 'center', borderRadius: radius.pill, paddingHorizontal: spacing.xs },
  segmentButtonActive: { backgroundColor: colors.surface, ...floatingShadow(colors) },
  segmentButtonText: { ...type.small, fontSize: 15, color: colors.muted, textAlign: 'center' },
  segmentButtonTextActive: { color: colors.ink, fontWeight: '600' },
  keyNote: { flexDirection: 'row', gap: spacing.xs, paddingVertical: spacing.md },
  settingsGap: { marginTop: spacing.sm },
  expandedDetailsWrap: { marginTop: spacing.xs },
  subSectionLabel: { ...type.caption, fontSize: 13, fontWeight: '600', color: colors.muted, marginTop: spacing.md, marginBottom: spacing.xs, paddingLeft: spacing.md },
  logCountMeta: { ...type.caption, fontSize: 13, color: colors.muted, paddingRight: spacing.md, ...tabularNumsStyle },
  themeCard: { paddingHorizontal: spacing.sm, paddingVertical: spacing.md },
  themeTiles: { flexDirection: 'row', gap: spacing.sm },
  themeTile: { flex: 1, alignItems: 'center', gap: spacing.xs },
  themeTileFrame: { alignSelf: 'stretch', padding: 3, borderRadius: radius.lg + 2, borderWidth: 2, borderColor: 'transparent' },
  themeTileFrameSelected: { borderColor: colors.primary },
  themeTileScreen: { aspectRatio: 1.55, borderRadius: radius.md, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  themeTilePage: { padding: 10, gap: 5 },
  themeTileLine: { height: 4, borderRadius: 2 },
  themeTileDot: { position: 'absolute', right: 10, bottom: 10, width: 12, height: 12, borderRadius: 6 },
  themeTileLabel: { ...type.small, fontSize: 15, color: colors.ink },
  themeTileLabelSelected: { color: colors.primary, fontWeight: '600' },
  paletteSection: { marginTop: spacing.md, paddingTop: spacing.md, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.separator, gap: spacing.sm },
  paletteSectionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 4 },
  paletteSectionTitle: { ...type.smallStrong, fontSize: 14, color: colors.muted },
  paletteSectionCurrent: { ...type.caption, fontSize: 13, fontWeight: '600', color: colors.primary },
  paletteGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  paletteCard: { width: '48.6%', flexGrow: 1, paddingHorizontal: 10, paddingVertical: 9, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.background, gap: 7 },
  paletteCardSelected: { borderColor: colors.primary, backgroundColor: colors.primarySoft },
  paletteCardPressed: { opacity: 0.82 },
  paletteCardHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 },
  paletteCardName: { ...type.smallStrong, fontSize: 13.5, color: colors.ink, flexShrink: 1 },
  paletteCardNameSelected: { color: colors.primary },
  paletteStrip: { flexDirection: 'row', height: 9, borderRadius: 5, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  paletteStripStop: { flex: 1 },
  signOutCard: { marginTop: spacing.xxl },
  keyNoteText: { ...type.small, color: colors.muted, flex: 1 },
  homeMenuLayer: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: 20 },
  homeMenuDismiss: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.menuDismiss },
  homeMenuCard: { position: 'absolute', right: spacing.md, paddingHorizontal: spacing.xs, paddingVertical: spacing.xs, borderRadius: radius.xl, backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.separator, zIndex: 1, ...floatingShadow(colors, 'high') },
  // flexGrow 0 keeps the card content-sized in portrait; flexShrink lets the
  // capped landscape card scroll instead of clipping its last row.
  homeMenuScroll: { flexGrow: 0, flexShrink: 1 },
  homeMenuDivider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.separator, marginVertical: spacing.xxs, marginHorizontal: spacing.sm },
  homeMenuRow: { minHeight: 52, paddingHorizontal: spacing.sm, flexDirection: 'row', alignItems: 'center', gap: spacing.md, borderRadius: radius.lg },
  homeMenuRowBorder: {},
  homeMenuRowPressed: { backgroundColor: colors.surfaceStrong },
  homeMenuRowDisabled: { opacity: 0.6 },
  homeMenuRowIcon: { width: 24, alignItems: 'center', justifyContent: 'center' },
  homeMenuRowCopy: { flex: 1 },
  homeMenuRowLabel: { ...type.body, color: colors.ink },
  homeMenuRowLabelDisabled: { color: colors.muted },
  homeMenuRowSubtitle: { ...type.caption, color: colors.muted, marginTop: 1 },
  aboutHero: { alignItems: 'center', paddingVertical: spacing.xxl, gap: spacing.xs },
  aboutLogo: { width: 84, height: 84, borderRadius: radius.xl, marginBottom: spacing.sm },
  aboutProductName: { ...type.title, color: colors.ink, textAlign: 'center' },
  aboutVersion: { ...type.small, color: colors.muted, textAlign: 'center' },
  resetArea: { marginTop: spacing.xxxl },
  resetGap: { height: spacing.sm },
  languageBackdrop: { flex: 1, backgroundColor: colors.modalBackdrop, justifyContent: 'flex-end' },
  languageDialog: {
    paddingHorizontal: spacing.lg,
    paddingTop: 0,
    gap: spacing.md,
  },
  languageHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingLeft: spacing.xs },
  languageTitle: { ...type.heading, fontSize: 18, color: colors.ink, fontWeight: '700' },
  languageList: { paddingBottom: spacing.md },
  terminalCard: {
    borderRadius: radius.xl,
    backgroundColor: colors.codeSurface ?? colors.background,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    overflow: 'hidden',
  },
  terminalScroll: { maxHeight: 320 },
  terminalScrollContent: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm, gap: 4 },
  terminalLine: { fontFamily: monoFontFamily, fontSize: 12, lineHeight: 18 },
  terminalEmpty: { height: 160, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.lg },
  terminalEmptyText: { fontFamily: monoFontFamily, fontSize: 12, lineHeight: 18, color: colors.muted, textAlign: 'center' },
  })
}
