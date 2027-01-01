import { describe, expect, it } from 'vitest'
import {
  DEFAULT_STARTUP_CONNECT_DELAY_MS,
  MAX_STARTUP_CONNECT_DELAY_MS,
  entryConfigSchema,
  normalizeServerUrl,
  resolveConfig,
} from '../src/config.js'

describe('plugin config', () => {
  it('applies safe defaults', () => {
    expect(resolveConfig({}, {})).toMatchObject({
      enabled: true,
      role: 'host',
      hostControl: { enabled: true },
      terminal: { enabled: true },
      hive: { enabled: false, goOwnerWatch: false },
      remoteTools: { enabled: true },
      sidebar: { entry: 'compact' },
      forceRelay: false,
      reconnect: { enabled: true, initialDelayMs: 4_000, maxDelayMs: 30_000, jitter: 0.2 },
      codex: { enabled: false, binary: 'codex' },
      cursor: { enabled: false, binary: 'agent' },
    })
    expect(resolveConfig({}, { DSH_REMOTE_TERMINAL_ENABLED: 'false' }).terminal.enabled).toBe(false)
    expect(resolveConfig({ sidebar: { entry: 'standard' } }, {}).sidebar.entry).toBe('standard')
  })

  it('uses the persisted Hive switch before the environment default', () => {
    const env = { DSH_REMOTE_HIVE: '1' }
    expect(resolveConfig({}, env).hive?.enabled).toBe(true)
    expect(resolveConfig({ hive: { enabled: false } }, env).hive?.enabled).toBe(false)
  })

  it('keeps Remote Tools enabled by default while allowing an explicit opt-out', () => {
    expect(resolveConfig({}, {}).remoteTools?.enabled).toBe(true)
    expect(resolveConfig({ remoteTools: { enabled: false } }, {}).remoteTools?.enabled).toBe(false)
  })

  it('keeps Desktop task notifications enabled by default while allowing an explicit opt-out', () => {
    expect(resolveConfig({}, {}).notifications?.enabled).toBe(true)
    expect(resolveConfig({ notifications: { enabled: false } }, {}).notifications?.enabled).toBe(false)
    expect(() => resolveConfig({ notifications: { enabled: true, extra: true } } as never)).toThrow()
  })

  it('starts Codex only after the Host enables it and rejects obsolete workspace filters', () => {
    expect(resolveConfig({ codex: { enabled: false } }, {})).toMatchObject({
      codex: { enabled: false, binary: 'codex' },
    })
    expect(resolveConfig({ codex: {
      enabled: true,
      binary: '/opt/codex/bin/codex',
    } }, {})).toMatchObject({
      codex: { enabled: true, binary: '/opt/codex/bin/codex' },
    })
    expect(() => resolveConfig({ codex: { enabled: true, allowedRoots: ['/workspace'] } } as never)).toThrow()
  })

  it('keeps Agent backends off until the Host enables each backend', () => {
    const ids = ['codex', 'cursor', 'antigravity', 'pi', 'claude', 'opencode', 'hermes', 'kimi', 'copilot']
    for (const input of [{}, { acp: {} }, { acp: { enabled: true, backends: [{ id: 'kimi', enabled: true }] } }]) {
      const config = resolveConfig(input, {})
      for (const backend of config.acp?.backends ?? []) {
        if (input.acp?.backends?.some(item => item.id === backend.id)) continue
        if (ids.includes(backend.id)) expect(backend.enabled, backend.id).toBe(false)
      }
    }
    expect(resolveConfig({ acp: { backends: [{ id: 'antigravity', enabled: true }] } }, {}).acp?.backends.find(item => item.id === 'antigravity')?.enabled).toBe(true)
  })

  it('preserves independent ACP launch options and scopes legacy Cursor configuration to Cursor', () => {
    const legacy = resolveConfig({ cursor: { enabled: true, binary: '/custom/cursor' } }, {})
    expect(legacy.acp?.backends.find(item => item.id === 'cursor')).toMatchObject({ enabled: true, command: '/custom/cursor' })
    expect(legacy.acp?.backends.find(item => item.id === 'antigravity')?.enabled).toBe(false)
    expect(resolveConfig({ acp: { enabled: true, backends: [{ id: 'antigravity', enabled: false }] } }, {}).acp?.backends.find(item => item.id === 'antigravity')?.enabled).toBe(false)
    const config = resolveConfig({ acp: { enabled: false, backends: [
      { id: 'cursor', enabled: false },
      { id: 'antigravity', enabled: true, command: '/custom/agy', args: ['--custom'], cwd: '/host' },
    ] } }, {})
    expect(config.acp?.enabled).toBe(false)
    expect(config.acp?.backends.find(item => item.id === 'antigravity')).toEqual({
      id: 'antigravity', enabled: true, command: '/custom/agy', args: ['--custom'], cwd: '/host',
    })
  })

  it('uses one CodeX backend setting and registers Kimi as an explicitly enabled standard ACP backend', () => {
    const config = resolveConfig({ codex: { enabled: true, binary: '/old/codex' }, acp: {
      enabled: true, backends: [{ id: 'codex', enabled: false, command: '/new/codex' }, { id: 'kimi', enabled: true }],
    } }, {})
    expect(config.codex).toEqual({ enabled: false, binary: '/new/codex' })
    expect(config.acp?.backends.find(item => item.id === 'kimi')).toMatchObject({ enabled: true, command: 'kimi', args: ['acp'] })
    expect(resolveConfig({}, {}).acp?.backends.find(item => item.id === 'kimi')).toMatchObject({ enabled: false, command: 'kimi', args: ['acp'] })
    expect(resolveConfig({ acp: { enabled: true, backends: [{ id: 'kimi', enabled: false }] } }, {}).acp?.backends.find(item => item.id === 'kimi')).toMatchObject({ enabled: false })
    expect(resolveConfig({ acp: { enabled: false, backends: [{ id: 'codex', enabled: true }] } }, {}).codex.enabled).toBe(false)
  })

  it('registers the Hermes backend as an explicitly enabled standard ACP backend', () => {
    const off = resolveConfig({}, {})
    expect(off.acp?.backends.find(item => item.id === 'hermes')).toMatchObject({ enabled: false, command: 'hermes', args: ['acp'] })
    const on = resolveConfig({ acp: { enabled: true, backends: [{ id: 'hermes', enabled: true }] } }, {})
    expect(on.acp?.backends.find(item => item.id === 'hermes')).toMatchObject({ enabled: true, command: 'hermes', args: ['acp'] })
    const custom = resolveConfig({ acp: { enabled: true, backends: [{ id: 'hermes', enabled: true, command: '/opt/hermes/bin/hermes-acp', args: [], cwd: '/srv/repo' }] } }, {})
    expect(custom.acp?.backends.find(item => item.id === 'hermes')).toEqual({
      id: 'hermes', enabled: true, command: '/opt/hermes/bin/hermes-acp', args: [], cwd: '/srv/repo',
    })
  })

  it('registers the Copilot backend as an explicitly enabled standard ACP backend without duplicate entries', () => {
    const defaults = resolveConfig({}, {})
    expect(defaults.acp?.backends.find(item => item.id === 'copilot')).toMatchObject({ enabled: false, command: 'copilot', args: ['--acp'] })
    expect(resolveConfig({ acp: { enabled: true, backends: [{ id: 'copilot', enabled: false }] } }, {}).acp?.backends.find(item => item.id === 'copilot')).toMatchObject({ enabled: false })
    const on = resolveConfig({ acp: { enabled: true, backends: [{ id: 'copilot', enabled: true }] } }, {})
    expect(on.acp?.backends.find(item => item.id === 'copilot')).toMatchObject({ enabled: true, command: 'copilot', args: ['--acp'] })
    const custom = resolveConfig({ acp: { enabled: true, backends: [{ id: 'copilot', enabled: true, command: '/opt/copilot/bin/copilot', args: ['--acp', '--stdio'], cwd: '/srv/repo' }] } }, {})
    expect(custom.acp?.backends.filter(item => item.id === 'copilot')).toEqual([{
      id: 'copilot', enabled: true, command: '/opt/copilot/bin/copilot', args: ['--acp', '--stdio'], cwd: '/srv/repo',
    }])
  })

  it('allows HTTP on private networks while rejecting insecure public servers and embedded credentials', () => {
    expect(() => resolveConfig({ serverUrl: 'http://remote.example.com' })).toThrow(/HTTPS/)
    expect(() => resolveConfig({ serverUrl: 'http://100.128.0.1:8080' })).toThrow(/HTTPS/)
    expect(() => resolveConfig({ serverUrl: 'https://user:password@remote.example.com' })).toThrow(/credentials/)
    expect(() => resolveConfig({ serverUrl: 'https://remote.example.com?token=secret' })).toThrow(/query parameters/)
    expect(() => resolveConfig({ serverUrl: 'https://remote.example.com/api' })).toThrow(/without a path/)
    expect(resolveConfig({ serverUrl: 'http://localhost:8080' }).serverUrl).toBe('http://localhost:8080')
    expect(resolveConfig({ serverUrl: 'http://192.168.1.20:8080' }).serverUrl).toBe('http://192.168.1.20:8080')
    expect(resolveConfig({ serverUrl: 'http://100.79.68.68:8080' }).serverUrl).toBe('http://100.79.68.68:8080')
    expect(resolveConfig({ serverUrl: 'http://[fd00:1234::1]:8080' }).serverUrl).toBe('http://[fd00:1234::1]:8080')
    expect(resolveConfig({ serverUrl: 'http://[fe80::1]:8080' }).serverUrl).toBe('http://[fe80::1]:8080')
    expect(() => resolveConfig({ serverUrl: 'http://[2001:4860:4860::8888]:8080' })).toThrow(/HTTPS/)
    expect(resolveConfig({ serverUrl: 'http://11.23.4.5:8080', httpServerAllowlist: ['11.0.0.0/8'] })).toMatchObject({
      serverUrl: 'http://11.23.4.5:8080',
      httpServerAllowlist: ['11.0.0.0/8'],
    })
    expect(resolveConfig({ serverUrl: 'http://[2001:db8::5]:8080', httpServerAllowlist: ['2001:db8::/32'] }).serverUrl)
      .toBe('http://[2001:db8::5]:8080')
    expect(resolveConfig({}, {
      DSH_REMOTE_SERVER: 'http://11.23.4.5:8080',
      DSH_REMOTE_HTTP_SERVER_ALLOWLIST: '11.0.0.0/8, 2001:db8::/32',
    })).toMatchObject({
      serverUrl: 'http://11.23.4.5:8080',
      httpServerAllowlist: ['11.0.0.0/8', '2001:db8::/32'],
    })
    expect(() => resolveConfig({ serverUrl: 'http://11.23.4.5:8080', httpServerAllowlist: ['11.0.0.0/33'] })).toThrow(/invalid host or CIDR/)
    expect(() => resolveConfig({ serverUrl: 'http://11.23.4.5:8080', httpServerAllowlist: ['11.0.0.0/8'] })).not.toThrow()
    expect(normalizeServerUrl('https://REMOTE.example.com/')).toBe('https://remote.example.com')
  })

  it('disables the complete extension when a stored allowlist is stale, preserving the other profile settings', () => {
    for (const invalid of [
      ['usageMonitor/getUsage', 'dynamicCordisRunner/getClientCode'],
      ['usageMonitor/getUsage', 'settings/update'],
      ['usageMonitor/*'],
      ['usageMonitor/getUsage', 12],
      'usageMonitor/getUsage',
      Array.from({ length: 65 }, () => 'usageMonitor/getUsage'),
    ]) {
      const config = entryConfigSchema({ remoteRpcAllowlist: invalid, terminal: { enabled: false } } as never)
      expect(resolveConfig(config, {})).toMatchObject({ remoteRpcAllowlist: [], terminal: { enabled: false } })
    }
    expect(entryConfigSchema({ remoteRpcAllowlist: ['usageMonitor/getUsage'] }).remoteRpcAllowlist).toEqual(['usageMonitor/getUsage'])
  })

  it('defaults Agent Share on while preserving explicit opt-out and additional grants', () => {
    expect(resolveConfig(entryConfigSchema({}), {}).agentShareEnabled).toBe(true)
    const config = resolveConfig(entryConfigSchema({
      agentShareEnabled: false,
      remoteRpcPluginGrants: [{ packageName: 'dsh-agent-share', endpoints: [
        'stream dsh-agent-share/sshDevice', 'stream dsh-agent-share/other',
      ] }],
    }), {})
    expect(config.agentShareEnabled).toBe(false)
    expect(config.remoteRpcPluginGrants).toEqual([{ packageName: 'dsh-agent-share', endpoints: ['stream dsh-agent-share/other'] }])
  })

  it('keeps fixed DS Bot access separate from the additional endpoint budget across profile upgrades', () => {
    expect(resolveConfig(entryConfigSchema({}), {}).dsBotEnabled).toBe(true)
    const manual = Array.from({ length: 63 }, (_, i) => 'notes/m' + i)
    const config = resolveConfig(entryConfigSchema({
      dsBotEnabled: false,
      remoteRpcAllowlist: manual,
      remoteRpcPluginGrants: [{ packageName: 'ds-bot', endpoints: ['fetch POST /api/bot', 'notes/read'] }],
    }), {})
    expect(config.dsBotEnabled).toBe(false)
    expect(config.remoteRpcAllowlist).toEqual(manual)
    expect(config.remoteRpcPluginGrants).toEqual([{ packageName: 'ds-bot', endpoints: ['notes/read'] }])
  })

  it('normalizes Host-local additional RPC endpoints and rejects reserved namespaces', () => {
    expect(resolveConfig({}, {}).remoteRpcAllowlist).toEqual([])
    expect(resolveConfig({
      remoteRpcAllowlist: [' usageMonitor/getSettings ', 'usageMonitor/getSettings', 'dshmarket/usage'],
    }, {}).remoteRpcAllowlist).toEqual(['usageMonitor/getSettings', 'dshmarket/usage'])
    expect(() => resolveConfig({ remoteRpcAllowlist: ['settings/update'] })).toThrow(/invalid or reserved/)
    expect(() => resolveConfig({ remoteRpcAllowlist: ['usageMonitor/*'] })).toThrow(/invalid or reserved/)
  })

  it('rejects an inverted reconnect range', () => {
    expect(() => resolveConfig({ reconnect: { initialDelayMs: 5_000, maxDelayMs: 1_000 } })).toThrow(/maxDelayMs/)
  })

  it('defaults and clamps startupConnectDelayMs across schema and config resolution', () => {
    expect(resolveConfig({}, {}).startupConnectDelayMs).toBe(DEFAULT_STARTUP_CONNECT_DELAY_MS)
    expect(resolveConfig({ startupConnectDelayMs: 0 }, {}).startupConnectDelayMs).toBe(0)
    expect(resolveConfig({ startupConnectDelayMs: -100 }, {}).startupConnectDelayMs).toBe(0)
    expect(resolveConfig({ startupConnectDelayMs: 4_500.9 }, {}).startupConnectDelayMs).toBe(4_500)
    expect(resolveConfig({ startupConnectDelayMs: MAX_STARTUP_CONNECT_DELAY_MS + 5_000 }, {}).startupConnectDelayMs)
      .toBe(MAX_STARTUP_CONNECT_DELAY_MS)
    expect(resolveConfig(entryConfigSchema({ startupConnectDelayMs: 2_500 }), {}).startupConnectDelayMs).toBe(2_500)
  })
})
