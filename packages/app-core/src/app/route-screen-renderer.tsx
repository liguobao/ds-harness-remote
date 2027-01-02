import type { ReactNode } from 'react'
import type { AppRoute } from '../lib/navigation'
import { AboutScreen } from '../screens/about-screen'
import { ChatAppearanceScreen } from '../screens/chat-appearance-screen'
import { ChatScreen } from '../screens/chat-screen'
import { ConnectionScreen, DeviceDetailScreen } from '../screens/device-screens'
import { DiagnosticsScreen } from '../screens/diagnostics-screen'
import { RemoteHostsScreen } from '../screens/remote-hosts-screen'
import { SettingsScreen } from '../screens/settings-screen'
import { ServerSetupScreen } from '../screens/setup-screens'
import { UsageQuotaScreen } from '../screens/usage-quota/usage-quota-screen'
import { browsePreference, saveHostMode } from '../services/browse-memory'
import { openMembershipPlan } from '../services/membership'
import type { RemoteDevice } from '../types'
import { SettingsLayoutContext } from '../ui/components'
import type { useDeepLinksAndShare } from './use-deep-links-and-share'
import type { useNavigationStack } from './use-navigation-stack'
import type { useSessionRouting } from './use-session-routing'

const noop = () => {}

function settingsPage(content: ReactNode) {
  return <SettingsLayoutContext.Provider value="page">{content}</SettingsLayoutContext.Provider>
}

export interface RenderRouteScreenParams {
  entry: AppRoute
  index: number
  active: boolean
  exiting: boolean
  nav: ReturnType<typeof useNavigationStack>
  routing: ReturnType<typeof useSessionRouting>
  deepLinks: ReturnType<typeof useDeepLinksAndShare>
  serverEditorOpen: boolean
  setServerEditorOpen: (open: boolean) => void
  autoConnectHost: boolean
  botMode: boolean
  hostScope: string
  selectedDevice?: RemoteDevice
  suppressAutoSelect: boolean
  resolveDeviceForRoute: (target: AppRoute) => RemoteDevice | undefined
  renderMissingRoute: (onBack: () => void) => ReactNode
  openHomeMenu: () => void
  setHostSwitcherOpen: (open: boolean) => void
  setAttentionInboxOpen: (open: boolean) => void
  setSigningOut: (signingOut: boolean) => void
}

export function renderRouteScreen({
  entry,
  index,
  active,
  exiting,
  nav,
  routing,
  deepLinks,
  serverEditorOpen,
  setServerEditorOpen,
  autoConnectHost,
  botMode,
  hostScope,
  selectedDevice,
  suppressAutoSelect,
  resolveDeviceForRoute,
  renderMissingRoute,
  openHomeMenu,
  setHostSwitcherOpen,
  setAttentionInboxOpen,
  setSigningOut,
}: RenderRouteScreenParams): ReactNode {
  switch (entry.name) {
    case 'server':
      return (
        <ServerSetupScreen
          serverExpanded={serverEditorOpen}
          setServerExpanded={setServerEditorOpen}
          onMore={openHomeMenu}
          onBack={index > 0 ? nav.pop : undefined}
          onComplete={() => {
            deepLinks.autoRestored.current = false
            nav.reset({ name: 'chat' })
          }}
        />
      )
    case 'remote-hosts':
      return (
        <RemoteHostsScreen
          onBack={nav.backFromRemoteHosts}
          onSelectDevice={routing.openDevice}
          onOpenDeviceDetail={device => nav.push({ name: 'device', deviceId: device.deviceId })}
          onSignedOut={() => nav.reset({ name: 'server' })}
          autoConnectHost={autoConnectHost}
          onToggleAutoConnectHost={value => browsePreference({ autoConnectHost: value })}
        />
      )
    case 'connecting': {
      const entryDevice = resolveDeviceForRoute(entry)
      if (entryDevice === undefined) return renderMissingRoute(() => nav.reset({ name: 'chat' }))
      return (
        <ConnectionScreen
          manual={entry.manual && !exiting}
          device={entryDevice}
          onBack={exiting ? noop : () => {
            if (nav.routes.length > 1) nav.pop()
            else nav.reset({ name: 'chat' })
          }}
          onConnected={exiting ? noop : () => {
            if (deepLinks.finishInboundShareDevicePick()) return
            if (entry.openAttentionInbox || entry.attentionToken !== undefined) {
              void routing.openAttentionTarget({ token: entry.attentionToken })
            } else if (entry.sessionId !== undefined) {
              void routing.openKnownSession(entry.sessionId, entry.sessionMode ?? 'agent')
            } else if (entry.focusWorkspaceKey === undefined) {
              nav.goHomeChat()
            } else {
              void routing.openShortcutSession(entry.focusWorkspaceKey)
            }
          }}
        />
      )
    }
    case 'device': {
      const entryDevice = resolveDeviceForRoute(entry)
      if (entryDevice === undefined) return renderMissingRoute(() => nav.reset({ name: 'chat' }))
      return (
        <DeviceDetailScreen
          active={active}
          device={entryDevice}
          onBack={nav.pop}
          onConnect={() => nav.replace({ name: 'connecting', deviceId: entryDevice.deviceId, manual: true })}
          onOpenMembershipPlan={openMembershipPlan}
          onWorkspaces={nav.goHomeChat}
        />
      )
    }
    case 'chat':
      return (
        <ChatScreen
          active={active}
          suppressAutoSelect={suppressAutoSelect}
          botMode={botMode}
          externalOpenRevision={entry.externalOpenRevision}
          inboundSharePickRevision={deepLinks.inboundSharePickRevision}
          inboundSharePickPhase={deepLinks.inboundSharePickPhase}
          botConversationId={entry.botConversationId}
          onBotModeChange={next => {
            saveHostMode(hostScope, next ? 'bot' : 'agent')
            nav.updateChatBotConversation(undefined)
          }}
          onSelectBot={botConversationId => nav.updateChatBotConversation(botConversationId)}
          onBack={nav.pop}
          onOpenHostSwitcher={() => setHostSwitcherOpen(true)}
          onOpenAttentionInbox={() => setAttentionInboxOpen(true)}
          onOpenUsageQuota={() => nav.push({ name: 'usage-quota' })}
          onOpenSettings={() => nav.push({ name: 'settings' })}
          onOpenAbout={() => nav.push({ name: 'about' })}
          onOpenDeviceInfo={() => {
            if (selectedDevice !== undefined) nav.push({ name: 'device', deviceId: selectedDevice.deviceId })
            else setHostSwitcherOpen(true)
          }}
        />
      )
    case 'settings':
      return settingsPage(
        <SettingsScreen
          active={active}
          page={entry.page ?? 'root'}
          botGroup={entry.botGroup}
          botTab={entry.botTab}
          onNavigate={(page, botTab, botGroup) => nav.push({ name: 'settings', page, botTab, botGroup })}
          onSelectSection={nav.replaceSettingsSection}
          onExitSettings={nav.exitSettings}
          onBack={nav.pop}
          onSigningOutChange={setSigningOut}
          onReset={() => nav.reset({ name: 'server' })}
        />
      )
    case 'usage-quota':
      return <UsageQuotaScreen active={active} onBack={nav.pop} />
    case 'appearance':
      return settingsPage(
        <ChatAppearanceScreen
          active={active}
          onBack={nav.pop}
          onOpenPicker={picker => nav.push({ name: 'settings', page: `picker:${picker}` })}
        />
      )
    case 'diagnostics':
      return settingsPage(<DiagnosticsScreen onBack={nav.pop} />)
    case 'about':
      return settingsPage(<AboutScreen onBack={nav.pop} />)
  }
}
