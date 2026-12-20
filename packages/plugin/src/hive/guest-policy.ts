import { createHmac } from 'node:crypto'
import { constants, lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'

// Local opt-in, scoped to the existing server and Host identity directory.
// Neither the phone's node list nor a forwarded "by: you" authenticates a Host.
const policy = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  workspace: z.string().max(4096).refine(isAbsolute),
}).strict()
export type GuestPolicy = z.infer<typeof policy>

export function readGuestPolicy(directory: string): GuestPolicy | undefined {
  try {
    if (!process.getuid || !constants.O_NOFOLLOW) return
    const path = join(directory, 'hive-guest.json')
    const info = lstatSync(path)
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 8192) return
    const flag = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    const contents = readFileSync(path, { flag, encoding: 'utf8' })
    const current = lstatSync(path)
    if (info.dev !== current.dev || info.ino !== current.ino || info.ctimeMs !== current.ctimeMs) return
    return policy.parse(JSON.parse(contents))
  } catch { return undefined }
}

// Only sign the fields consumed by the guest. Fixed tuples keep the proof
// independent of map ordering and optional fields across the Go relay.
export function guestProof(key: string, owner: string, room: string, fields: unknown[]) {
  return createHmac('sha256', Buffer.from(key, 'hex'))
    .update(JSON.stringify(['remote-hive-v1', owner, room, ...fields])).digest('hex')
}
