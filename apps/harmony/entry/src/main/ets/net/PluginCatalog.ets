import { asArray, asRecord, jsonStr } from '../protocol/Types';

export type HarmonyWorkspaceMode = 'agent' | 'plugin:ds-bot' | 'plugin:grind';
export type HarmonyPluginRole = 'workspace' | 'inline' | '';
export type HarmonyPluginReadiness =
  | 'ready'
  | 'host-auth-required'
  | 'disabled'
  | 'not-installed'
  | 'host-upgrade-required'
  | 'offline';

export class RemotePluginAccessEntry {
  id: string = '';
  packageName: string = '';
  installed: boolean = false;
  enabled: boolean = false;
  remoteEnabled: boolean = false;
  status: string = 'not-installed';
  capability: string = '';
}

const VALID_ACCESS_STATUSES: Set<string> = new Set([
  'ready',
  'host-auth-required',
  'disabled',
  'not-installed',
]);

const FORBIDDEN_KEYS: Set<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const KNOWN_WORKSPACE_PLUGIN_IDS: Set<string> = new Set([
  'ds-bot',
  'grind',
]);

export function parseWorkspaceMode(value: Object | string | undefined): HarmonyWorkspaceMode {
  if (typeof value !== 'string') {
    return 'agent';
  }
  if (value === 'agent') {
    return 'agent';
  }
  // Backward compatibility: migrate legacy 'bot' mode to 'plugin:ds-bot'.
  if (value === 'bot') {
    return 'plugin:ds-bot';
  }
  if (value.startsWith('plugin:')) {
    const id: string = value.slice('plugin:'.length);
    if (KNOWN_WORKSPACE_PLUGIN_IDS.has(id)) {
      return value as HarmonyWorkspaceMode;
    }
  }
  return 'agent';
}

export function pluginIdFromWorkspaceMode(mode: string): string {
  const normalized: HarmonyWorkspaceMode = parseWorkspaceMode(mode);
  if (normalized === 'agent') {
    return '';
  }
  return normalized.slice('plugin:'.length);
}

export function classifyAdaptedPluginRole(packageName: string): HarmonyPluginRole {
  if (packageName === 'ds-bot' || packageName === 'dsh-grind' || packageName === 'dsh-diagnostic-tutor') {
    return 'workspace';
  }
  if (packageName === 'deepseek-harness-intelligent-ui' || packageName === 'timeline') {
    return 'inline';
  }
  return '';
}

export function isRemoteAdaptedPluginPackage(packageName: string): boolean {
  return classifyAdaptedPluginRole(packageName).length > 0;
}

function hasForbiddenOwnKey(record: Record<string, Object>): boolean {
  const keys: string[] = Object.keys(record);
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key)) {
      return true;
    }
  }
  return false;
}

/**
 * Parse the optional read-only `pluginAccess` field from `harness.transport.describe`.
 * Returns `undefined` when omitted (legacy Host) or invalid.
 */
export function parseRemotePluginAccess(
  raw: Object | undefined,
): Map<string, RemotePluginAccessEntry> | undefined {
  const root: Record<string, Object> | undefined = asRecord(raw);
  if (root === undefined || hasForbiddenOwnKey(root)) {
    return undefined;
  }
  const list: Object[] | undefined = asArray(root['plugins']);
  if (list === undefined || list.length > 32) {
    return undefined;
  }
  const out: Map<string, RemotePluginAccessEntry> = new Map<string, RemotePluginAccessEntry>();
  for (const item of list) {
    const rec: Record<string, Object> | undefined = asRecord(item);
    if (rec === undefined || hasForbiddenOwnKey(rec)) {
      continue;
    }
    const id: string = jsonStr(rec, 'id', '');
    if (id.length === 0 || FORBIDDEN_KEYS.has(id) || out.has(id)) {
      continue;
    }
    const status: string = jsonStr(rec, 'status', '');
    if (!VALID_ACCESS_STATUSES.has(status)) {
      continue;
    }
    const entry: RemotePluginAccessEntry = new RemotePluginAccessEntry();
    entry.id = id;
    entry.packageName = jsonStr(rec, 'packageName', '');
    entry.installed = rec['installed'] === true;
    entry.enabled = rec['enabled'] === true;
    entry.remoteEnabled = rec['remoteEnabled'] === true;
    entry.status = status;
    entry.capability = jsonStr(rec, 'capability', '');
    out.set(id, entry);
  }
  return out;
}

/**
 * Resolve plugin readiness on HarmonyOS without probing:
 * - Disconnected -> `'offline'`
 * - New Host (`pluginAccess !== undefined`) -> reported status or `'not-installed'`
 * - Legacy Host (`pluginAccess === undefined`):
 *   - `ds-bot` falls back to `plugin.route.v1` capability check
 *   - `grind` maps explicitly to `'host-upgrade-required'`
 */
export function resolveHarmonyPluginReadiness(
  pluginId: string,
  connected: boolean,
  pluginAccess: Map<string, RemotePluginAccessEntry> | undefined,
  pluginRouteSupported: boolean,
): HarmonyPluginReadiness {
  if (!connected) {
    return 'offline';
  }
  if (pluginAccess !== undefined) {
    const entry: RemotePluginAccessEntry | undefined = pluginAccess.get(pluginId);
    if (entry === undefined) {
      return 'not-installed';
    }
    return entry.status as HarmonyPluginReadiness;
  }
  if (pluginId === 'ds-bot') {
    return pluginRouteSupported ? 'ready' : 'not-installed';
  }
  return 'host-upgrade-required';
}
