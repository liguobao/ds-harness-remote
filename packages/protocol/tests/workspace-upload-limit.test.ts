import { describe, expect, it } from 'vitest'
import {
  connectIncomingPayloadSchema,
  formatWorkspaceUploadBytes,
  MAX_WORKSPACE_UPLOAD_BYTES,
  parseWorkspaceUploadRelayMaxBytes,
  workspaceUploadMaxBytes,
  workspaceUploadRelayMaxCapability,
} from '../src/index.js'

const MiB = 1024 ** 2

describe('workspace upload limits', () => {
  it('keeps the default transport tiers', () => {
    expect(workspaceUploadMaxBytes('LAN')).toBe(MAX_WORKSPACE_UPLOAD_BYTES)
    expect(workspaceUploadMaxBytes('P2P')).toBe(MAX_WORKSPACE_UPLOAD_BYTES)
    expect(workspaceUploadMaxBytes('TURN')).toBe(20 * MiB)
    expect(workspaceUploadMaxBytes('Relay')).toBe(20 * MiB)
    expect(workspaceUploadMaxBytes('TURN', true)).toBe(100 * MiB)
    expect(workspaceUploadMaxBytes('Relay', true)).toBe(100 * MiB)
    expect(workspaceUploadMaxBytes(undefined)).toBe(20 * MiB)
  })

  it('lets a Server-provided limit override TURN/Relay without changing LAN/P2P', () => {
    expect(workspaceUploadMaxBytes('TURN', false, 100 * MiB)).toBe(100 * MiB)
    expect(workspaceUploadMaxBytes('Relay', true, 25 * MiB)).toBe(25 * MiB)
    expect(workspaceUploadMaxBytes(undefined, false, 25 * MiB)).toBe(25 * MiB)
    expect(workspaceUploadMaxBytes('LAN', false, 25 * MiB)).toBe(MAX_WORKSPACE_UPLOAD_BYTES)
    expect(workspaceUploadMaxBytes('P2P', false, 25 * MiB)).toBe(MAX_WORKSPACE_UPLOAD_BYTES)
    expect(workspaceUploadMaxBytes('TURN', false, 2 * 1024 ** 3)).toBe(MAX_WORKSPACE_UPLOAD_BYTES)
    expect(workspaceUploadMaxBytes('TURN', false, 0)).toBe(20 * MiB)
  })

  it('round-trips the advertised relay limit capability', () => {
    expect(workspaceUploadRelayMaxCapability(100 * MiB)).toBe('workspace.upload.relay.max.104857600.v1')
    expect(workspaceUploadRelayMaxCapability(0)).toBeUndefined()
    expect(parseWorkspaceUploadRelayMaxBytes([
      'transport.relay',
      'workspace.upload.relay.max.104857600.v1',
    ])).toBe(100 * MiB)
    expect(parseWorkspaceUploadRelayMaxBytes([
      'workspace.upload.relay.max.20971520.v1',
      'workspace.upload.relay.max.10485760.v1',
    ])).toBe(10 * MiB)
    expect(parseWorkspaceUploadRelayMaxBytes([
      'workspace.upload.relay.max.0.v1',
      'workspace.upload.relay.max.999999999999999999999.v1',
    ])).toBeUndefined()
  })

  it('formats arbitrary Server-provided limits without long decimals', () => {
    expect(formatWorkspaceUploadBytes(20 * MiB)).toBe('20 MiB')
    expect(formatWorkspaceUploadBytes(100 * MiB)).toBe('100 MiB')
    expect(formatWorkspaceUploadBytes(MAX_WORKSPACE_UPLOAD_BYTES)).toBe('1 GiB')
    expect(formatWorkspaceUploadBytes(Math.floor(47.6837158203125 * MiB))).toBe('47.68 MiB')
    expect(formatWorkspaceUploadBytes(1536)).toBe('1.5 KiB')
    expect(formatWorkspaceUploadBytes(512)).toBe('512 B')
  })

  it('validates the optional connect.incoming field', () => {
    const base = {
      connectionId: 'connection',
      clientDeviceId: 'client',
      clientIdentityKey: 'j0DFrbaPJWJK5bIU6nZ6bslNgp09e14a0bpvPiE4KF8',
      authorization: 'account',
      preferredTransports: ['relay'],
    }
    expect(connectIncomingPayloadSchema.parse({ ...base, maxUploadBytes: 100 * MiB })).toMatchObject({
      maxUploadBytes: 100 * MiB,
    })
    // Legacy frames that omit the optional field stay compatible.
    expect(connectIncomingPayloadSchema.parse(base)).not.toHaveProperty('maxUploadBytes')
    // Exactly at the 1 GiB ceiling is accepted, one byte over is rejected.
    expect(connectIncomingPayloadSchema.parse({
      ...base,
      maxUploadBytes: MAX_WORKSPACE_UPLOAD_BYTES,
    })).toMatchObject({ maxUploadBytes: MAX_WORKSPACE_UPLOAD_BYTES })
    expect(() => connectIncomingPayloadSchema.parse({
      ...base,
      maxUploadBytes: MAX_WORKSPACE_UPLOAD_BYTES + 1,
    })).toThrow()
    expect(() => connectIncomingPayloadSchema.parse({ ...base, maxUploadBytes: 0 })).toThrow()
  })

  it('keeps the configured limit boundary for enforcement', () => {
    const limit = 100 * MiB
    expect(workspaceUploadMaxBytes('Relay', false, limit)).toBe(limit)
    expect(workspaceUploadMaxBytes('Relay', false, limit + 1)).toBe(limit + 1)
    expect(workspaceUploadMaxBytes('TURN', false, MAX_WORKSPACE_UPLOAD_BYTES + 1)).toBe(MAX_WORKSPACE_UPLOAD_BYTES)
  })
})
