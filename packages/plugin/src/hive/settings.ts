import { z } from 'zod'
import type { Room } from './room.js'

// Host settings only. A seat ID survives rebinds, so a stale selection must
// never remove a replacement member (or a room with a different roster).
const hiveSelectionId = z.string().regex(/^[a-zA-Z0-9_-]{8}$/)
const hiveSelection = { node: hiveSelectionId, room: hiveSelectionId, revision: z.number().int().nonnegative() }
export const hiveRemoval = z.discriminatedUnion('kind', [
  z.strictObject({ ...hiveSelection, kind: z.literal('room') }),
  z.strictObject({ ...hiveSelection, kind: z.literal('member'), seat: z.string().min(1).max(64) }),
])
export type HiveRemoval = z.infer<typeof hiveRemoval>
export type HiveRoomView = ReturnType<Room['settingsView']>
