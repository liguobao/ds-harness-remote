import { useEffect, useState } from 'react'
import { browseScope } from '../../services/browse-memory'
import { requireProxy, useAppStore } from '../../state/store'
import { normalizeSearchQuery } from '../chat/chat-search'

type SearchResult = Awaited<ReturnType<ReturnType<typeof requireProxy>['searchSessionBodies']>>

export function useBodySearch(text: string, hostScope: string, deviceId: string | undefined, connected: boolean) {
  const query = normalizeSearchQuery(text.replace(/\0/gu, ''))
  const [response, setResponse] = useState<{
    query: string
    hostScope: string
    deviceId: string
    result?: SearchResult
  }>()

  useEffect(() => {
    setResponse(undefined)
    if (!connected || !query || deviceId === undefined) return
    const controller = new AbortController()
    const search = async () => {
      const current = useAppStore.getState()
      if (current.selectedDevice?.deviceId !== deviceId || browseScope(current) !== hostScope) return
      try {
        const proxy = requireProxy()
        const result = await proxy.searchSessionBodies(query, controller.signal)
        if (!controller.signal.aborted && requireProxy() === proxy) setResponse({ query, hostScope, deviceId, result })
      } catch {
        if (!controller.signal.aborted) setResponse({ query, hostScope, deviceId })
      }
    }
    const timer = setTimeout(() => { void search() }, 250)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [connected, deviceId, hostScope, query])

  const current = connected && response?.query === query && response.hostScope === hostScope
    && response.deviceId === deviceId ? response : undefined
  return { query, result: current?.result, pending: connected && deviceId !== undefined && current === undefined }
}
