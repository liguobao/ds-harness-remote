import { Modal, Text, View } from 'react-native'
import { copyText } from '../../ui/copy-text'
import type { AgentBackend, RemoteSession, WorkspaceView } from '../../types'
import { strings } from '../../locales/i18n'
import { isSubagentSession, supportsSessionArchive } from '../../lib/session-kind'
import { isAcpManagedBackend } from '../../lib/workspace-key'
import type { SessionHandoffOrigin } from '../../lib/handoff-preview'
import type { ThemeColors } from '../../ui/theme-context'
import { Alert } from '../../ui/alert'
import { resolveSessionDisplayTitle } from '../session-title'
import { SessionContextMenuModal } from '../session-context-menu-modal'
import { CreateWorkspaceModal, RenameWorkspaceModal, WorkspaceActionsModal } from '../workspace-modals'
import { HomeActionsMenu } from '../setup-screens'
import type { createModalActionQueue } from '../chat/modal-action-queue'
import { HarnessPickerModal } from './harness-picker-modal'
import { RenameSessionModal } from './rename-session-modal'
import type { DrawerStyles, RenameTarget } from './types'

type ModalActionQueue = ReturnType<typeof createModalActionQueue>

function resolveMenuSessionFlags(
  menuSession: RemoteSession | null,
  pinnedSet: ReadonlySet<string>,
  archivedSet: ReadonlySet<string>,
  connected: boolean,
  hasHandoffHandler: boolean,
  handoffOrigins?: Readonly<Record<string, SessionHandoffOrigin>>,
) {
  if (menuSession === null) {
    return { sessionTitle: '', isPinned: false, isArchived: false, canHandoff: false }
  }
  const menuBackend = menuSession.backend ?? 'harness'
  const canUseHarnessActions = menuBackend === 'harness'
  const canPinSession = canUseHarnessActions || isAcpManagedBackend(menuBackend)
  return {
    sessionTitle: resolveSessionDisplayTitle(menuSession, handoffOrigins?.[menuSession.sessionId]) ?? strings.sessions.untitled,
    isPinned: canPinSession && pinnedSet.has(menuSession.sessionId),
    isArchived: canUseHarnessActions && archivedSet.has(menuSession.sessionId),
    canHandoff: connected && hasHandoffHandler && !isSubagentSession(menuSession) && menuSession.blank !== true,
  }
}

const CREATE_WORKSPACE_BUSY_ACTIONS = new Set([
  'create-workspace',
  'create-codex-workspace',
  'create-cursor-workspace',
  'create-antigravity-workspace',
  'create-pi-workspace',
  'create-opencode-workspace',
  'create-claude-workspace',
  'create-hermes-workspace',
  'create-kimi-workspace',
  'create-copilot-workspace',
])

export interface DrawerModalsProps {
  inline: boolean
  language: string
  connected: boolean
  busy?: string
  backend: AgentBackend
  backends: AgentBackend[]
  codexAvailable: boolean
  cursorAvailable: boolean
  antigravityAvailable: boolean
  piAvailable: boolean
  opencodeAvailable: boolean
  claudeAvailable: boolean
  hermesAvailable: boolean
  kimiAvailable: boolean
  copilotAvailable: boolean
  customAcpBackends: readonly string[]
  selected?: RemoteSession
  workspaces: readonly WorkspaceView[]
  backendWorkspaces: readonly WorkspaceView[]
  pinnedSet: ReadonlySet<string>
  archivedSet: ReadonlySet<string>
  opencodeArchiveSupported: boolean
  handoffOrigins?: Readonly<Record<string, SessionHandoffOrigin>>
  menuSession: RemoteSession | null
  menuActions: ModalActionQueue
  renameTarget: RenameTarget | null
  renameDraft: string
  renameError: string | null
  renaming: boolean
  toastMessage: string | null
  harnessPickerOpen: boolean
  harnessPickerEverOpened: boolean
  harnessPickerActions: ModalActionQueue
  createWorkspaceOpen: boolean
  createWorkspaceEverOpened: boolean
  renameWorkspaceTarget?: WorkspaceView
  renameWorkspaceEverOpened: boolean
  workspaceActionTarget?: WorkspaceView
  workspaceActionsEverOpened: boolean
  actionTargetIndex: number
  actionTargetFavorited: boolean
  appMenuOpen: boolean
  appMenuAnchor?: { left: number; top: number; width: number }
  colors: ThemeColors
  styles: DrawerStyles
  onCloseMenu: () => void
  onSetRenameTarget: (target: RenameTarget | null) => void
  onChangeRenameDraft: (text: string) => void
  onCancelRename: () => void
  onConfirmRename: () => void
  onSetToastMessage: (msg: string | null) => void
  onCloseHarnessPicker: () => void
  onSelectHarness: (target: AgentBackend) => void
  onCloseCreateWorkspace: () => void
  onCreateWorkspace: (path: string, targetBackend?: AgentBackend) => Promise<WorkspaceView | undefined>
  onWorkspaceCreated: (workspace: WorkspaceView) => void
  onCloseRenameWorkspace: () => void
  onRenameWorkspace: (workspaceId: string, name: string) => Promise<boolean>
  onCloseWorkspaceActions: () => void
  onWorkspaceActionNewSession: (target: WorkspaceView) => void
  onWorkspaceActionToggleFavorite: (target: WorkspaceView) => void
  onWorkspaceActionRename: (target: WorkspaceView) => void
  onWorkspaceActionMoveUp: (target: WorkspaceView, beforeId: string) => void
  onWorkspaceActionMoveDown: (target: WorkspaceView, beforeId: string | undefined) => void
  onWorkspaceActionDelete: (target: WorkspaceView) => void
  onCloseAppMenu: () => void
  onCloseDrawer: () => void
  onHandoffSession?: (session: RemoteSession, workspace?: WorkspaceView) => void
  onPinSession: (sessionId: string, backend?: RemoteSession['backend']) => Promise<boolean>
  onUnpinSession: (sessionId: string, backend?: RemoteSession['backend']) => Promise<boolean>
  onForkSession: (sessionId: string, backend?: RemoteSession['backend']) => Promise<RemoteSession | undefined>
  onArchiveSession: (sessionId: string, backend?: RemoteSession['backend']) => Promise<boolean>
  onUnarchiveSession: (sessionId: string, backend?: RemoteSession['backend']) => Promise<boolean>
  onOpenPlugins?: () => void
  onOpenAutomationTasks?: () => void
  onOpenServerSwitcher?: () => void
  serverSwitcherSubtitle?: string
  onOpenSettings?: () => void
  onOpenAbout?: () => void
}

export function DrawerModals({
  inline,
  language,
  connected,
  busy,
  backend,
  backends,
  codexAvailable,
  cursorAvailable,
  antigravityAvailable,
  piAvailable,
  opencodeAvailable,
  claudeAvailable,
  hermesAvailable,
  kimiAvailable,
  copilotAvailable,
  customAcpBackends,
  selected,
  workspaces,
  backendWorkspaces,
  pinnedSet,
  archivedSet,
  opencodeArchiveSupported,
  handoffOrigins,
  menuSession,
  menuActions,
  renameTarget,
  renameDraft,
  renameError,
  renaming,
  toastMessage,
  harnessPickerOpen,
  harnessPickerEverOpened,
  harnessPickerActions,
  createWorkspaceOpen,
  createWorkspaceEverOpened,
  renameWorkspaceTarget,
  renameWorkspaceEverOpened,
  workspaceActionTarget,
  workspaceActionsEverOpened,
  actionTargetIndex,
  actionTargetFavorited,
  appMenuOpen,
  appMenuAnchor,
  colors,
  styles,
  onCloseMenu,
  onSetRenameTarget,
  onChangeRenameDraft,
  onCancelRename,
  onConfirmRename,
  onSetToastMessage,
  onCloseHarnessPicker,
  onSelectHarness,
  onCloseCreateWorkspace,
  onCreateWorkspace,
  onWorkspaceCreated,
  onCloseRenameWorkspace,
  onRenameWorkspace,
  onCloseWorkspaceActions,
  onWorkspaceActionNewSession,
  onWorkspaceActionToggleFavorite,
  onWorkspaceActionRename,
  onWorkspaceActionMoveUp,
  onWorkspaceActionMoveDown,
  onWorkspaceActionDelete,
  onCloseAppMenu,
  onCloseDrawer,
  onHandoffSession,
  onPinSession,
  onUnpinSession,
  onForkSession,
  onArchiveSession,
  onUnarchiveSession,
  onOpenPlugins,
  onOpenAutomationTasks,
  onOpenServerSwitcher,
  serverSwitcherSubtitle,
  onOpenSettings,
  onOpenAbout,
}: DrawerModalsProps) {
  const menuFlags = resolveMenuSessionFlags(
    menuSession,
    pinnedSet,
    archivedSet,
    connected,
    onHandoffSession !== undefined,
    handoffOrigins,
  )

  return (
    <>
      <SessionContextMenuModal
        session={menuSession}
        sessionTitle={menuFlags.sessionTitle}
        isPinned={menuFlags.isPinned}
        isArchived={menuFlags.isArchived}
        canArchive={menuSession !== null && supportsSessionArchive(menuSession, opencodeArchiveSupported)}
        canHandoff={menuFlags.canHandoff}
        onClose={onCloseMenu}
        onDismiss={menuActions.onDismiss}
        runAfterClose={action => menuActions.run(onCloseMenu, action)}
        onTogglePin={(target, wasPinned) => {
          void (async () => {
            if (wasPinned) {
              const ok = await onUnpinSession(target.sessionId, target.backend)
              if (!ok) onSetToastMessage(strings.sessions.unpinFailed)
            } else {
              const ok = await onPinSession(target.sessionId, target.backend)
              if (!ok) onSetToastMessage(strings.sessions.pinFailed)
            }
          })()
        }}
        onRename={target => {
          onSetRenameTarget({
            sessionId: target.sessionId,
            currentTitle: resolveSessionDisplayTitle(target, handoffOrigins?.[target.sessionId]) ?? '',
            backend: target.backend,
          })
        }}
        onFork={target => {
          void onForkSession(target.sessionId, target.backend).then(created => {
            if (created) onCloseDrawer()
          })
        }}
        onHandoff={target => {
          if (onHandoffSession === undefined) return
          const menuWorkspace = workspaces.find(w => w.sessionIds.includes(target.sessionId))
          onHandoffSession(target, menuWorkspace)
        }}
        onToggleArchive={(target, wasArchived) => {
          const isCurrent = target.sessionId === selected?.sessionId
          const archive = async () => {
            if (wasArchived) {
              const ok = await onUnarchiveSession(target.sessionId, target.backend)
              if (!ok) onSetToastMessage(strings.sessions.unarchiveFailed)
            } else {
              const ok = await onArchiveSession(target.sessionId, target.backend ?? 'harness')
              if (!ok) {
                onSetToastMessage(strings.sessions.archiveFailed)
              } else if (isCurrent) {
                onCloseDrawer()
              }
            }
          }
          if ((target.backend ?? 'harness') === 'harness') void archive()
          else Alert.alert(strings.sessions.archiveTitle, strings.sessions.archiveBody, [
            { text: strings.common.cancel, style: 'cancel' },
            { text: strings.sessions.archive, style: 'destructive', onPress: () => void archive() },
          ])
        }}
        onCopySessionId={target => {
          void (async () => {
            try {
              await copyText(target.sessionId)
              onSetToastMessage(strings.sessions.sessionIdCopied)
            } catch {
              onSetToastMessage(strings.sessions.copyFailed)
            }
          })()
        }}
      />

      <RenameSessionModal
        target={renameTarget}
        draft={renameDraft}
        error={renameError}
        renaming={renaming}
        colors={colors}
        styles={styles}
        onChangeDraft={onChangeRenameDraft}
        onCancel={onCancelRename}
        onConfirm={onConfirmRename}
      />

      {toastMessage && (
        <View style={styles.toastContainer} pointerEvents="none">
          <Text style={styles.toastText}>{toastMessage}</Text>
        </View>
      )}

      {(harnessPickerEverOpened || harnessPickerOpen) && (
        <HarnessPickerModal
          visible={harnessPickerOpen}
          language={language}
          backend={backend}
          backends={backends}
          customAcpBackends={customAcpBackends}
          colors={colors}
          styles={styles}
          onClose={onCloseHarnessPicker}
          onDismiss={harnessPickerActions.onDismiss}
          onSelect={onSelectHarness}
        />
      )}

      {(createWorkspaceEverOpened || createWorkspaceOpen) && (
        <CreateWorkspaceModal
          visible={createWorkspaceOpen}
          codexAvailable={codexAvailable}
          cursorAvailable={cursorAvailable}
          antigravityAvailable={antigravityAvailable}
          piAvailable={piAvailable}
          opencodeAvailable={opencodeAvailable}
          claudeAvailable={claudeAvailable}
          hermesAvailable={hermesAvailable}
          kimiAvailable={kimiAvailable}
          copilotAvailable={copilotAvailable}
          customAcpBackends={customAcpBackends}
          initialBackend={backend}
          busy={busy !== undefined && CREATE_WORKSPACE_BUSY_ACTIONS.has(busy)}
          onClose={onCloseCreateWorkspace}
          onCreate={onCreateWorkspace}
          onCreated={onWorkspaceCreated}
        />
      )}

      {(renameWorkspaceEverOpened || renameWorkspaceTarget !== undefined) && (
        <RenameWorkspaceModal
          target={renameWorkspaceTarget}
          busy={renameWorkspaceTarget !== undefined && busy === `rename-workspace:${renameWorkspaceTarget.workspaceId}`}
          onClose={onCloseRenameWorkspace}
          onRename={onRenameWorkspace}
        />
      )}

      {(workspaceActionsEverOpened || workspaceActionTarget !== undefined) && (
        <WorkspaceActionsModal
          target={workspaceActionTarget}
          favorited={actionTargetFavorited}
          canMoveUp={actionTargetIndex > 0}
          canMoveDown={actionTargetIndex >= 0 && actionTargetIndex < backendWorkspaces.length - 1}
          busy={busy !== undefined}
          onClose={onCloseWorkspaceActions}
          onNewSession={() => {
            const target = workspaceActionTarget
            onCloseWorkspaceActions()
            if (target !== undefined) onWorkspaceActionNewSession(target)
          }}
          onToggleFavorite={() => {
            const target = workspaceActionTarget
            onCloseWorkspaceActions()
            if (target !== undefined) onWorkspaceActionToggleFavorite(target)
          }}
          onRename={() => {
            const target = workspaceActionTarget
            onCloseWorkspaceActions()
            if (target !== undefined) onWorkspaceActionRename(target)
          }}
          onMoveUp={() => {
            const target = workspaceActionTarget
            const beforeId = actionTargetIndex > 0 ? backendWorkspaces[actionTargetIndex - 1]?.workspaceId : undefined
            onCloseWorkspaceActions()
            if (target !== undefined && beforeId !== undefined) onWorkspaceActionMoveUp(target, beforeId)
          }}
          onMoveDown={() => {
            const target = workspaceActionTarget
            const beforeId = actionTargetIndex >= 0 ? backendWorkspaces[actionTargetIndex + 2]?.workspaceId : undefined
            onCloseWorkspaceActions()
            if (target !== undefined && actionTargetIndex >= 0 && actionTargetIndex < backendWorkspaces.length - 1) {
              onWorkspaceActionMoveDown(target, beforeId)
            }
          }}
          onDelete={() => {
            const target = workspaceActionTarget
            if (target !== undefined) onWorkspaceActionDelete(target)
          }}
        />
      )}

      {appMenuOpen && (
        <Modal
          visible
          transparent
          animationType="fade"
          statusBarTranslucent
          onRequestClose={onCloseAppMenu}
        >
          <View style={{ flex: 1 }}>
            <HomeActionsMenu
              anchor={appMenuAnchor}
              visible
              onClose={onCloseAppMenu}
              onPlugins={() => {
                onCloseAppMenu()
                onOpenPlugins?.()
              }}
              pluginsDisabled={!connected || onOpenPlugins === undefined}
              onAutomationTasks={() => {
                onCloseAppMenu()
                if (onOpenAutomationTasks) {
                  onOpenAutomationTasks()
                } else {
                  Alert.alert(strings.automation.title, strings.automation.empty)
                }
              }}
              onSwitchServer={onOpenServerSwitcher === undefined ? undefined : () => {
                onCloseAppMenu()
                onOpenServerSwitcher()
              }}
              switchServerSubtitle={serverSwitcherSubtitle}
              onSettings={inline ? undefined : () => {
                onCloseAppMenu()
                onOpenSettings?.()
              }}
              onAbout={() => {
                onCloseAppMenu()
                onOpenAbout?.()
              }}
            />
          </View>
        </Modal>
      )}
    </>
  )
}
