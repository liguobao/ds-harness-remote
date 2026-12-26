import { expect, it, vi } from 'vitest'
import { AgentShareLease } from '../src/agent-share.js'

it('renews only a live matching grant, bounds its lifetime and never resurrects a stopped lease', async () => {
  vi.useFakeTimers()
  const expire = vi.fn()
  const now = Date.now()
  const binding = { connectionId: 'conn', clientDeviceId: 'client', clientIdentityKey: 'key' }
  const lease = new AgentShareLease(binding, 'grant', now + 10000, expire)
  try {
    expect(new AgentShareLease(binding, 'grant', now + 30001, expire).valid()).toBe(false)
    expect(lease.matches('conn', 'client', 'key')).toBe(true)
    expect(lease.matches('different', 'client', 'key')).toBe(false)
    expect(lease.matches('conn', 'other', 'key')).toBe(false)
    expect(lease.matches('conn', 'client', 'changed')).toBe(false)
    await vi.advanceTimersByTimeAsync(5000)
    lease.renew('grant', now + 15000)
    lease.renew('other', now + 25000)
    lease.renew('grant', now + 40000)
    await vi.advanceTimersByTimeAsync(9999)
    expect(lease.valid()).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(lease.signal.aborted).toBe(true)
    expect(expire).toHaveBeenCalledOnce()
    lease.renew('grant', now + 30000)
    expect(lease.valid()).toBe(false)
    const revoked = new AgentShareLease(binding, 'grant', now + 25000, expire)
    revoked.stop()
    revoked.renew('grant', now + 30000)
    expect(revoked.valid()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    lease.stop()
    vi.useRealTimers()
  }
})
