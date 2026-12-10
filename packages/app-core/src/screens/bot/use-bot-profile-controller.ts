import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Animated, BackHandler, Dimensions, Easing, Platform } from 'react-native'
import {
  object,
  objects,
  type BotEntry,
  type BotObject,
  type BotRemoteClient,
  type BotRoom,
  type BotState,
} from '../../services/bot-catalog'
import { finishSheetExit, motionTokens, nextSheetPhase, type SheetPhase } from '../../ui/motion'
import { useReduceMotion } from '../../ui/use-reduce-motion'
import { createModalActionQueue } from '../chat/modal-action-queue'
import { filterBotSchedules } from './profile-data'

export type ProfileTopTab = 'details' | 'browser'
export type ProfileSubPage = 'sessions' | 'memory' | 'usage' | 'schedules' | null

const NATIVE_DISMISS_FALLBACK_MS = 180

export interface UseBotProfileControllerOptions {
  visible: boolean
  covered: boolean
  bot?: BotEntry
  room?: BotRoom
  state: BotState
  client?: BotRemoteClient
  onClose: () => void
  onDismiss?: () => void
}

export function useBotProfileController({
  visible,
  covered,
  bot: propBot,
  room: propRoom,
  state,
  client,
  onClose,
  onDismiss,
}: UseBotProfileControllerOptions) {
  const reduceMotion = useReduceMotion()
  const waitForNativeDismiss = Platform.OS === 'ios'

  const targetVisible = visible && Boolean(propBot || propRoom)
  const [phase, setPhase] = useState<SheetPhase>(() => (targetVisible ? 'opening' : 'unmounted'))
  const phaseRef = useRef<SheetPhase>(phase)
  phaseRef.current = phase
  const retainedTargetRef = useRef<{ bot?: BotEntry; room?: BotRoom }>({ bot: propBot, room: propRoom })
  if (targetVisible) {
    retainedTargetRef.current = { bot: propBot, room: propRoom }
  }
  const bot = targetVisible ? propBot : (propBot ?? retainedTargetRef.current.bot)
  const room = targetVisible ? propRoom : (bot ? undefined : (propRoom ?? retainedTargetRef.current.room))

  const [topTab, setTopTab] = useState<ProfileTopTab>('details')
  const [subPage, setSubPage] = useState<ProfileSubPage>(null)
  const [mountedSubPage, setMountedSubPage] = useState<ProfileSubPage>(null)
  const [schedulesStartCreating, setSchedulesStartCreating] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const [folderPickerOpen, setFolderPickerOpen] = useState(false)

  const [schedulesData, setSchedulesData] = useState<BotObject[] | null>(null)
  const [schedulesLoading, setSchedulesLoading] = useState(false)
  const [memoryCount, setMemoryCount] = useState<number | null>(null)
  const [usageData, setUsageData] = useState<BotObject | null>(null)
  const [usageLoading, setUsageLoading] = useState(false)

  const screenWidth = Dimensions.get('window').width || 390
  const screenWidthRef = useRef(screenWidth)
  screenWidthRef.current = screenWidth
  const slideAnim = useRef(new Animated.Value(screenWidth)).current
  const subSlideAnim = useRef(new Animated.Value(screenWidth)).current
  const slideAnimRef = useRef<Animated.CompositeAnimation | null>(null)
  const subSlideAnimRef = useRef<Animated.CompositeAnimation | null>(null)
  const subAnimSeqRef = useRef(0)
  const schedulesSeqRef = useRef(0)
  const usageSeqRef = useRef(0)
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const onDismissRef = useRef(onDismiss)
  onDismissRef.current = onDismiss
  const actionQueue = useMemo(() => createModalActionQueue(waitForNativeDismiss), [waitForNativeDismiss])

  const runAfterClose = useCallback(
    (action: () => void) => {
      actionQueue.run(onClose, action)
    },
    [actionQueue, onClose],
  )

  const settleNativeDismiss = useCallback(() => {
    if (phaseRef.current !== 'dismissing') return
    phaseRef.current = 'unmounted'
    if (dismissTimerRef.current !== undefined) {
      clearTimeout(dismissTimerRef.current)
      dismissTimerRef.current = undefined
    }
    retainedTargetRef.current = {}
    setPhase(current => (current === 'dismissing' ? 'unmounted' : current))
    try {
      actionQueue.onDismiss()
    } finally {
      onDismissRef.current?.()
    }
  }, [actionQueue])

  useEffect(() => {
    if (targetVisible) {
      if (phase === 'dismissing') return
      if (phase === 'unmounted') {
        setTopTab('details')
        setSubPage(null)
        setMountedSubPage(null)
        setMoreOpen(false)
        setModelPickerOpen(false)
        setFolderPickerOpen(false)
        slideAnim.setValue(screenWidthRef.current)
      }
      setPhase(current => nextSheetPhase(current, true, false, waitForNativeDismiss))
      return
    }
    setMoreOpen(false)
    setModelPickerOpen(false)
    setFolderPickerOpen(false)
    const hasRetainedTarget = Boolean(bot || room)
    setPhase(current => nextSheetPhase(current, false, !hasRetainedTarget, waitForNativeDismiss))
  }, [targetVisible, bot, room, phase, waitForNativeDismiss, slideAnim])

  useEffect(() => {
    if (phase === 'unmounted' || phase === 'dismissing') {
      slideAnimRef.current?.stop()
      slideAnimRef.current = null
      slideAnim.setValue(screenWidth)
      if (phase === 'unmounted' && !waitForNativeDismiss) {
        retainedTargetRef.current = {}
      }
      return
    }
    if (phase === 'open') {
      slideAnimRef.current?.stop()
      slideAnimRef.current = null
      slideAnim.setValue(0)
      return
    }
    const opening = phase === 'opening'
    const duration = reduceMotion ? motionTokens.duration.reduced : (opening ? 250 : 210)
    let stoppedByCleanup = false
    const anim = Animated.timing(slideAnim, {
      toValue: opening ? 0 : screenWidth,
      duration,
      easing: opening ? Easing.out(Easing.cubic) : Easing.in(Easing.cubic),
      useNativeDriver: true,
    })
    slideAnimRef.current = anim
    anim.start(({ finished }) => {
      if (stoppedByCleanup) return
      if (!finished) {
        slideAnim.setValue(opening ? 0 : screenWidth)
      }
      if (!opening) {
        setSubPage(null)
        setMountedSubPage(null)
      }
      const next = opening ? 'open' : finishSheetExit('closing', waitForNativeDismiss)
      setPhase(current => (current === 'opening' ? 'open' : finishSheetExit(current, waitForNativeDismiss)))
      if (!opening && next === 'unmounted') {
        retainedTargetRef.current = {}
        onDismissRef.current?.()
      }
    })
    return () => {
      stoppedByCleanup = true
      anim.stop()
      if (slideAnimRef.current === anim) slideAnimRef.current = null
    }
  }, [phase, screenWidth, reduceMotion, slideAnim, waitForNativeDismiss])

  useEffect(() => {
    if (phase !== 'dismissing' || phaseRef.current !== 'dismissing') return
    if (dismissTimerRef.current !== undefined) {
      clearTimeout(dismissTimerRef.current)
    }
    const timer = setTimeout(() => {
      if (dismissTimerRef.current === timer) {
        dismissTimerRef.current = undefined
      }
      settleNativeDismiss()
    }, NATIVE_DISMISS_FALLBACK_MS)
    dismissTimerRef.current = timer
    return () => {
      clearTimeout(timer)
      if (dismissTimerRef.current === timer) {
        dismissTimerRef.current = undefined
      }
    }
  }, [phase, settleNativeDismiss])

  useEffect(() => () => {
    phaseRef.current = 'unmounted'
    slideAnimRef.current?.stop()
    subSlideAnimRef.current?.stop()
    if (dismissTimerRef.current !== undefined) {
      clearTimeout(dismissTimerRef.current)
      dismissTimerRef.current = undefined
    }
    actionQueue.cancel()
  }, [actionQueue])

  const openSubPage = useCallback(
    (target: Exclude<ProfileSubPage, null>, createScheduleNow = false) => {
      const seq = ++subAnimSeqRef.current
      subSlideAnimRef.current?.stop()
      setSchedulesStartCreating(createScheduleNow)
      setSubPage(target)
      setMountedSubPage(target)
      if (reduceMotion) {
        subSlideAnim.setValue(0)
        return
      }
      subSlideAnim.setValue(screenWidth)
      const anim = Animated.timing(subSlideAnim, {
        toValue: 0,
        duration: 240,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      })
      subSlideAnimRef.current = anim
      anim.start(({ finished }) => {
        if (seq !== subAnimSeqRef.current) return
        subSlideAnimRef.current = null
        if (!finished) subSlideAnim.setValue(0)
      })
    },
    [reduceMotion, screenWidth, subSlideAnim],
  )

  const closeSubPage = useCallback(() => {
    const seq = ++subAnimSeqRef.current
    subSlideAnimRef.current?.stop()
    setSubPage(null)
    if (reduceMotion) {
      subSlideAnim.setValue(screenWidth)
      setMountedSubPage(null)
      return
    }
    const anim = Animated.timing(subSlideAnim, {
      toValue: screenWidth,
      duration: 200,
      easing: Easing.in(Easing.cubic),
      useNativeDriver: true,
    })
    subSlideAnimRef.current = anim
    anim.start(({ finished }) => {
      if (seq !== subAnimSeqRef.current) return
      subSlideAnimRef.current = null
      if (!finished) subSlideAnim.setValue(screenWidth)
      setMountedSubPage(null)
    })
  }, [reduceMotion, screenWidth, subSlideAnim])

  const handleBack = useCallback(() => {
    if (moreOpen) {
      setMoreOpen(false)
      return true
    }
    if (subPage !== null) {
      closeSubPage()
      return true
    }
    onClose()
    return true
  }, [moreOpen, subPage, closeSubPage, onClose])

  useEffect(() => {
    if (!targetVisible || covered) return
    const sub = BackHandler.addEventListener('hardwareBackPress', handleBack)
    return () => sub.remove()
  }, [targetVisible, covered, handleBack])

  const botId = bot?.id
  const roomId = room?.id

  const reloadSchedules = useCallback(() => {
    if (!visible || !client) {
      schedulesSeqRef.current += 1
      setSchedulesLoading(false)
      return
    }
    const seq = ++schedulesSeqRef.current
    setSchedulesLoading(true)
    void client
      .call('schedules')
      .then(val => {
        if (seq !== schedulesSeqRef.current) return
        setSchedulesData(objects(object(val).tasks))
      })
      .catch(() => {
        if (seq !== schedulesSeqRef.current) return
        setSchedulesData([])
      })
      .finally(() => {
        if (seq !== schedulesSeqRef.current) return
        setSchedulesLoading(false)
      })
  }, [visible, client])

  useEffect(() => {
    reloadSchedules()
    return () => {
      schedulesSeqRef.current += 1
    }
  }, [reloadSchedules, botId, roomId])

  useEffect(() => {
    const ownerId = botId ?? roomId
    if (!visible || !client || !ownerId || state.memory === false) {
      setMemoryCount(0)
      return
    }
    const isRoom = Boolean(roomId)
    let cancelled = false
    setMemoryCount(null)
    void client
      .call('memory-view', isRoom ? { roomId: ownerId } : { botId: ownerId })
      .then(res => {
        if (!cancelled) setMemoryCount(objects(object(res).entries).length)
      })
      .catch(() => {
        if (!cancelled) setMemoryCount(0)
      })
    return () => {
      cancelled = true
    }
  }, [visible, client, botId, roomId, state.memory])

  const loadFullUsage = useCallback(() => {
    if (!client) {
      usageSeqRef.current += 1
      setUsageLoading(false)
      return
    }
    const seq = ++usageSeqRef.current
    setUsageLoading(true)
    void client
      .call('usage', { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })
      .then(val => {
        if (seq !== usageSeqRef.current) return
        setUsageData(object(val))
      })
      .catch(() => {
        if (seq !== usageSeqRef.current) return
        setUsageData(null)
      })
      .finally(() => {
        if (seq !== usageSeqRef.current) return
        setUsageLoading(false)
      })
  }, [client])

  useEffect(() => {
    if (visible && client) {
      loadFullUsage()
    } else {
      usageSeqRef.current += 1
      setUsageLoading(false)
    }
    return () => {
      usageSeqRef.current += 1
    }
  }, [visible, client, loadFullUsage, botId, roomId])

  const botSchedules = useMemo(
    () => filterBotSchedules(schedulesData, bot, room),
    [schedulesData, bot, room],
  )

  const backdropOpacity = useMemo(
    () =>
      slideAnim.interpolate({
        inputRange: [0, Math.max(1, screenWidth)],
        outputRange: [1, 0],
        extrapolate: 'clamp',
      }),
    [slideAnim, screenWidth],
  )

  return {
    targetVisible,
    phase,
    bot,
    room,
    waitForNativeDismiss,
    settleNativeDismiss,
    topTab,
    setTopTab,
    mountedSubPage,
    schedulesStartCreating,
    moreOpen,
    setMoreOpen,
    modelPickerOpen,
    setModelPickerOpen,
    folderPickerOpen,
    setFolderPickerOpen,
    schedulesLoading,
    memoryCount,
    usageData,
    usageLoading,
    botSchedules,
    slideAnim,
    subSlideAnim,
    backdropOpacity,
    runAfterClose,
    openSubPage,
    closeSubPage,
    handleBack,
    reloadSchedules,
    loadFullUsage,
  }
}
