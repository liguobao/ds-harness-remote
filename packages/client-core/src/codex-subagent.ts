/** Codex V2 uses logical task paths, independent of thread forks and workspace paths. */
export function codexTaskName(path: unknown): string | undefined {
  if (typeof path !== 'string' || !/^\/root(?:\/[\p{L}\p{N}_-]+)+$/u.test(path)) return undefined
  return path.slice(path.lastIndexOf('/') + 1)
}

function subagentRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function codexThreadSubagent(thread: Record<string, unknown> | undefined) {
  const agent = subagentRecord(subagentRecord(thread?.source)?.subAgent)
  const spawn = subagentRecord(agent?.thread_spawn)
  const agentPath = spawn?.agent_path
  if (typeof agentPath !== 'string') return undefined
  const taskName = codexTaskName(agentPath)
  if (taskName === undefined) return undefined
  const parent = thread?.parentThreadId ?? spawn?.parent_thread_id
  const parentThreadId = typeof parent === 'string' && parent.length > 0 && parent !== thread?.id
    && (spawn?.parent_thread_id == null || parent === spawn.parent_thread_id) ? parent : undefined
  return { agentPath, taskName, parentThreadId }
}

export interface CodexSubagentActivity {
  agentThreadId: string
  agentPath: string
  kind: 'started' | 'interacted' | 'interrupted' | 'completed'
}

/** Both live items and the Host's codex.subagent tool arguments use these three fields. */
export function codexSubagentActivity(value: unknown): CodexSubagentActivity | undefined {
  const item = subagentRecord(value)
  const agentThreadId = item?.agentThreadId
  const agentPath = item?.agentPath
  const kind = subagentRecord(item?.kind)?.type ?? item?.kind
  if (typeof agentThreadId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/u.test(agentThreadId)
    || typeof agentPath !== 'string' || codexTaskName(agentPath) === undefined
    || (kind !== 'started' && kind !== 'interacted' && kind !== 'interrupted' && kind !== 'completed')) return undefined
  return { agentThreadId, agentPath, kind }
}
