import { createContext, useContext, useMemo } from 'react'
import { createStore } from 'zustand'
import type { StackEntry } from '../../app/use-navigation-stack'
import type { AccountMembership } from '../../services/api'
import { object, objects, type BotObject, type BotRemoteClient } from '../../services/bot-catalog'
import type { DeviceIdentity } from '../../types'
import type { DsBotSettingsGroup, DsBotSettingsTab } from '../bot/ds-bot-settings-screen'

// An inactive layer can finish its read. Re-entering a failed page retries it.
function createSettingsRead<T>() {
  const store = createStore<{ value: T | null | undefined; loading: boolean }>(() => ({
    value: undefined, loading: false,
  }))
  return {
    ...store,
    async load(read: () => Promise<T | undefined>, refresh = false) {
      const { loading, value } = store.getState()
      if (loading || (!refresh && value != null)) return
      store.setState({ loading: true })
      try {
        store.setState({ value: (await read()) ?? null, loading: false })
      } catch {
        store.setState({ value: null, loading: false })
      }
    },
  }
}

function createMembershipReads() {
  const entries = new WeakMap<DeviceIdentity, { scope: string; read: ReturnType<typeof createSettingsRead<AccountMembership>> }>()
  return (identity: DeviceIdentity, baseUrl: string, account: string) => {
    const scope = JSON.stringify([baseUrl, account])
    const entry = entries.get(identity)
    if (entry?.scope === scope) return entry.read
    const read = createSettingsRead<AccountMembership>()
    entries.set(identity, { scope, read })
    return read
  }
}

type BotReader = Pick<BotRemoteClient, 'call'>

function botDetails(client?: BotReader) {
  const providers = createSettingsRead<BotObject[]>()
  const localAgents = createSettingsRead<BotObject>()
  const usage = createSettingsRead<BotObject>()
  return {
    providers, localAgents, usage,
    load(group: DsBotSettingsGroup | null, tab: DsBotSettingsTab | null, force = false) {
      if (!client) return
      // Only the usage summary at the root needs data outside BotState.
      if (tab === 'models' || (tab === null && group === 'basics')) {
        void providers.load(async () => objects(object(await client.call('providers')).providers), force)
      }
      if (tab === 'local-agents' || (tab === null && group === 'basics')) {
        void localAgents.load(async () => object(await client.call('local-agents')), force)
      }
      if (tab === 'usage' || (tab === null && (group === null || group === 'tasks'))) {
        void usage.load(async () => object(await client.call('usage', {
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        })), force)
      }
    },
  }
}

function createBotReads() {
  const entries = new WeakMap<BotReader, ReturnType<typeof botDetails>>()
  const disconnected = botDetails()
  return (client?: BotReader) => {
    if (!client) return disconnected
    const existing = entries.get(client)
    if (existing) return existing
    const reads = botDetails(client)
    entries.set(client, reads)
    return reads
  }
}

export function useSettingsReadsForStack(stack: readonly StackEntry[]) {
  const settingsId = stack.find(item => item.route.name === 'settings')?.id
  const botsId = stack.find(item => item.route.name === 'settings' && item.route.page === 'bots')?.id
  const membership = useMemo(createMembershipReads, [settingsId])
  const bots = useMemo(createBotReads, [botsId])
  return useMemo(() => ({ membership, bots }), [membership, bots])
}

export const SettingsReadsContext = createContext<ReturnType<typeof useSettingsReadsForStack> | undefined>(undefined)

export function useSettingsReads() {
  const shared = useContext(SettingsReadsContext)
  return useMemo(() => shared ?? { membership: createMembershipReads(), bots: createBotReads() }, [shared])
}
