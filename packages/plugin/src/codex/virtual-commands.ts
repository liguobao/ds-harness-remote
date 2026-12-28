import type { CommandMessages } from './command-locale.js'
import { workspaceGitDiffResultSchema, type CodexPermissionPreset } from '@ds-harness-remote/protocol'
import { codexThreadGoal } from './method-policy.js'
import { array, record, type CodexClientLike } from './virtual-values.js'

export interface CommandFeatures {
  codexCommands?: boolean
  diff?: (sessionId: string, signal: AbortSignal) => Promise<unknown>
}

export function commandCatalog(features: CommandFeatures, t: CommandMessages) {
  return [
    {
      name: 'permission', definitionId: '@deepseek-ai/dsh-permission-presets',
      description: t.permission, input: { hint: `${t.workspaceWrite} / ${t.fullAccess}` },
    },
    { name: 'status', description: t.status },
    { name: 'fork', description: t.fork },
    {
      name: 'goal', definitionId: '@deepseek-ai/dsh-command-goal',
      description: t.goal, input: { hint: t.goalHint },
    },
    ...(features.diff ? [{ name: 'diff', description: t.diff }] : []),
    ...(features.codexCommands ? [
      { name: 'compact', definitionId: '@deepseek-ai/dsh-command-compact', description: t.compact },
      { name: 'review', description: t.review },
      { name: 'skills', description: t.skills },
    ] : []),
  ]
}

export function parseCommand(line: string, features: CommandFeatures, t: CommandMessages) {
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/u.exec(line.trim())
  if (!match) return undefined
  const token = match[1]
  const name = token === '权限' ? 'permission' : token === '压缩' ? 'compact' : token === '目标' ? 'goal' : token
  const command = commandCatalog(features, t).find(item => item.name === name)
  return command && { name: command.name, argument: (match[2] ?? '').trim() }
}

export function permissionLabel(t: CommandMessages, preset?: CodexPermissionPreset): string {
  if (preset === 'workspace-write') return t.workspaceWrite
  if (preset === 'danger-full-access') return t.fullAccess
  return t.unreported
}

export async function goalCommand(client: CodexClientLike, threadId: string, argument: string, signal: AbortSignal, t: CommandMessages) {
  if (argument === 'clear') {
    const result = record(await client.request('thread/goal/clear', { threadId, origin: 'user' }, signal))
    if (typeof result.cleared !== 'boolean') throw new Error('Invalid goal response')
    return result.cleared ? t.cleared : t.noGoal
  }
  const update = argument === 'pause' ? { status: 'paused' }
    : argument === 'resume' ? { status: 'active' } : { objective: argument }
  const result = record(argument === '' || argument === 'get'
    ? await client.request('thread/goal/get', { threadId }, signal)
    : await client.request('thread/goal/set', { threadId, ...update, origin: 'user' }, signal))
  if (result.goal === null && (argument === '' || argument === 'get')) return t.noGoal
  const goal = codexThreadGoal.parse(result.goal)
  if (goal.threadId !== threadId) throw new Error('Mismatched goal')
  return `${t[goal.status]} · ${goal.objective}`
}

export function formatSkills(value: unknown, t: CommandMessages): string {
  const result = record(value)
  if (!Array.isArray(result.names)) throw new Error('Invalid skills response')
  const names = array(result.names).filter(name => typeof name === 'string').slice(0, 200)
  return names.length ? names.join(t.separator) + (result.truncated ? '\n' + t.limitedSkills : '') : t.noSkills
}

export function formatDiff(value: unknown, t: CommandMessages): string {
  const result = workspaceGitDiffResultSchema.parse(value)
  if (!result.isGitRepo) return t.noRepo
  if (!result.diff) return result.isBinary ? t.binary : t.clean
  const limit = 16000
  return `+${result.additions} −${result.deletions}\n${result.diff.slice(0, limit)}`
    + (result.truncated || result.diff.length > limit ? '\n' + t.partial : '')
}
