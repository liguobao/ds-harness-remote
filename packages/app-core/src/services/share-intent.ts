import { DeviceEventEmitter, NativeModules, Platform } from 'react-native'
import {
  clearPendingInboundShare,
  getPendingInboundShare,
  setPendingInboundShare,
  type InboundShareItem,
  type InboundSharePayload,
} from './inbound-share'

interface NativeShareItem {
  uri?: string
  mimeType?: string
  name?: string
  size?: number
}

interface NativeSharePayload {
  id?: string
  texts?: string[]
  items?: NativeShareItem[]
}

interface DshShareIntentModule {
  getInitialShare?: () => Promise<NativeSharePayload | null | undefined>
  releaseInboundShareFiles?: (uris: string[]) => Promise<unknown>
}

function nativeModule(): DshShareIntentModule | undefined {
  if (Platform.OS !== 'android') return undefined
  return NativeModules.DshShareIntent as DshShareIntentModule | undefined
}

function coercePositiveSize(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

function coercePayload(raw: NativeSharePayload | null | undefined): InboundSharePayload | undefined {
  if (raw === null || raw === undefined) return undefined
  const id = typeof raw.id === 'string' && raw.id.trim().length > 0 ? raw.id.trim() : undefined
  if (id === undefined) return undefined
  const texts = Array.isArray(raw.texts)
    ? raw.texts.filter((text): text is string => typeof text === 'string').map(text => text.trim()).filter(text => text.length > 0)
    : []
  const items: InboundShareItem[] = []
  if (Array.isArray(raw.items)) {
    for (const item of raw.items) {
      if (item === null || typeof item !== 'object') continue
      if (typeof item.uri !== 'string' || item.uri.trim().length === 0) continue
      const size = coercePositiveSize(item.size)
      items.push({
        uri: item.uri,
        ...(typeof item.mimeType === 'string' && item.mimeType.trim().length > 0 ? { mimeType: item.mimeType } : {}),
        ...(typeof item.name === 'string' && item.name.trim().length > 0 ? { name: item.name } : {}),
        ...(size !== undefined ? { size } : {}),
      })
    }
  }
  if (texts.length === 0 && items.length === 0) return undefined
  return { id, texts, items }
}

/** Release only the cancelled payload; consumed shares may still be in a composer. */
export function cancelPendingInboundShare(): void {
  const uris = getPendingInboundShare()?.items.map(item => item.uri) ?? []
  clearPendingInboundShare()
  if (uris.length === 0) return
  void nativeModule()?.releaseInboundShareFiles?.(uris).catch(() => undefined)
}

/** Start listening for Android system shares. No-op on iOS / missing native module. */
export function startShareIntentListener(): () => void {
  if (Platform.OS !== 'android') return () => undefined
  const module = nativeModule()
  if (module?.getInitialShare === undefined) return () => undefined

  let active = true
  void module.getInitialShare().then(raw => {
    if (!active) return
    const payload = coercePayload(raw)
    if (payload !== undefined) setPendingInboundShare(payload)
  }).catch(() => undefined)

  const subscription = DeviceEventEmitter.addListener('onShareIntent', (raw: NativeSharePayload) => {
    const payload = coercePayload(raw)
    if (payload !== undefined) setPendingInboundShare(payload)
  })

  return () => {
    active = false
    subscription.remove()
  }
}
