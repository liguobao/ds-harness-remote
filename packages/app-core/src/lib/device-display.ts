import { Laptop, Monitor, Server, type LucideIcon } from 'lucide-react-native'
import type { RemoteDevice } from '../types'

const platformNames: Record<string, string> = {
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux',
  android: 'Android',
}

/** Human-readable OS name for a Host's `platform` field. */
export function platformName(platform: string): string {
  return platformNames[platform] ?? platform
}

/** Line icon that matches the Host's operating system. */
export function platformIcon(platform: string): LucideIcon {
  if (platform === 'win32') return Monitor
  if (platform === 'linux') return Server
  return Laptop
}

/** Two-line list subtitle: OS plus the installed Harness version. */
export function deviceVersionSubtitle(device: RemoteDevice): string {
  return [
    platformName(device.platform),
    device.harnessVersion ? `Harness ${device.harnessVersion}` : undefined,
  ].filter(Boolean).join(' · ')
}

/** Host name shown beside an account or a web-console link. */
export function serverHostLabel(baseUrl?: string): string {
  if (!baseUrl) return ''
  try {
    return new URL(baseUrl).host
  } catch {
    return baseUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '')
  }
}
