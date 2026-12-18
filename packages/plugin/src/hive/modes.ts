import { z } from 'zod'
import { codexPermissionPresetFromResponse } from '../codex/permissions.js'
import { array, record, string, type JsonRecord } from '../virtual-harness-core.js'

const acpModes = z.enum(['default', 'plan', 'auto', 'acceptEdits', 'accept-edits', 'read-only', 'agent', 'ask', 'build', 'code'])
const codexModes = z.enum(['auto', 'full-access'])
export const bypass = 'bypassPermissions'
export const roomMode = z.union([acpModes, z.literal('accept_edits'), z.literal(bypass)])
export const directMode = z.union([roomMode, codexModes])
export type DirectMode = z.infer<typeof directMode>
export interface ModeOption { id: DirectMode; label: string }
export const codexOptions: ModeOption[] = [{ id: 'auto', label: 'Auto' }, { id: 'full-access', label: 'Full Access' }]

function acceptsAcpMode(backend: string, mode: DirectMode) {
  // Hermes uses a distinct native ID. Its broader dont_ask is not offered.
  return mode === 'accept_edits' ? backend === 'hermes' : acpModes.safeParse(mode).success
}

export function acceptsMode(agent: { id: string; acp?: string }, mode: DirectMode) {
  if (agent.id === 'codex') return codexModes.safeParse(mode).success
  return agent.acp ? mode === bypass || acceptsAcpMode(agent.acp, mode) : mode === 'default'
}

export function confirmedCodexMode(result: unknown): DirectMode | undefined {
  const preset = codexPermissionPresetFromResponse(result)
  if (preset) return preset === 'danger-full-access' ? 'full-access' : 'auto'
}

// Only the session's mode catalog is authoritative. Never interpret model
// thinking levels as modes or invent an option for a missing adapter feature.
export function acpModeCatalog(backend: string, value: unknown) {
  const catalog = record(value)
  const options: ModeOption[] = []
  for (const item of array(catalog.availableModes).map(record)) {
    const parsed = directMode.safeParse(item.id)
    if (!parsed.success || !acceptsAcpMode(backend, parsed.data) || options.some(o => o.id === parsed.data)) continue
    options.push({ id: parsed.data, label: string(item.name)?.slice(0, 128) || parsed.data })
  }
  return { options, current: options.find(o => o.id === catalog.currentModeId)?.id }
}

// Go exposes Bypass independently of native mode selection. Keep it local to
// the live seat so closing it never leaves a permission preset on disk.
export function goOptions(options: ModeOption[]): ModeOption[] {
  return [
    ...(options.length ? options : [{ id: 'default' as const, label: 'Default' }]),
    { id: bypass, label: 'Bypass permissions' },
  ]
}

const ordinaryTools = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'bash', 'shell', 'fetch'])
export function isOrdinaryToolPermission(params: JsonRecord): boolean {
  const tool = record(params.toolCall)
  if (!ordinaryTools.has(string(tool.kind) ?? '') || !string(tool.toolCallId)?.trim()) return false
  if (params.upstreamMethod !== undefined && params.upstreamMethod !== 'session/request_permission') return false
  const interactive = /ask[_ -]?user[_ -]?question|exit[_ -]?plan[_ -]?mode/i
  for (const field of [params, tool, record(tool.rawInput), record(params.rawInput)]) {
    if (field.question !== undefined || field.questions !== undefined || field.plan !== undefined) return false
    if ([field.kind, field.type, field.name, field.title, field.toolName, field.displayName]
      .some(value => typeof value === 'string' && (interactive.test(value) || /^(question|plan)$/i.test(value)))) return false
  }
  const once = array(params.options).map(record).filter(option => option.kind === 'allow_once')
  return once.length === 1 && !!string(once[0]!.optionId)?.trim()
}
