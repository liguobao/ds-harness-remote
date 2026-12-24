export class SubmissionUnknown extends Error {}

interface Receipt {
  accepted?: boolean
  prompt?: { peer: string; key: string; turnId: string; message: string }
  expires: number
  pending: Promise<unknown>
}

// One ledger per Host, shared across reconnects. Never retain message text,
// reissue a turn after a timeout, or report a possibly sent turn as not-live.
export class CodexSubmissions {
  private readonly entries = new Map<string, Receipt>()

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

  once(peer: string, key: string, message: string, start: () => Promise<unknown>): Promise<unknown> {
    const id = JSON.stringify([peer, key, message])
    const now = Date.now()
    for (const [k, receipt] of this.entries) if (receipt.expires <= now) this.entries.delete(k)
    const existing = this.entries.get(id)
    if (existing) return existing.accepted ? Promise.resolve({ accepted: false, reason: 'busy' }) : existing.pending
    if (this.entries.size >= 4096) return Promise.resolve({ accepted: false, reason: 'busy' })
    const receipt: Receipt = {
      expires: Infinity,
      pending: Promise.resolve().then(start).then(result => {
        if (result && typeof result === 'object' && 'accepted' in result && result.accepted === true) {
          receipt.accepted = true
          receipt.expires = Date.now() + 30 * 60_000
        } else this.entries.delete(id)
        return result
      }, error => {
        if (error instanceof SubmissionUnknown) receipt.expires = Date.now() + 30 * 60_000
        else this.entries.delete(id)
        throw error
      }),
    }
    this.entries.set(id, receipt)
    return receipt.pending
  }
}
