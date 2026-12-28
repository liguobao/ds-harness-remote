import { describe, expect, it } from 'vitest'
import { ALLOWED_HOST_CARRIER_DISPATCH_EXACT, ALLOWED_HOST_CARRIER_DISPATCH_PREFIXES } from '../src/acp/virtual-rpc-router.js'
import { HARNESS_REMOTE_ALLOWLIST } from '../src/harness-remote-bridge.js'
import {
  isAdditionalRemoteRpcEndpointAllowed,
  isValidAdditionalRemoteRpcEndpoint,
  MAX_ADDITIONAL_REMOTE_RPC_ENDPOINTS,
  normalizeRemoteRpcAllowlist,
  RESERVED_REMOTE_RPC_NAMESPACES,
} from '../src/remote-rpc-allowlist.js'

describe('remoteRpcAllowlist', () => {
  it('normalizes exact third-party endpoints and de-duplicates', () => {
    expect(normalizeRemoteRpcAllowlist(undefined)).toEqual([])
    expect(normalizeRemoteRpcAllowlist([
      ' usageMonitor/getSettings ',
      'usageMonitor/getSettings',
      'dshmarket/usage',
    ])).toEqual(['usageMonitor/getSettings', 'dshmarket/usage'])
  })

  it('rejects wildcards, malformed names, prototype keys, limits, and non-strings', () => {
    for (const invalid of [
      '',
      'usageMonitor',
      'usageMonitor/',
      '/getSettings',
      'usageMonitor/get/Settings',
      'usageMonitor/*',
      'usageMonitor/get settings',
      'usageMonitor/get\tSettings',
      '__proto__/x',
      'usageMonitor/constructor',
      'prototype/x',
      `${'a'.repeat(65)}/x`,
      `x/${'a'.repeat(65)}`,
    ]) {
      expect(isValidAdditionalRemoteRpcEndpoint(invalid), invalid).toBe(false)
    }
    expect(() => normalizeRemoteRpcAllowlist('usageMonitor/getSettings')).toThrow(TypeError)
    expect(() => normalizeRemoteRpcAllowlist([42])).toThrow(TypeError)
    expect(() => normalizeRemoteRpcAllowlist(
      Array.from({ length: MAX_ADDITIONAL_REMOTE_RPC_ENDPOINTS + 1 }, (_, index) => `plugin${index}/method`),
    )).toThrow(TypeError)
  })

  it('hard-denies every built-in namespace and reserved prefix', () => {
    const builtinNamespaces = new Set([
      ...HARNESS_REMOTE_ALLOWLIST,
      ...ALLOWED_HOST_CARRIER_DISPATCH_PREFIXES,
      ...ALLOWED_HOST_CARRIER_DISPATCH_EXACT,
    ].map(endpoint => endpoint.split('/')[0]!.toLowerCase()))
    for (const namespace of builtinNamespaces) {
      expect(RESERVED_REMOTE_RPC_NAMESPACES.has(namespace), namespace).toBe(true)
    }
    for (const endpoint of [
      'settings/update',
      'dynamicCordisRunner/getClientCode',
      'DYNAMICCORDISRUNNER/inventory',
      'pluginMarket/install',
      'pluginRegistryProbe/probe',
      'account/logout',
      'connectorAccounts/configure',
      'ds-remote/status',
      'approval/allow',
      'fs/write',
      'desktop/open',
      'shell/run',
      'Settings/mutate',
      'pluginManager/setPluginEnabled',
      'session/list',
      'execHostOption/connect',
      'worktreeUi/requestWorktree',
      'workspace/updateEnvironment',
      'terminal/write',
      'workspaceFiles/read',
      'dsBot/call',
      'ds-harness-remote/status',
      'dsh-remote/status',
      'remoteUploads/upload',
      'remoteImages/upload',
      '$events/result',
      'agentBackends/call',
      'actionCards/act',
      'subagent/history',
      'subagent/unknown',
      'Subagent/history',
      'SUBAGENT/unknown',
    ]) {
      expect(() => normalizeRemoteRpcAllowlist([endpoint]), endpoint).toThrow(TypeError)
    }
    expect(isValidAdditionalRemoteRpcEndpoint('usageMonitor/getSettings')).toBe(true)
  })

  it('re-validates at use time and rejects non-allowlisted endpoints', () => {
    const allowlist = new Set(['usageMonitor/getSettings', 'session/list'])
    expect(isAdditionalRemoteRpcEndpointAllowed('usageMonitor/getSettings', allowlist)).toBe(true)
    expect(isAdditionalRemoteRpcEndpointAllowed('session/list', allowlist)).toBe(false)
    expect(isAdditionalRemoteRpcEndpointAllowed('usageMonitor/other', allowlist)).toBe(false)
    expect(isAdditionalRemoteRpcEndpointAllowed('usageMonitor/getSettings', undefined)).toBe(false)
  })
})
