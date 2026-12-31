import { useCallback, useRef, useState } from 'react'
import { Keyboard } from 'react-native'
import { isSameAppRoute, type AppRoute, type SettingsSectionId } from '../lib/navigation'
import type { WorkspacePluginId } from '../plugins/types'
import { dismissClosingSheets } from '../ui/sheet'

export interface StackEntry {
  id: number
  route: AppRoute
}

export interface ExitingLayer {
  id: number
  route: AppRoute
  index: number
}

export interface NavigationState {
  stack: StackEntry[]
  exiting?: ExitingLayer
}

export function useNavigationStack() {
  const nextRouteId = useRef(1)
  const [navState, setNavState] = useState<NavigationState>(() => ({
    stack: [{ id: 0, route: { name: 'server' } }],
  }))
  const { stack, exiting: exitingLayer } = navState
  const routes = stack.map(entry => entry.route)
  const route = routes[routes.length - 1]!
  const routeRef = useRef(route)
  routeRef.current = route
  const stackLengthRef = useRef(stack.length)
  stackLengthRef.current = stack.length

  const push = useCallback((next: AppRoute) => {
    Keyboard.dismiss()
    dismissClosingSheets()
    const entry: StackEntry = { id: nextRouteId.current++, route: next }
    setNavState(current => {
      const top = current.stack[current.stack.length - 1]
      if (top !== undefined && isSameAppRoute(top.route, next)) return current
      return {
        stack: [...current.stack, entry],
        exiting: undefined,
      }
    })
  }, [])

  const replace = useCallback((next: AppRoute) => {
    Keyboard.dismiss()
    dismissClosingSheets()
    const freshId = nextRouteId.current++
    setNavState(current => {
      const top = current.stack[current.stack.length - 1]
      const id = top !== undefined && top.route.name === next.name ? top.id : freshId
      return {
        stack: [...current.stack.slice(0, -1), { id, route: next }],
        exiting: undefined,
      }
    })
  }, [])

  const pop = useCallback(() => {
    Keyboard.dismiss()
    setNavState(current => {
      if (current.stack.length <= 1) return current
      const poppedIndex = current.stack.length - 1
      const popped = current.stack[poppedIndex]!
      const nextStack = current.stack.slice(0, -1)
      if (popped.route.name === 'connecting') {
        return { stack: nextStack, exiting: undefined }
      }
      return {
        stack: nextStack,
        exiting: { id: popped.id, route: popped.route, index: poppedIndex },
      }
    })
  }, [])

  const popEntryImmediate = useCallback((id: number) => {
    Keyboard.dismiss()
    setNavState(current => {
      if (current.stack.length <= 1) return current
      const top = current.stack[current.stack.length - 1]!
      if (top.id !== id) return current
      return { stack: current.stack.slice(0, -1), exiting: undefined }
    })
  }, [])

  const clearExitingLayer = useCallback((id: number) => {
    setNavState(current => current.exiting?.id === id ? { ...current, exiting: undefined } : current)
  }, [])

  const reset = useCallback((next: AppRoute) => {
    Keyboard.dismiss()
    dismissClosingSheets()
    const freshId = nextRouteId.current++
    setNavState(current => {
      const root = current.stack[0]
      const id = root !== undefined && root.route.name === next.name ? root.id : freshId
      return { stack: [{ id, route: next }], exiting: undefined }
    })
  }, [])

  const goHomeChat = useCallback(() => {
    reset({ name: 'chat' })
  }, [reset])

  const backFromRemoteHosts = useCallback(() => {
    if (stackLengthRef.current > 1) pop()
    else reset({ name: 'chat' })
  }, [pop, reset])

  const updateChatPluginSelection = useCallback((pluginItemId?: string, activePluginId?: WorkspacePluginId) => {
    setNavState(current => ({
      ...current,
      stack: current.stack.map(item => item.route.name === 'chat'
        ? {
            ...item,
            route: {
              ...item.route,
              activePluginId,
              pluginItemId,
              botConversationId: activePluginId === 'ds-bot' ? pluginItemId : undefined,
            },
          }
        : item),
    }))
  }, [])

  const updateChatBotConversation = useCallback((botConversationId?: string) => {
    updateChatPluginSelection(botConversationId, botConversationId !== undefined ? 'ds-bot' : undefined)
  }, [updateChatPluginSelection])

  const replaceSettingsSection = useCallback((section: SettingsSectionId) => {
    Keyboard.dismiss()
    dismissClosingSheets()
    const freshRootId = nextRouteId.current++
    const freshSectionId = nextRouteId.current++
    setNavState(current => {
      let start = current.stack.length
      while (start > 0 && current.stack[start - 1]!.route.name === 'settings') start -= 1
      const prefix = current.stack.slice(0, start)
      const existingRoot = current.stack[start]
      const rootId = existingRoot !== undefined && existingRoot.route.name === 'settings'
        && (existingRoot.route.page === undefined || existingRoot.route.page === 'root')
        ? existingRoot.id
        : freshRootId
      const existingSection = current.stack[start + 1]
      const sectionId = existingSection !== undefined && existingSection.route.name === 'settings'
        ? existingSection.id
        : freshSectionId
      return {
        stack: [
          ...prefix,
          { id: rootId, route: { name: 'settings', page: 'root' } },
          { id: sectionId, route: { name: 'settings', page: section } },
        ],
        exiting: undefined,
      }
    })
  }, [])

  const exitSettings = useCallback(() => {
    Keyboard.dismiss()
    setNavState(current => {
      let start = current.stack.length
      while (start > 0 && current.stack[start - 1]!.route.name === 'settings') start -= 1
      if (start === current.stack.length || start === 0) return current
      const poppedIndex = current.stack.length - 1
      const popped = current.stack[poppedIndex]!
      return {
        stack: current.stack.slice(0, start),
        exiting: { id: popped.id, route: popped.route, index: poppedIndex },
      }
    })
  }, [])

  const exitSettingsImmediate = useCallback((id: number) => {
    Keyboard.dismiss()
    setNavState(current => {
      if (current.stack.length <= 1) return current
      const top = current.stack[current.stack.length - 1]!
      if (top.id !== id) return current
      let start = current.stack.length
      while (start > 0 && current.stack[start - 1]!.route.name === 'settings') start -= 1
      if (start === current.stack.length || start === 0) return current
      return { stack: current.stack.slice(0, start), exiting: undefined }
    })
  }, [])

  return {
    stack,
    exitingLayer,
    routes,
    route,
    routeRef,
    push,
    replace,
    pop,
    popEntryImmediate,
    clearExitingLayer,
    reset,
    goHomeChat,
    backFromRemoteHosts,
    updateChatPluginSelection,
    updateChatBotConversation,
    replaceSettingsSection,
    exitSettings,
    exitSettingsImmediate,
  }
}
