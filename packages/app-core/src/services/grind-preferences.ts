// The WebView is untrusted. Accept only Grind's board preferences, never a
// caller-supplied storage key or arbitrary document state.
export function parseGrindPreferences(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { font, size, voice, trying, sound, read, effort } = value as Record<string, unknown>
  if (typeof font !== 'string' || !/^[\p{L}\p{N} ._-]{1,60}$/u.test(font)
    || (size !== 'small' && size !== 'medium' && size !== 'large')
    || typeof voice !== 'string' || voice.length > 160
    || (voice !== '' && !/^(?:system:[^\r\n]+|sapi:[^\r\n]+|deepseek:(?:stella|tide)|gptsovits:[\w.-]+|openai:[\w.-]+:[\w.-]+)$/.test(voice))
    || (trying !== 'ask' && trying !== 'try' && trying !== 'listen')
    || typeof sound !== 'boolean' || typeof read !== 'boolean'
    || typeof effort !== 'string' || effort.length > 100) return null
  return { font, size, voice, trying, sound, read, effort }
}
