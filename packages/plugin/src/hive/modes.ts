import { z } from 'zod'
import { codexPermissionPresetFromResponse } from '../codex/permissions.js'
import { array, record, string } from '../virtual-harness-core.js'

const acpModes = z.enum(['default', 'plan', 'auto', 'acceptEdits', 'accept-edits', 'read-only', 'agent', 'ask', 'build', 'code'])
const codexModes = z.enum(['auto', 'full-access'])
export const directMode = z.union([acpModes, codexModes])
export type DirectMode = z.infer<typeof directMode>
export interface ModeOption { id: DirectMode; label: string }
export const codexOptions: ModeOption[] = [{ id: 'auto', label: 'Auto' }, { id: 'full-access', label: 'Full Access' }]

export function acceptsMode(agent: { id: string; acp?: string }, mode: DirectMode) {
  if (agent.id === 'codex') return codexModes.safeParse(mode).success
  return agent.acp ? acpModes.safeParse(mode).success : mode === 'default'
}

export function confirmedCodexMode(result: unknown): DirectMode | undefined {
  const preset = codexPermissionPresetFromResponse(result)
  if (preset) return preset === 'danger-full-access' ? 'full-access' : 'auto'
}

// Only the session's mode catalog is authoritative. Never interpret model
// thinking levels as modes or invent an option for a missing adapter feature.
export function acpModeCatalog(value: unknown) {
  const catalog = record(value)
  const options: ModeOption[] = []
  for (const item of array(catalog.availableModes).map(record)) {
    const parsed = acpModes.safeParse(item.id)
    if (!parsed.success || options.some(o => o.id === parsed.data)) continue
    options.push({ id: parsed.data, label: string(item.name)?.slice(0, 128) || parsed.data })
  }
  return { options, current: options.find(o => o.id === catalog.currentModeId)?.id }
}
