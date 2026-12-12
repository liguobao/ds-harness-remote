import { requireOptionalNativeModule } from 'expo'

export const nativeHeif = requireOptionalNativeModule<{ dimensions(bytes: Uint8Array): number[] }>('RemoteHeif')
