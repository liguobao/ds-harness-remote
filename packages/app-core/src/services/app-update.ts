import { useCallback, useEffect, useRef, useState } from 'react'
import * as Application from 'expo-application'
import { File, Paths } from 'expo-file-system'
import { getContentUriAsync } from 'expo-file-system/legacy'
import * as IntentLauncher from 'expo-intent-launcher'
import { Linking, Platform } from 'react-native'
import { Alert } from '../ui/alert'
import { strings as zhCN } from '../locales/i18n'

export const updateUrl = 'https://github.com/liguobao/ds-harness-remote/releases/latest'
const testFlightUrl = 'https://testflight.apple.com/join/aSkJfmUJ'
const releaseApiUrl = 'https://api.github.com/repos/liguobao/ds-harness-remote/releases/latest'

type UpdatePhase = 'idle' | 'checking' | 'downloading'

let cachedLatestVersion: string | null = null
let startupUpdateChecked = false

export function useStartupUpdateCheck(enabled = true) {
  const { checkForUpdates } = useUpdateCheck()
  useEffect(() => {
    if (!enabled || startupUpdateChecked) return
    startupUpdateChecked = true
    void checkForUpdates({ silent: true })
  }, [enabled, checkForUpdates])
}

export function useUpdateCheck() {
  const [phase, setPhase] = useState<UpdatePhase>('idle')
  const phaseRef = useRef<UpdatePhase>('idle')
  const [progress, setProgress] = useState<number | null>(null)
  const [latestVersion, setLatestVersion] = useState<string | null>(() => cachedLatestVersion)
  const appVersion = Application.nativeApplicationVersion ?? ''

  const updatePhase = useCallback((next: UpdatePhase) => {
    phaseRef.current = next
    setPhase(next)
  }, [])

  const downloadAndInstall = useCallback(async (url: string) => {
    updatePhase('downloading')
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
      updatePhase('idle')
      setProgress(null)
    }
  }, [updatePhase])

  const checkForUpdates = useCallback(async (options?: { silent?: boolean }) => {
    if (phaseRef.current !== 'idle') return
    const silent = options?.silent === true
    if (!silent) updatePhase('checking')
    try {
      if (Platform.OS === 'ios') {
        if (silent) return
        await Linking.openURL(testFlightUrl)
        updatePhase('idle')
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
      if (!silent) updatePhase('idle')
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
        updatePhase('idle')
        Alert.alert(zhCN.settings.checkFailedTitle, zhCN.settings.checkFailedBody)
      }
    }
  }, [appVersion, downloadAndInstall, updatePhase])

  return { phase, progress, latestVersion, checkForUpdates }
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
