const MAX_ESTIMATE_DEPTH = 32
const MAX_ESTIMATE_NODES = 4096

/**
 * Conservative upper bound on the UTF-8 byte length of `JSON.stringify(value)`
 * for plain JSON values (primitives, arrays, and plain/null-prototype objects).
 * Returns `false` only when the serialized plain JSON bytes are guaranteed to
 * fit within `limitBytes`; returns `true` for non-plain objects (boxed
 * primitives, class instances, `toJSON` objects), large/deep/cyclic inputs, so
 * callers fall back to exact `encodeMessage()` sizing.
 */
export function mayExceedJsonUtf8Limit(value: unknown, limitBytes: number): boolean {
  if (limitBytes <= 0) return true
  let total = 0
  let nodes = 0

  const visit = (node: unknown, depth: number): boolean => {
    if (depth > MAX_ESTIMATE_DEPTH) return true
    nodes += 1
    if (nodes > MAX_ESTIMATE_NODES) return true

    if (node === null || node === undefined) {
      total += 4
      return total > limitBytes
    }
    const kind = typeof node
    if (kind === 'string') {
      // Worst-case JSON escape is `\uXXXX` (6 ASCII bytes per UTF-16 code unit).
      total += (node as string).length * 6 + 2
      return total > limitBytes
    }
    if (kind === 'number') {
      total += 32
      return total > limitBytes
    }
    if (kind === 'boolean') {
      total += 5
      return total > limitBytes
    }
    if (kind !== 'object') return true

    const obj = node as Record<string, unknown>
    if (typeof obj.toJSON === 'function') return true

    if (Array.isArray(obj)) {
      total += 2
      if (total > limitBytes) return true
      for (let i = 0; i < obj.length; i += 1) {
        if (i > 0) total += 1
        if (visit(obj[i], depth + 1)) return true
      }
      return false
    }

    const proto: unknown = Object.getPrototypeOf(obj)
    if (proto !== Object.prototype && proto !== null) return true

    const keys = Object.keys(obj)
    total += 2
    if (total > limitBytes) return true
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!
      // `,"key":` with worst-case key escaping.
      total += key.length * 6 + 4
      if (total > limitBytes) return true
      if (visit(obj[key], depth + 1)) return true
    }
    return false
  }

  return visit(value, 0)
}
