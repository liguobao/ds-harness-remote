import { Linking } from 'react-native'
import { Alert } from '../ui/alert'
import { useAppStore } from '../state/store'
import { serverSession } from './server-session'
import { strings as zhCN } from '../locales/i18n'

/** Default DSH Remote Server; a build can override it via EXPO_PUBLIC_DSH_REMOTE_SERVER. */
export const DEFAULT_SERVER_URL = 'https://dsh.r2049.cn'

export async function openSettingsUrl(url: string) {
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
    await openSettingsUrl(`${config?.baseUrl ?? DEFAULT_SERVER_URL}/pricing`)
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
