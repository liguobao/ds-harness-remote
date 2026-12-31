import type { MutableRefObject, RefObject } from 'react'
import type { Animated, View } from 'react-native'
import type { AgentBackend, RemoteSession, WorkspaceView } from '../../types'
import type { strings } from '../../locales/i18n'
import type { StoreGate } from '../../lib/gated-store'
import type { WorkspacePluginId } from '../../plugins/types'
import { spacing } from '../../ui/theme'
import type { createStyles } from './styles'

export const SESSION_PAGE_SIZE = 3
export const EMPTY_SECTIONS: DrawerSection[] = []

/** 浮窗相对工具栏底部的间距 */
export const POPOVER_OFFSET = 4
/** 浮窗到容器右边缘的距离（与工具栏 paddingHorizontal 对齐） */
export const POPOVER_RIGHT_INSET = spacing.md

export interface DrawerSection {
  id: string
  title: string
  total: number
  expanded: boolean
  data: RemoteSession[]
  depth?: number
  workspaceId?: string
  hasMoreFooter?: boolean
}

export interface HarnessOption {
  value: AgentBackend & keyof typeof strings.sessions.backendDescriptions
  name: string
}

export const HARNESS_OPTIONS: HarnessOption[] = [
  { value: 'harness', name: 'DeepSeek Harness' },
  { value: 'codex', name: 'Codex' },
  { value: 'claude', name: 'Claude' },
  { value: 'hermes', name: 'Hermes' },
  { value: 'kimi', name: 'Kimi' },
  { value: 'copilot', name: 'Copilot' },
  { value: 'cursor', name: 'Cursor' },
  { value: 'antigravity', name: 'Antigravity' },
  { value: 'opencode', name: 'OpenCode' },
  { value: 'pi', name: 'Pi' },
]

export interface OverlayDrawerMotionController {
  /** Normalized progress in [0, 1] (0 = closed, 1 = open). */
  progress: Animated.Value
  getProgress: () => number
  setProgress: (next: number) => void
  stopAnimation: () => void
  animateTo: (
    toValue: number,
    options: { duration: number; easing?: (value: number) => number },
    onComplete?: (finished: boolean) => void,
  ) => number
  currentAnimSeq: () => number
  markOpenTransitionActive: () => void
  claimOpenTransition: () => boolean
  clearOpenTransitionActive: () => void
}

export interface HostSessionsDrawerProps {
  onClose: () => void
  onOpenWorkspaces?: () => void
  onOpenDeviceInfo?: () => void
  onSelect: (session: RemoteSession, bodyMatch?: { query: string; snippet: string }) => Promise<void>
  onHandoffSession?: (session: RemoteSession, workspace?: WorkspaceView) => void
  onNewSession?: () => Promise<void> | void
  onOpenAutomationTasks?: () => void
  onOpenPlugins?: () => void
  onOpenHostSwitcher?: () => void
  onOpenAttentionInbox?: () => void
  onOpenSettings?: () => void
  onOpenAbout?: () => void
  activePluginId?: WorkspacePluginId
  onActivePluginChange?: (pluginId?: WorkspacePluginId) => void
  onSelectPluginItem?: (itemId: string, pluginId: WorkspacePluginId) => void
  onOpenPluginSettings?: (pluginId: WorkspacePluginId) => void
  inline?: boolean
  open?: boolean
  /** 宿主页面是否处于顶层活跃状态（被设置/浮层覆盖时为 false，用于暂停行内循环动画）。 */
  active?: boolean
  errorBannerVisible?: boolean
  /** 冷启动停留在侧边栏且尚未选择任何页面时，禁止手势/返回键把侧边栏划走。 */
  dismissible?: boolean
  /** 默认停留在列表或切换主机时直接就位，避免先露底层对话再滑入；从对话呼出时才滑入。 */
  entrance?: 'immediate' | 'slide'
  /** 由 ChatScreen 统一协调硬件返回键顺序。 */
  backRef?: MutableRefObject<(() => boolean) | undefined>
  /** 由 ChatScreen 触发常驻 overlay 抽屉的平滑关闭动画。 */
  closeRef?: MutableRefObject<((options?: { force?: boolean }) => void) | undefined>
  /** 冷启动点选当前会话等显式动作时，同步解锁外层 dismissible 状态。 */
  onUnlockDismissible?: () => void
  /**
   * 覆盖式抽屉的毛玻璃目标：指向聊天屏内包裹对话区域的 `BlurTargetView`。
   * 传入时抽屉背景在 scrim 之上叠一层真实高斯模糊（Android 11 及以下自动
   * 退化为纯 scrim）。inline 分栏模式没有背景层，应传 undefined。
   */
  backdropBlurTarget?: RefObject<View | null>
  /** Shared native-driver drawer motion controller so chat pane and drawer move in lockstep. */
  motionController?: OverlayDrawerMotionController
  /** True while an interactive open drag or its snap/settle animation is in flight. */
  draggingOpen?: boolean
}

export type DrawerStyles = ReturnType<typeof createStyles>

export interface DragState {
  sessionId: string
  sectionId: string
  accountKey: string
  fromIndex: number
  overIndex: number
  isPinned: boolean
}

export interface RenameTarget {
  sessionId: string
  currentTitle: string
  backend?: RemoteSession['backend']
}

export interface HostSessionsDrawerBodyProps {
  visible: boolean
  /** 抽屉实际处于前台且未被上层页面或关闭动画遮挡时为 true，用于驱动行内循环动画。 */
  animateVisible?: boolean
  inline: boolean
  hasBottomInset: boolean
  errorBannerVisible: boolean
  gate: StoreGate
  fullWidthCentered: boolean
  screenWidth: number
  drawerWidth: number
  insetsLeft: number
  insetsRight: number
  topInset: number
  activePluginId?: WorkspacePluginId
  onClose: () => void
  onOpenDeviceInfo?: () => void
  onHandoffSession?: HostSessionsDrawerProps['onHandoffSession']
  onSelect: HostSessionsDrawerProps['onSelect']
  onOpenAutomationTasks?: () => void
  onOpenPlugins?: () => void
  onOpenHostSwitcher?: () => void
  onOpenAttentionInbox?: () => void
  onOpenSettings?: () => void
  onOpenAbout?: () => void
  onActivePluginChange?: (pluginId?: WorkspacePluginId) => void
  onSelectPluginItem?: (itemId: string, pluginId: WorkspacePluginId) => void
  onOpenPluginSettings?: (pluginId: WorkspacePluginId) => void
  smoothClose: (force?: boolean, unlockOnComplete?: boolean) => void
  releaseFreeze: () => void
  resetRef: RefObject<(() => void) | undefined>
  backOverlayRef: RefObject<(() => boolean) | undefined>
  dragActiveRef: RefObject<boolean>
  onActiveDrawerPluginChange: (pluginId?: WorkspacePluginId) => void
}
