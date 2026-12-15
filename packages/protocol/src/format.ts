/**
 * Format a workspace transfer limit for user-facing error messages.
 * Kept in its own module so browser bundles can import it without pulling the
 * whole protocol barrel.
 */
export function formatWorkspaceUploadBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes >= 1024 ** 3) {
    const gib = bytes / 1024 ** 3
    return `${gib.toFixed(2).replace(/\.?0+$/, '')} GiB`
  }
  if (bytes >= 1024 ** 2) {
    const mib = bytes / 1024 ** 2
    return `${mib.toFixed(2).replace(/\.?0+$/, '')} MiB`
  }
  if (bytes >= 1024) {
    const kib = bytes / 1024
    return `${kib.toFixed(1).replace(/\.?0+$/, '')} KiB`
  }
  return `${Math.floor(bytes)} B`
}
