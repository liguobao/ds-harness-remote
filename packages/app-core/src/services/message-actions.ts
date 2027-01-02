import type { HarnessAlphaClient } from '@ds-harness-remote/client-core'
import type { ChatMessage } from '../types'

type ActionClient = HarnessAlphaClient

type ConfirmationScope = { runtime: object; identity: string; current: () => boolean }

// Save only acknowledged IDs, never a promise or a mutation to replay. With
// incomplete host identity the receipt cannot outlive its authenticated proxy.
type SessionReceipt = { sessionId?: string; permissionSent?: boolean }
const pendingConfirmations = new WeakMap<object, Map<string, SessionReceipt>>()

export function sessionConfirmation(proxy: ActionClient, intent: readonly (string | number | undefined)[], scope?: ConfirmationScope) {
  const owner = scope?.runtime ?? proxy
  const key = JSON.stringify([scope?.identity, ...intent])
  const receipts = pendingConfirmations.get(owner) ?? new Map<string, SessionReceipt>()
  pendingConfirmations.set(owner, receipts)

  return {
    pending: receipts.has(key),
    async submit(action: () => Promise<{ sessionId: string }>) {
      const pending = receipts.get(key)
      if (pending !== undefined) {
        if (pending.sessionId === undefined) throw Object.assign(new Error('Session request pending.'), { code: 'AGENT_BUSY' })
        return pending.sessionId
      }
      // A reconnect may clear the UI busy flag while the first request is on the wire.
      const receipt: SessionReceipt = {}
      receipts.set(key, receipt)
      try {
        receipt.sessionId = (await action()).sessionId
        return receipt.sessionId
      } catch (error) {
        receipts.delete(key)
        throw error
      }
    },
    // An interrupted reply is ambiguous. Only a definite Host rejection lets
    // a later user action request the permission again on the same receipt.
    async selectPermission(sessionId: string, preset: string) {
      const receipt = receipts.get(key)
      if (receipt?.sessionId !== sessionId || receipt.permissionSent) return false
      receipt.permissionSent = true
      try {
        await proxy.sessionSelectPermission(sessionId, preset)
        return true
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'COMMAND_FAILED') {
          receipt.permissionSent = false
        }
        throw error
      }
    },
    confirmed(sessionId: string) {
      if (receipts.get(key)?.sessionId === sessionId && scope?.current() !== false) receipts.delete(key)
    },
  }
}

/** Exact cut only, never silently fork the latest state or fabricate a local session. */
export async function forkMessage(message: ChatMessage, proxy: ActionClient, scope?: ConfirmationScope) {
  if (message.streaming || !Number.isSafeInteger(message.nativeSeq) || message.nativeSeq! < 0) {
    throw Object.assign(new Error('This message has no durable fork boundary.'), { code: 'UNSUPPORTED' })
  }
  const confirmation = sessionConfirmation(proxy, ['fork', message.sessionId, message.nativeSeq], scope)
  const sessionId = await confirmation.submit(() => proxy.sessionFork(message.sessionId, message.nativeSeq!))
  const [sessions, workspaceList] = await Promise.all([proxy.sessionList(), proxy.workspaceList()])
  const session = sessions.find(item => item.sessionId === sessionId)
  if (session === undefined) throw Object.assign(new Error('The Host did not confirm the forked session.'), { code: 'INVALID_MESSAGE' })
  confirmation.confirmed(sessionId)
  return { session, sessions, workspaces: workspaceList.items }
}
