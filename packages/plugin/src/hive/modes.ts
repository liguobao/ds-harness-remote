import { z } from 'zod'
import { codexPermissionPresetFromResponse } from '../codex/permissions.js'
import { array, record, string } from '../virtual-harness-core.js'

const acpModes = z.enum(['default', 'plan', 'auto', 'acceptEdits', 'accept-edits', 'read-only', 'agent', 'ask', 'build', 'code'])
const codexModes = z.enum(['auto', 'full-access'])
export const roomMode = z.union([acpModes, z.literal('accept_edits')])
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
  return agent.acp ? acceptsAcpMode(agent.acp, mode) : mode === 'default'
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
