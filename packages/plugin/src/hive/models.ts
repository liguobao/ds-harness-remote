import { array, record, string } from '../virtual-harness-core.js'

export interface HiveModelEffort {
  id: string
  label: string
}

export interface HiveModelOption {
  id: string
  label: string
  group?: string
  groupName?: string
  efforts: HiveModelEffort[]
}

export interface HiveModelsCapability {
  current?: string
  options: HiveModelOption[]
}

export interface HiveEffortCapability {
  current: string | null
  levels: HiveModelEffort[]
}

export interface HiveModelCapabilities {
  models?: HiveModelsCapability
  effort?: HiveEffortCapability
}

function bounded(value: string, max: number): string {
  return value.trim().slice(0, max)
}

// Only the adapter's reported catalog is authoritative. Models are switched
// by id, so a duplicate id from another group is dropped instead of offering
// two indistinguishable choices.
export function readAcpModelCapabilities(value: unknown): HiveModelCapabilities {
  const raw = record(value)
  const current = record(raw.current)
  const options: HiveModelOption[] = []
  const seen = new Set<string>()
  for (const rawGroup of array(raw.groups).map(record)) {
    const group = string(rawGroup.id)
    const groupName = string(rawGroup.name)
    const groupLabel = group ? bounded(group, 128) : undefined
    const groupNameLabel = groupName ? bounded(groupName, 128) : undefined
    for (const rawModel of array(rawGroup.models).map(record)) {
      const rawId = string(rawModel.id)
      const id = rawId ? bounded(rawId, 256) : ''
      if (!id || seen.has(id)) continue
      seen.add(id)
      const rawName = string(rawModel.name)
      const efforts: HiveModelEffort[] = []
      const effortSeen = new Set<string>()
      for (const rawEffort of array(record(rawModel.reasoning).efforts).map(record)) {
        const rawEffortId = string(rawEffort.id)
        const effortId = rawEffortId ? bounded(rawEffortId, 128) : ''
        if (!effortId || effortSeen.has(effortId)) continue
        effortSeen.add(effortId)
        const rawEffortName = string(rawEffort.name)
        efforts.push({ id: effortId, label: rawEffortName ? bounded(rawEffortName, 128) || effortId : effortId })
      }
      options.push({
        id,
        label: rawName ? bounded(rawName, 128) || id : id,
        ...(groupLabel ? { group: groupLabel } : {}),
        ...(groupNameLabel ? { groupName: groupNameLabel } : {}),
        efforts,
      })
    }
  }
  if (options.length === 0) return {}
  const rawCurrent = string(current.model)
  const currentId = rawCurrent ? bounded(rawCurrent, 256) : undefined
  const currentOption = options.find(option => option.id === currentId)
  const levels = currentOption?.efforts ?? []
  const rawEffort = string(current.reasoningEffort)
  const currentEffort = rawEffort && levels.some(level => level.id === rawEffort) ? bounded(rawEffort, 128) : null
  return {
    models: {
      ...(currentId ? { current: currentId } : {}),
      options,
    },
    effort: {
      current: levels.length > 0 ? currentEffort : null,
      levels: levels.map(level => ({ ...level })),
    },
  }
}
