const WIRE_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

/** Reject duplicate keys before callers use parsed wire values. */
export function parseWireJson(input: string | Uint8Array): unknown {
  try {
    const text = typeof input === 'string' ? input : WIRE_UTF8_DECODER.decode(input)
    const value: unknown = JSON.parse(text)
    const len = text.length
    const keyBuf: string[] = []
    const frameStarts: number[] = []
    const frameSets: Array<Set<string> | undefined> = []
    let depth = 0
    let keyTop = 0
    let nextEsc = -2
    for (let index = 0; index < len; index += 1) {
      const code = text.charCodeAt(index)
      if (code === 123) { // '{'
        frameStarts[depth] = keyTop
        frameSets[depth] = undefined
        depth += 1
      } else if (code === 91) { // '['
        frameStarts[depth] = -1
        frameSets[depth] = undefined
        depth += 1
      } else if (code === 125 || code === 93) { // '}' or ']'
        depth -= 1
        const fs = frameStarts[depth]!
        if (fs >= 0) keyTop = fs
      } else if (code === 34) { // '"'
        const start = index
        let hasEscape = false
        const shortLimit = index + 48 < len ? index + 48 : len
        let closed = false
        for (index += 1; index < shortLimit; index += 1) {
          const c = text.charCodeAt(index)
          if (c === 92) {
            hasEscape = true
            index += 1
          } else if (c === 34) {
            closed = true
            break
          }
        }
        if (!closed) {
          if (nextEsc === -2) nextEsc = text.indexOf('\\', index)
          let pos = index
          while (true) {
            const quote = text.indexOf('"', pos)
            if (nextEsc !== -1 && nextEsc < pos) nextEsc = text.indexOf('\\', pos)
            if (nextEsc === -1 || nextEsc > quote) {
              index = quote
              break
            }
            hasEscape = true
            pos = nextEsc + 2
          }
        }
        let next = index + 1
        if (next < len) {
          let ws = text.charCodeAt(next)
          if (ws === 32 || ws === 9 || ws === 10 || ws === 13) {
            next += 1
            while (next < len) {
              ws = text.charCodeAt(next)
              if (ws !== 32 && ws !== 9 && ws !== 10 && ws !== 13) break
              next += 1
            }
          }
          if (next < len && ws === 58) { // ':'
            const d = depth - 1
            const key: string = hasEscape
              ? JSON.parse(text.slice(start, index + 1))
              : text.slice(start + 1, index)
            const fStart = frameStarts[d]!
            let set = frameSets[d]
            if (set !== undefined) {
              if (set.has(key)) throw new Error('Duplicate JSON field.')
              set.add(key)
            } else {
              for (let k = fStart; k < keyTop; k += 1) {
                if (keyBuf[k] === key) throw new Error('Duplicate JSON field.')
              }
              keyBuf[keyTop++] = key
              if (keyTop - fStart >= 12) {
                set = new Set()
                for (let k = fStart; k < keyTop; k += 1) set.add(keyBuf[k]!)
                frameSets[d] = set
              }
            }
          }
        }
      }
    }
    return value
  } catch {
    // Parser errors can contain credentials or business content.
    throw new Error('Invalid wire JSON.')
  }
}
