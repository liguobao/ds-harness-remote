// Hermes can exhaust its regex stack on multi-megabyte image payloads.
// Find only the first non-alphabet character, then check the padding directly.
export function isImageBase64(value: string): boolean {
  if (value.length < 4 || value.length % 4 !== 0) return false
  const end = value.search(/[^A-Za-z0-9+/]/u)
  return end === -1
    || (end === value.length - 1 && value.endsWith('='))
    || (end === value.length - 2 && value.endsWith('=='))
}

export function isInlineImageUrl(value: string, mediaTypes: ReadonlySet<string>): boolean {
  for (const mediaType of mediaTypes) {
    const prefix = `data:${mediaType};base64,`
    if (value.startsWith(prefix)) return isImageBase64(value.slice(prefix.length))
  }
  return false
}
