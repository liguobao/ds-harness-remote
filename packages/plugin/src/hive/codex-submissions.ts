export class SubmissionUnknown extends Error {}

export interface Submission {
  previous?: string | null
  nativeId?: string
  unknown?: boolean
}

interface Receipt extends Submission {
  accepted?: boolean
  prompt?: { peer: string; key: string; turnId: string; message: string }
  expires: number
  pending: Promise<unknown>
}

// One ledger per Host, shared across reconnects. Never retain message text,
// reissue a turn after a timeout, or report a possibly sent turn as not-live.
export class CodexSubmissions {
  private readonly entries = new Map<string, Receipt>()

  // Serialize attempts per native thread. Receipt details stay device-local.
  // Neither reconnecting nor expiring the normal dedup window resolves a timeout.
  private readonly blocked = new Map<string, Receipt>()

  complete(key: string, attempt: Submission) {
    const receipt = this.blocked.get(key)
    if (!receipt || receipt !== attempt) return
    this.blocked.delete(key)
    if (receipt.unknown) receipt.expires = Date.now() + 30 * 60_000
  }

  // A plain idle snapshot may predate the timed-out request. Require either
  // its native turn or a confirmed successor of the pre-dispatch boundary.
  reconcile(key: string, terminal: { id: string; previous?: string | null }) {
    const receipt = this.blocked.get(key)
    if (!receipt?.unknown) return
    if (receipt.nativeId ? terminal.id !== receipt.nativeId :
      receipt.previous === undefined || terminal.previous !== receipt.previous || terminal.id === receipt.previous) return
    this.complete(key, receipt)
    return receipt
  }

  // Only the turn/start reply ties an initiating phone message to a native
  // turn. A desktop notification, matching text or a timeout is insufficient.
  confirm(peer: string, key: string, message: string, turnId: string) {
    const receipt = this.entries.get(JSON.stringify([peer, key, message]))
    if (receipt && !receipt.prompt) receipt.prompt = { peer, key, turnId, message }
  }

  promptIds(peer: string, key: string): ReadonlyMap<string, string> {
    const ids = new Map<string, string>()
    const now = Date.now()
    for (const [id, receipt] of this.entries) {
      if (receipt.expires <= now) { this.entries.delete(id); continue }
      const prompt = receipt.prompt
      if (receipt.accepted && prompt?.peer === peer && prompt.key === key) ids.set(prompt.turnId, prompt.message)
    }
    return ids
  }

  once(peer: string, key: string, message: string, start: (attempt: Submission) => Promise<unknown>): Promise<unknown> {
    const id = JSON.stringify([peer, key, message])
    const now = Date.now()
    for (const [k, receipt] of this.entries) if (receipt.expires <= now) this.entries.delete(k)
    const existing = this.entries.get(id)
    if (existing) return existing.accepted ? Promise.resolve({ accepted: false, reason: 'busy' }) : existing.pending
    if (this.blocked.has(key) || this.entries.size >= 4096) return Promise.resolve({ accepted: false, reason: 'busy' })
    const receipt: Receipt = {
      expires: Infinity,
      pending: Promise.resolve().then(() => start(receipt)).then(result => {
        this.complete(key, receipt)
        if (result && typeof result === 'object' && 'accepted' in result && result.accepted === true) {
          receipt.accepted = true
          receipt.expires = Date.now() + 30 * 60_000
        } else this.entries.delete(id)
        return result
      }, error => {
        if (error instanceof SubmissionUnknown) {
          receipt.unknown = true
          if (this.blocked.get(key) !== receipt) receipt.expires = Date.now() + 30 * 60_000
        } else {
          this.complete(key, receipt)
          this.entries.delete(id)
        }
        throw error
      }),
    }
    this.entries.set(id, receipt)
    this.blocked.set(key, receipt)
    return receipt.pending
  }
}
