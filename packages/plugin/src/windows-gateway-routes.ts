import { execFile } from 'node:child_process'
import { isIPv4 } from 'node:net'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * Parse active IPv4 default-gateway interface addresses from Windows `route print -4`.
 *
 * Active IPv4 rows always consist of 5 ASCII whitespace-separated columns
 * (`0.0.0.0 0.0.0.0 <gateway> <interface> <metric>`), making parsing independent
 * of Windows display language and console codepage. On-link TUN routes, loopback,
 * APIPA, RFC 2544 benchmark addresses, CGNAT, and Persistent Routes are excluded.
 */
export function parseWindowsIpv4DefaultGatewayInterfaces(output: string): string[] {
  const routes = new Map<string, number>()
  let seenActiveRouteRow = false
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    if (/^={5,}$/.test(line)) {
      if (seenActiveRouteRow) break
      continue
    }
    const parts = line.split(/\s+/)
    if (parts.length >= 4 && isIPv4(parts[0]!) && isIPv4(parts[1]!)) {
      seenActiveRouteRow = true
    }
    if (parts.length !== 5 || parts[0] !== '0.0.0.0' || parts[1] !== '0.0.0.0') continue
    const gateway = parts[2]!
    const iface = parts[3]!
    const metricText = parts[4]!
    if (!/^\d+$/.test(metricText)) continue
    if (!isUsableRouteIpv4(gateway) || !isUsableRouteIpv4(iface) || isCgnatIpv4(iface) || gateway === iface) continue
    const metric = Number(metricText)
    if (!Number.isSafeInteger(metric)) continue
    const existing = routes.get(iface)
    if (existing === undefined || metric < existing) routes.set(iface, metric)
  }
  return [...routes.entries()]
    .sort((left, right) => left[1] - right[1] || left[0].localeCompare(right[0], 'en', { numeric: true }))
    .map(([ip]) => ip)
}

export async function probeWindowsGatewayHostIpv4Candidates(
  timeoutMs = 500,
): Promise<{ candidates: string[]; ok: boolean }> {
  if (process.platform !== 'win32') return { candidates: [], ok: true }
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const routeBinary = `${systemRoot.replace(/[\\/]+$/, '')}\\System32\\route.exe`
  try {
    const { stdout } = await execFileAsync(routeBinary, ['print', '-4'], {
      timeout: timeoutMs,
      maxBuffer: 65_536,
      windowsHide: true,
    })
    return { candidates: parseWindowsIpv4DefaultGatewayInterfaces(stdout), ok: true }
  } catch {
    return { candidates: [], ok: false }
  }
}

function parseIpv4Octets(ip: string): number[] | undefined {
  if (!isIPv4(ip)) return undefined
  return ip.split('.').map(Number)
}

function isUsableRouteIpv4(ip: string): boolean {
  const parts = parseIpv4Octets(ip)
  if (parts === undefined) return false
  if (parts[0] === 0 || parts[0] === 127 || parts[0] >= 224) return false
  if (parts[0] === 169 && parts[1] === 254) return false
  if (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) return false
  return true
}

function isCgnatIpv4(ip: string): boolean {
  const parts = parseIpv4Octets(ip)
  return parts !== undefined && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127
}
