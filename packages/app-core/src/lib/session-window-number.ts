import type { RemoteSession } from '../types'

// Start-of-title only. The final boundary rejects a further numeric or
// alphanumeric token (for example 2026.12.20 or 1.2.3), so a date later in
// a title cannot be mistaken for a window number.
const WINDOW_NUMBER_PREFIX = /^(\d+)\.(\d+)([A-Za-z]+)?(?![A-Za-z0-9.])/

interface SessionWindowNumber {
  major: bigint
  minor: bigint
  suffix: string
}

function parseSessionWindowNumber(title: string | undefined): SessionWindowNumber | null {
  if (typeof title !== 'string') return null
  const match = WINDOW_NUMBER_PREFIX.exec(title.trim())
  if (match === null) return null
  const major = match[1]
  const minor = match[2]
  if (major === undefined || minor === undefined) return null
  return {
    major: BigInt(major),
    minor: BigInt(minor),
    suffix: (match[3] ?? '').toLowerCase(),
  }
}

/**
 * Sort numbered session titles numerically first (0.1, 0.2, 1.1, 1.3, 1.3b,
 * 1.10), then unnumbered titles in their original relative order. Equal keys
 * also keep their original relative order.
 */
export function compareSessionsByWindowNumber(left: RemoteSession, right: RemoteSession): number {
  const a = parseSessionWindowNumber(left.title)
  const b = parseSessionWindowNumber(right.title)
  if (a === null) return b === null ? 0 : 1
  if (b === null) return -1
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.suffix === b.suffix) return 0
  return a.suffix < b.suffix ? -1 : 1
}
