import type { AdmissionTokenStore } from '@ds-harness-remote/client-core'
import * as SecureStore from 'expo-secure-store'
import { Platform } from 'react-native'

/** Shared by every mobile secret slot; keys are never readable after the device is locked. */
export const secureStoreOptions: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
}

/**
 * Resolve the encrypted bearer store at dial time. A platform without available
 * SecureStore gets no store at all, so admission advertises canRemember=false
 * and never falls back to plaintext preferences.
 */
export async function resolveAdmissionTokenStore(): Promise<AdmissionTokenStore | undefined> {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return undefined
  try {
    if (typeof SecureStore.isAvailableAsync !== 'function' || !(await SecureStore.isAvailableAsync())) return undefined
  } catch {
    return undefined
  }
  return {
    async get(key) {
      return (await SecureStore.getItemAsync(key, secureStoreOptions)) ?? undefined
    },
    async set(key, token) {
      await SecureStore.setItemAsync(key, token, secureStoreOptions)
    },
    async delete(key) {
      await SecureStore.deleteItemAsync(key, secureStoreOptions)
    },
  }
}
