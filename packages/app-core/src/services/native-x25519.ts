import { requireOptionalNativeModule } from 'expo'
import { fromBase64Url, toBase64Url, type NoiseIkSessionOptions } from '@ds-harness-remote/crypto'

type Derive = NonNullable<NoiseIkSessionOptions['x25519']>
type Provider = { derive: Derive }

// RFC 7748 section 6.1. Check the actual JS/native byte-array boundary once.
export function checkedX25519(provider: Provider | null): Derive | undefined {
  if (!provider) return undefined
  try {
    const result = provider.derive(
      fromBase64Url('dwdtCnMYpX08FsFyUbJmRd9ML4frwJkqsXf7pR25LCo'),
      fromBase64Url('3p7bfXt9wbTTW2HC7OQ1Nz-DQ8hbeGdNrfx-FG-IK08'),
    )
    if (!(result instanceof Uint8Array) || toBase64Url(result) !== 'Sl2dW6TOLeFyjjv0gDUPJeB-IclH0Z4zdvCbPB4WF0I') return undefined
    return provider.derive.bind(provider)
  } catch { return undefined }
}

let cached: Derive | null | undefined
export function nativeX25519(): Derive | undefined {
  if (cached === undefined) cached = checkedX25519(requireOptionalNativeModule<Provider>('RemoteX25519')) ?? null
  return cached ?? undefined
}
