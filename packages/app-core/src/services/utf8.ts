export function decodeUtf8Bytes(bytes: Uint8Array): string | undefined {
  if (typeof TextDecoder !== 'undefined') {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      return undefined
    }
  }

  let result = ''
  let index = 0
  while (index < bytes.length) {
    const byte = bytes[index]!
    let codePoint: number
    let trailing: number
    let minCodePoint: number

    if (byte < 0x80) {
      codePoint = byte
      trailing = 0
      minCodePoint = 0
    } else if (byte >= 0xc2 && byte <= 0xdf) {
      codePoint = byte & 0x1f
      trailing = 1
      minCodePoint = 0x80
    } else if (byte >= 0xe0 && byte <= 0xef) {
      codePoint = byte & 0x0f
      trailing = 2
      minCodePoint = 0x800
    } else if (byte >= 0xf0 && byte <= 0xf4) {
      codePoint = byte & 0x07
      trailing = 3
      minCodePoint = 0x10000
    } else {
      return undefined
    }

    if (index + trailing >= bytes.length) return undefined

    for (let offset = 1; offset <= trailing; offset += 1) {
      const continuation = bytes[index + offset]!
      if ((continuation & 0xc0) !== 0x80) return undefined
      codePoint = (codePoint << 6) | (continuation & 0x3f)
    }

    // Overlong or surrogate or above maximum Unicode
    if (codePoint < minCodePoint || (codePoint >= 0xd800 && codePoint <= 0xdfff) || codePoint > 0x10ffff) {
      return undefined
    }

    result += String.fromCodePoint(codePoint)
    index += trailing + 1
  }
  return result
}
