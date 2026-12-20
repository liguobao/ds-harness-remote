import { useCallback, useRef, useState } from 'react'
import { Keyboard } from 'react-native'
import type { AppRoute } from '../lib/navigation'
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
    setNavState(current => ({
      stack: [...current.stack, entry],
      exiting: undefined,
    }))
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

  const updateChatBotConversation = useCallback((botConversationId?: string) => {
    setNavState(current => ({
      ...current,
      stack: current.stack.map(item => item.route.name === 'chat'
        ? { ...item, route: { ...item.route, botConversationId } }
        : item),
    }))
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
    updateChatBotConversation,
  }
}
