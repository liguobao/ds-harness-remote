import { describe, expect, it, vi } from 'vitest'
import { HarnessAlphaClient, RemoteTypertGateway, type RemoteClientCore } from '@ds-harness-remote/client-core'
import { forkMessage } from '../src/services/message-actions'

describe('official message action contracts', () => {
  it('executes native slash commands through Typert with their actual attachment fields', async () => {
    const call = vi.spyOn(RemoteTypertGateway.prototype, 'call').mockResolvedValue({ ok: true, value: { result: { kind: 'success', text: 'done' } } })
    await expect(new HarnessAlphaClient({} as RemoteClientCore, { sessionFormat: 3 }).sessionExecuteCommand('s1', '/compact')).resolves.toMatchObject({ kind: 'success' })
    expect(call).toHaveBeenCalledWith('commands/execute', { args: { agentId: 's1', line: '/compact', submittedAttachments: [] } }, undefined)
    call.mockRestore()
  })
  it('only publishes a branch confirmed in the authoritative session list and workspace list', async () => {
    const proxy = { sessionFork: vi.fn(async () => ({ sessionId: 'child' })), sessionList: vi.fn(async () => [{ sessionId: 'child', parentSessionId: 'source' }]), workspaceList: vi.fn(async () => ({ items: [], archivedSessionIds: [] })) }
    const message = { kind: 'message' as const, role: 'assistant' as const, sessionId: 'source', id: 'm1', text: 'answer', nativeSeq: 42, createdAt: 1 }
    expect(await forkMessage(message, proxy as unknown as HarnessAlphaClient)).toMatchObject({ session: { sessionId: 'child' }, workspaces: [] })
    proxy.sessionList.mockResolvedValueOnce([])
    await expect(forkMessage(message, proxy as unknown as HarnessAlphaClient)).rejects.toThrow()
    await expect(forkMessage({ ...message, nativeSeq: undefined }, proxy as unknown as HarnessAlphaClient)).rejects.toMatchObject({ code: 'UNSUPPORTED' })
    expect(proxy.sessionFork).toHaveBeenCalledTimes(2)
  })
  it('forks an exact inclusive event prefix through Typert', async () => {
    const call = vi.spyOn(RemoteTypertGateway.prototype, 'call').mockResolvedValue({ ok: true, value: { sessionId: 'child' } })
    const alpha = new HarnessAlphaClient({} as RemoteClientCore)
    await expect(alpha.sessionFork('source', 42)).resolves.toEqual({ sessionId: 'child' })
    expect(call).toHaveBeenCalledWith('session/fork', { args: { request: { sessionId: 'source', atSeq: 42 } } }, undefined)
    call.mockRestore()
  })

  it('retries only catalogue reads for rate-limited forks', async () => {
    const message = { kind: 'message' as const, role: 'assistant' as const, sessionId: 'source', id: 'm1', text: 'answer', nativeSeq: 42, createdAt: 1 }
    const limited = Object.assign(new Error('busy'), { code: 'RATE_LIMITED', retryable: true })
    const proxy = {
      sessionFork: vi.fn().mockResolvedValueOnce({ sessionId: 'child' }).mockResolvedValueOnce({ sessionId: 'other' }),
      sessionList: vi.fn().mockRejectedValueOnce(limited).mockResolvedValue([{ sessionId: 'child' }, { sessionId: 'other' }]),
      workspaceList: vi.fn().mockResolvedValue({ items: [], archivedSessionIds: [] }),
    }
    const client = proxy as unknown as HarnessAlphaClient
    await expect(forkMessage(message, client)).rejects.toBe(limited)
    // Neither another boundary nor a different authenticated connection can consume this receipt.
    await expect(forkMessage({ ...message, nativeSeq: 43 }, client)).resolves.toMatchObject({ session: { sessionId: 'other' } })
    const next = { ...proxy, sessionFork: vi.fn().mockResolvedValue({ sessionId: 'other' }) }
    await expect(forkMessage(message, next as unknown as HarnessAlphaClient)).resolves.toMatchObject({ session: { sessionId: 'other' } })
    proxy.sessionList.mockResolvedValueOnce([])
    await expect(forkMessage(message, client)).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    await expect(forkMessage(message, client)).resolves.toMatchObject({ session: { sessionId: 'child' } })
    expect(proxy.sessionFork.mock.calls).toEqual([['source', 42], ['source', 43]])
    // After confirmation a deliberate new fork is a new operation.
    proxy.sessionFork.mockResolvedValueOnce({ sessionId: 'other' })
    await expect(forkMessage(message, client)).resolves.toMatchObject({ session: { sessionId: 'other' } })
    expect(proxy.sessionFork).toHaveBeenCalledTimes(3)
  })

  it('reserves a fork until its acknowledgement even if a new proxy takes over', async () => {
    const message = { kind: 'message', role: 'assistant', sessionId: 'source', id: 'm', text: '', nativeSeq: 0, createdAt: 1 } as const
    let acknowledge!: (result: { sessionId: string }) => void
    const proxy = {
      sessionFork: vi.fn(() => new Promise<{ sessionId: string }>(resolve => { acknowledge = resolve })),
      sessionList: vi.fn().mockResolvedValue([{ sessionId: 'child' }]),
      workspaceList: vi.fn().mockResolvedValue({ items: [] }),
    }
    const scope = { runtime: {}, identity: 'host', current: () => true }
    const first = forkMessage(message, proxy as unknown as HarnessAlphaClient, { ...scope, current: () => false })
    const next = { ...proxy, sessionFork: vi.fn().mockRejectedValueOnce(new Error('rejected')).mockResolvedValueOnce({ sessionId: 'child' }) }
    const client = next as unknown as HarnessAlphaClient
    await expect(forkMessage(message, client, scope)).rejects.toMatchObject({ code: 'AGENT_BUSY' })
    acknowledge({ sessionId: 'child' })
    await first
    await expect(forkMessage(message, client, scope)).resolves.toMatchObject({ session: { sessionId: 'child' } })
    expect(proxy.sessionFork).toHaveBeenCalledOnce()
    expect(next.sessionFork).not.toHaveBeenCalled()
    // Confirmation and explicit failure both release the reservation.
    await expect(forkMessage(message, client, scope)).rejects.toThrow('rejected')
    await expect(forkMessage(message, client, scope)).resolves.toMatchObject({ session: { sessionId: 'child' } })
    expect(next.sessionFork).toHaveBeenCalledTimes(2)
  })

  it('keeps the receipt when the workspace read fails first', async () => {
    const proxy = {
      sessionFork: vi.fn().mockResolvedValueOnce({ sessionId: 'child' }),
      sessionList: vi.fn().mockResolvedValue([{ sessionId: 'child' }]),
      workspaceList: vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({ items: [] }),
    }
    const client = proxy as unknown as HarnessAlphaClient
    const message = { kind: 'message', role: 'assistant', sessionId: 'source', id: 'm', text: '', nativeSeq: 0, createdAt: 1 } as const
    await expect(forkMessage(message, client)).rejects.toThrow('unavailable')
    await expect(forkMessage(message, client)).resolves.toMatchObject({ session: { sessionId: 'child' } })
    expect(proxy.sessionFork).toHaveBeenCalledOnce()
  })
})
