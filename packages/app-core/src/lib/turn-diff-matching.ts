import type { WorkspaceGitTurnSummary } from '@ds-harness-remote/protocol'

const TURN_END_TIMESTAMP_TOLERANCE_MS = 60_000

/**
 * Match a Host-captured `WorkspaceGitTurnSummary` to a UI turn section across
 * Harness, CodeX, live ACP (`turnEnd.turnId`), and reloaded ACP history
 * (closest `endedAt` within 60s or positive integer ordinal fallback).
 */
export function matchTurnSummaryForSection(
  turns: readonly WorkspaceGitTurnSummary[],
  sectionTurn: string | undefined,
  turnEndTime: number | undefined,
  turnEndTurnId?: string,
): WorkspaceGitTurnSummary | undefined {
  if (turns.length === 0) return undefined

  if (turnEndTurnId !== undefined && turnEndTurnId.length > 0) {
    const byTurnEndId = turns.find(
      turn => turn.turnId === turnEndTurnId || turn.nativeTurnId === turnEndTurnId,
    )
    if (byTurnEndId !== undefined) return byTurnEndId
  }

  if (sectionTurn !== undefined && sectionTurn.length > 0) {
    const bySectionTurn = turns.find(
      turn => turn.turnId === sectionTurn || turn.nativeTurnId === sectionTurn,
    )
    if (bySectionTurn !== undefined) return bySectionTurn
  }

  const parsedOrdinal = sectionTurn !== undefined && /^[1-9]\d*$/u.test(sectionTurn)
    ? Number.parseInt(sectionTurn, 10)
    : undefined

  if (turnEndTime !== undefined && Number.isFinite(turnEndTime) && turnEndTime > 0) {
    let bestTurn: WorkspaceGitTurnSummary | undefined
    let bestDelta = Number.POSITIVE_INFINITY
    for (const turn of turns) {
      if (!Number.isFinite(turn.endedAt) || turn.endedAt <= 0) continue
      const delta = Math.abs(turn.endedAt - turnEndTime)
      if (delta > TURN_END_TIMESTAMP_TOLERANCE_MS) continue
      if (
        delta < bestDelta
        || (delta === bestDelta && parsedOrdinal !== undefined && turn.turnIndex === parsedOrdinal)
      ) {
        bestDelta = delta
        bestTurn = turn
      }
    }
    if (bestTurn !== undefined) return bestTurn
    return undefined
  }

  if (parsedOrdinal !== undefined) {
    return turns.find(turn => turn.turnIndex === parsedOrdinal)
  }

  return undefined
}
