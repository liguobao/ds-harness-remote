import { requireOptionalNativeModule } from 'expo'

export const nativeHeif = requireOptionalNativeModule<{
  dimensions(bytes: Uint8Array): number[]
  thumbnail(bytes: Uint8Array, mime: string): Promise<string>
}>('RemoteHeif')
