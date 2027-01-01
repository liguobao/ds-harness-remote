import { useCallback, useEffect, useRef, useState } from 'react'
import {
  object,
  type BotObject,
  type BotRemoteClient,
} from '../../../services/bot-catalog'
import {
  loadPluginInventory,
  setPluginEnabled,
  type PluginBundleView,
} from '../../../services/plugin-inventory'
import type { DsBotSettingsTab } from './model'

export function useDsBotPluginStatus(
  connected: boolean,
  refresh: (force?: boolean) => Promise<void>,
) {
  const [dsBotBundle, setDsBotBundle] = useState<PluginBundleView | null>(null)
  const [checkingPlugin, setCheckingPlugin] = useState(false)
  const [enablingPlugin, setEnablingPlugin] = useState(false)
  const mountedRef = useRef(true)
  const pluginCheckGenRef = useRef(0)
  const enablingPluginRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      pluginCheckGenRef.current += 1
    }
  }, [])

  const checkDsBotPluginStatus = useCallback(async () => {
    const gen = ++pluginCheckGenRef.current
    if (!connected) {
      if (mountedRef.current) {
        setDsBotBundle(null)
        setCheckingPlugin(false)
      }
      return
    }
    if (mountedRef.current) setCheckingPlugin(true)
    try {
      const inv = await loadPluginInventory()
      if (!mountedRef.current || pluginCheckGenRef.current !== gen) return
      const found = inv.bundles.find(b => b.name === 'ds-bot') ?? null
      setDsBotBundle(found)
    } catch {
      // Ignore inventory check error; fall back to bot state
    } finally {
      if (mountedRef.current && pluginCheckGenRef.current === gen) {
        setCheckingPlugin(false)
      }
    }
  }, [connected])

  const handleRetryAll = useCallback(async () => {
    await Promise.all([checkDsBotPluginStatus(), refresh(true)])
  }, [checkDsBotPluginStatus, refresh])

  const handleEnableDsBot = useCallback(async () => {
    if (!dsBotBundle || enablingPluginRef.current) return
    enablingPluginRef.current = true
    if (mountedRef.current) setEnablingPlugin(true)
    try {
      await setPluginEnabled('bundle', dsBotBundle.name, true)
      if (mountedRef.current) await handleRetryAll()
    } catch {
      // Handled via refresh/inventory state
    } finally {
      enablingPluginRef.current = false
      if (mountedRef.current) setEnablingPlugin(false)
    }
  }, [dsBotBundle, handleRetryAll])

  return {
    dsBotBundle,
    checkingPlugin,
    enablingPlugin,
    checkDsBotPluginStatus,
    handleRetryAll,
    handleEnableDsBot,
  }
}

export function useUsageScanPolling(input: {
  visible: boolean
  active: boolean
  subpage: DsBotSettingsTab | null
  scanning: boolean
  clientInstance: BotRemoteClient | undefined
  usageLoading: boolean
  setUsageValue: (value: BotObject) => void
}): void {
  const { visible, active, subpage, scanning, clientInstance, usageLoading, setUsageValue } = input
  const pollGenRef = useRef(0)

  useEffect(() => {
    if (!visible || !active || subpage !== 'usage' || !scanning || !clientInstance || usageLoading) return
    const gen = ++pollGenRef.current
    const control = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const scheduleTick = () => {
      if (control.signal.aborted || pollGenRef.current !== gen) return
      timer = setTimeout(() => {
        if (control.signal.aborted || pollGenRef.current !== gen) return
        void clientInstance
          .call('usage', { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }, control.signal)
          .then(res => {
            if (!control.signal.aborted && pollGenRef.current === gen) {
              setUsageValue(object(res))
              scheduleTick()
            }
          })
          .catch(() => {
            if (!control.signal.aborted && pollGenRef.current === gen) scheduleTick()
          })
      }, 2_000)
    }
    scheduleTick()
    return () => {
      pollGenRef.current += 1
      control.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [visible, active, subpage, scanning, clientInstance, usageLoading, setUsageValue])
}
