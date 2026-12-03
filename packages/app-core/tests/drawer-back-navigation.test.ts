import { describe, expect, it } from 'vitest'
import { resolveDrawerHeaderBack, shouldAllowDrawerClose } from '../src/lib/gated-store'
import {
  popNavigationState,
  resetNavigationState,
  resolveConnectingCompletionTarget,
  resolveDeviceSelectionTransition,
  resolveStepBackAction,
  resolveWorkspaceSwitchTarget,
  type NavigationState,
} from '../src/lib/navigation'

function applyStepBack(state: NavigationState, freshId: number): NavigationState {
  return resolveStepBackAction(state.stack.length) === 'pop'
    ? popNavigationState(state)
    : resetNavigationState(state, { name: 'chat' }, freshId)
}

describe('drawer header back navigation', () => {
  it('closes an unlocked overlay drawer and blocks a locked cold-start overlay drawer', () => {
    expect(resolveDrawerHeaderBack({ inline: false, dismissible: true })).toBe('close-overlay')
    expect(resolveDrawerHeaderBack({ inline: false, dismissible: false })).toBe('blocked')

    expect(shouldAllowDrawerClose({
      inline: false,
      open: true,
      closing: false,
      dismissible: true,
      force: false,
    })).toBe(true)

    expect(shouldAllowDrawerClose({
      inline: false,
      open: true,
      closing: false,
      dismissible: false,
      force: false,
    })).toBe(false)
  })

  it('delegates inline header back to the parent navigator regardless of overlay dismissible state', () => {
    expect(resolveDrawerHeaderBack({ inline: true, dismissible: false })).toBe('notify-inline')
    expect(resolveDrawerHeaderBack({ inline: true, dismissible: true })).toBe('notify-inline')
  })
})

describe('workspace route stack and back navigation', () => {
  it('pops nested connecting/remote-hosts state transitions and resets isolated stacks to chat', () => {
    const nested: NavigationState = {
      stack: [
        { id: 1, route: { name: 'chat' } },
        { id: 2, route: { name: 'remote-hosts' } },
        { id: 3, route: { name: 'connecting', deviceId: 'host-1', focusWorkspaceKey: 'posix:/repo' } },
      ],
    }
    const poppedConnecting = applyStepBack(nested, 9)
    expect(poppedConnecting).toEqual({
      stack: [
        { id: 1, route: { name: 'chat' } },
        { id: 2, route: { name: 'remote-hosts' } },
      ],
      exiting: undefined,
    })

    const poppedRemoteHosts = applyStepBack(poppedConnecting, 10)
    expect(poppedRemoteHosts).toEqual({
      stack: [{ id: 1, route: { name: 'chat' } }],
      exiting: { id: 2, route: { name: 'remote-hosts' }, index: 1 },
    })

    const isolatedRemoteHosts: NavigationState = {
      stack: [{ id: 4, route: { name: 'remote-hosts' } }],
    }
    expect(applyStepBack(isolatedRemoteHosts, 11)).toEqual({
      stack: [{ id: 11, route: { name: 'chat' } }],
      exiting: undefined,
    })

    const isolatedChat: NavigationState = {
      stack: [{ id: 1, route: { name: 'chat' } }],
    }
    expect(applyStepBack(isolatedChat, 12)).toEqual({
      stack: [{ id: 1, route: { name: 'chat' } }],
      exiting: undefined,
    })
  })

  it('resolves device selection transitions across connected, offline trusted, online trusted, and detail flows', () => {
    expect(resolveDeviceSelectionTransition({
      deviceId: 'host-1',
      trusted: true,
      online: true,
      selectedDeviceId: 'host-1',
      connectionPhase: 'connected',
    })).toEqual({ kind: 'reset-chat' })

    expect(resolveDeviceSelectionTransition({
      deviceId: 'host-2',
      trusted: true,
      online: false,
      selectedDeviceId: 'host-1',
      connectionPhase: 'connected',
    })).toEqual({ kind: 'select-offline-chat' })

    expect(resolveDeviceSelectionTransition({
      deviceId: 'host-2',
      trusted: true,
      online: true,
      selectedDeviceId: 'host-2',
      connectionPhase: 'disconnected',
    })).toEqual({ kind: 'push', route: { name: 'connecting', deviceId: 'host-2' } })

    expect(resolveDeviceSelectionTransition({
      deviceId: 'host-3',
      trusted: false,
      online: true,
      selectedDeviceId: 'host-1',
      connectionPhase: 'connected',
    })).toEqual({ kind: 'push', route: { name: 'device', deviceId: 'host-3' } })
  })

  it('routes connecting completion targets in priority order including workspace shortcuts', () => {
    expect(resolveConnectingCompletionTarget({
      name: 'connecting',
      deviceId: 'host-1',
      openAttentionInbox: true,
      sessionId: 'sess-1',
      focusWorkspaceKey: 'posix:/repo',
    })).toEqual({ kind: 'attention-inbox', token: undefined })

    expect(resolveConnectingCompletionTarget({
      name: 'connecting',
      deviceId: 'host-1',
      attentionToken: 'attn-1',
      sessionId: 'sess-1',
    })).toEqual({ kind: 'attention-inbox', token: 'attn-1' })

    expect(resolveConnectingCompletionTarget({
      name: 'connecting',
      deviceId: 'host-1',
      sessionId: 'sess-1',
      focusWorkspaceKey: 'posix:/repo',
    })).toEqual({ kind: 'known-session', sessionId: 'sess-1', sessionMode: 'agent' })

    expect(resolveConnectingCompletionTarget({
      name: 'connecting',
      deviceId: 'host-1',
      focusWorkspaceKey: 'posix:/repo',
    })).toEqual({ kind: 'workspace-shortcut', workspaceKey: 'posix:/repo' })

    expect(resolveConnectingCompletionTarget({
      name: 'connecting',
      deviceId: 'host-1',
    })).toEqual({ kind: 'home-chat' })
  })

  it('switches chat workspace entry points between explicit workspaces callback and sessions drawer fallback', () => {
    expect(resolveWorkspaceSwitchTarget({
      hasWorkspacesCallback: true,
      focusWorkspaceKey: 'posix:/workspace/app',
    })).toEqual({ action: 'open-workspaces', focusWorkspaceKey: 'posix:/workspace/app' })

    expect(resolveWorkspaceSwitchTarget({
      hasWorkspacesCallback: true,
      focusWorkspaceKey: undefined,
    })).toEqual({ action: 'open-workspaces', focusWorkspaceKey: undefined })

    expect(resolveWorkspaceSwitchTarget({
      hasWorkspacesCallback: false,
      focusWorkspaceKey: 'posix:/workspace/app',
    })).toEqual({ action: 'open-sessions-drawer' })
  })
})
