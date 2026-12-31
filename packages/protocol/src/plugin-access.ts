import { z } from 'zod'

export const PLUGIN_GRIND_CAPABILITY = 'plugin.grind.v1' as const
export const PLUGIN_GRIND_RPC_METHOD = 'plugin.grind.call' as const

export const KNOWN_REMOTE_PLUGIN_IDS = ['ds-bot', 'grind'] as const
export type KnownRemotePluginId = typeof KNOWN_REMOTE_PLUGIN_IDS[number]

export const REMOTE_PLUGIN_ACCESS_STATUSES = [
  'ready',
  'host-auth-required',
  'disabled',
  'not-installed',
] as const
export type RemotePluginAccessStatus = typeof REMOTE_PLUGIN_ACCESS_STATUSES[number]

/** Effective status computed on clients; legacy Hosts omitting `pluginAccess` map to `host-upgrade-required`. */
export type RemotePluginEffectiveStatus = RemotePluginAccessStatus | 'host-upgrade-required'

export const MAX_REMOTE_PLUGIN_ACCESS_ENTRIES = 32
export const MAX_GRIND_QUERY_ENTRIES = 16
export const MAX_GRIND_QUERY_KEY_LENGTH = 64
export const MAX_GRIND_QUERY_VALUE_LENGTH = 512
export const MAX_GRIND_PATH_LENGTH = 256

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const pluginIdSchema = z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/u)
const capabilityNameSchema = z.string().min(1).max(128)

export interface RemotePluginAccessEntry {
  id: string
  installed: boolean
  enabled: boolean
  remoteEnabled: boolean
  status: RemotePluginAccessStatus
  capability?: string
}

export interface RemotePluginAccessSummary {
  plugins: RemotePluginAccessEntry[]
}

export const remotePluginAccessEntrySchema: z.ZodType<RemotePluginAccessEntry> = z.object({
  id: pluginIdSchema,
  installed: z.boolean(),
  enabled: z.boolean(),
  remoteEnabled: z.boolean(),
  status: z.enum(REMOTE_PLUGIN_ACCESS_STATUSES),
  capability: capabilityNameSchema.optional(),
}).strict()

export const remotePluginAccessSchema: z.ZodType<RemotePluginAccessSummary> = z.object({
  plugins: z.array(remotePluginAccessEntrySchema)
    .max(MAX_REMOTE_PLUGIN_ACCESS_ENTRIES)
    .refine(entries => new Set(entries.map(entry => entry.id)).size === entries.length, {
      message: 'Plugin access entries must have unique ids.',
    }),
}).strict()

/**
 * Tolerant parser for `harness.transport.describe.pluginAccess`.
 * Returns `undefined` when absent (legacy Host -> `host-upgrade-required`).
 * Drops malformed individual entries while preserving valid ones; returns
 * `undefined` if the container itself is malformed.
 */
export function parseRemotePluginAccess(value: unknown): RemotePluginAccessSummary | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) return undefined
  const rawPlugins = (value as { plugins?: unknown }).plugins
  if (!Array.isArray(rawPlugins) || rawPlugins.length > MAX_REMOTE_PLUGIN_ACCESS_ENTRIES) return undefined
  const plugins: RemotePluginAccessEntry[] = []
  const seen = new Set<string>()
  for (const item of rawPlugins) {
    const parsed = remotePluginAccessEntrySchema.safeParse(item)
    if (!parsed.success || seen.has(parsed.data.id)) continue
    seen.add(parsed.data.id)
    plugins.push(parsed.data)
  }
  return { plugins }
}

/** Compute the canonical read-only status from Host plugin flags. */
export function computeRemotePluginAccessStatus(flags: {
  installed: boolean
  enabled: boolean
  remoteEnabled: boolean
}): RemotePluginAccessStatus {
  if (!flags.installed) return 'not-installed'
  if (!flags.enabled) return 'disabled'
  if (!flags.remoteEnabled) return 'host-auth-required'
  return 'ready'
}

export interface GrindRouteCallParams {
  method: 'GET' | 'POST'
  path: string
  query?: Record<string, string>
  body?: Record<string, unknown> | null
}

export interface GrindRouteCallResult {
  status: number
  json?: unknown
  data?: string
  contentType?: string
}

function hasForbiddenOwnKey(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Object.keys(value).some(key => FORBIDDEN_OBJECT_KEYS.has(key))
}

const safeQueryRecordSchema = z.unknown()
  .refine(value => !hasForbiddenOwnKey(value), { message: 'Query contains forbidden key.' })
  .pipe(
    z.record(
      z.string().min(1).max(MAX_GRIND_QUERY_KEY_LENGTH),
      z.string().max(MAX_GRIND_QUERY_VALUE_LENGTH),
    ).refine(record => Object.keys(record).length <= MAX_GRIND_QUERY_ENTRIES, {
      message: `Query parameters must not exceed ${MAX_GRIND_QUERY_ENTRIES} entries.`,
    }),
  )

const safeBodyRecordSchema = z.unknown()
  .refine(value => !hasForbiddenOwnKey(value), { message: 'Body contains forbidden key.' })
  .pipe(z.record(z.string(), z.unknown()))

export const grindRouteCallParamsSchema: z.ZodType<GrindRouteCallParams> = z.object({
  method: z.enum(['GET', 'POST']),
  path: z.string().min(1).max(MAX_GRIND_PATH_LENGTH),
  query: safeQueryRecordSchema.optional(),
  body: safeBodyRecordSchema.nullable().optional(),
}).strict().refine(
  params => !(params.method === 'GET' && params.body !== undefined && params.body !== null),
  { message: 'GET requests must not include a body.' },
)

export const grindRouteCallResultSchema: z.ZodType<GrindRouteCallResult> = z.object({
  status: z.number().int().min(100).max(599),
  json: z.unknown().optional(),
  data: z.string().optional(),
  contentType: z.string().min(1).max(256).optional(),
}).strict()
