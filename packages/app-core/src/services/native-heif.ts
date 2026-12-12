// Metro selects native-heif.ios.ts on iOS. Other platforms lack the header probe.
export const nativeHeif: {
  dimensions(bytes: Uint8Array): number[]
  thumbnail(bytes: Uint8Array, mime: string): Promise<string>
} | null = null
