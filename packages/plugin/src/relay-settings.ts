import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { relayConfig, reserveRelay, type RelayConfig } from './independent-relay.js'
import { atomicWritePrivate } from './server-credentials.js'

const update = z.union([
  z.object({ enabled: z.literal(false) }).strict(),
  z.object({ enabled: z.literal(true), endpoint: z.string().trim().min(1).max(128), secret: z.string().max(128) }).strict(),
])

// Files live alongside Host credentials. Never publish the secret in a profile,
// a settings snapshot or a status stream.
export class HostRelaySettings {
  constructor(private directory: string, private origin: string, private deviceId: string) {}

  async current(): Promise<RelayConfig | undefined> {
    if (!this.directory) return relayConfig()
    try {
      const record = JSON.parse(await readFile(join(this.directory, 'host-relay.json'), 'utf8'))
      if (record.serverUrl !== this.origin || record.deviceId !== this.deviceId || record.enabled !== true
        || typeof record.endpoint !== 'string' || typeof record.secret !== 'string') return undefined
      return relayConfig({ DSH_RELAY_ENDPOINT: record.endpoint, DSH_RELAY_SECRET: record.secret })
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? relayConfig() : undefined
    }
  }

  async test(input: unknown): Promise<boolean> {
    const parsed = update.safeParse(input)
    if (!parsed.success || !parsed.data.enabled) return false
    const { endpoint, secret } = parsed.data
    const saved = secret ? undefined : await this.current()
    const config = relayConfig({ DSH_RELAY_ENDPOINT: endpoint, DSH_RELAY_SECRET: secret || saved?.secret })
    if (!config || (saved && saved.endpoint !== config.endpoint)) return false
    return !!await reserveRelay(config, randomUUID(), randomUUID(), randomUUID(), true)
  }

  async settings(input?: unknown): Promise<{ endpoint: string | null }> {
    if (input === undefined) return { endpoint: (await this.current())?.endpoint ?? null }
    const parsed = update.safeParse(input)
    if (!parsed.success || !this.directory || !this.origin) throw new Error('Invalid Relay settings')
    const data = parsed.data
    const config = data.enabled ? relayConfig({ DSH_RELAY_ENDPOINT: data.endpoint, DSH_RELAY_SECRET: data.secret }) : undefined
    if (data.enabled && !config) throw new Error('Invalid Relay settings')
    // An explicit off record overrides environment defaults without retaining a secret.
    await atomicWritePrivate(join(this.directory, 'host-relay.json'), JSON.stringify({
      serverUrl: this.origin, deviceId: this.deviceId, enabled: data.enabled, ...config,
    }))
    return { endpoint: config?.endpoint ?? null }
  }
}
