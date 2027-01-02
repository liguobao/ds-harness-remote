import { describe, expect, it, vi } from 'vitest'
import type { CursorAcpLike } from '../src/acp/adapters/cursor-process.js'
import type { SafeLogger } from '../src/logging.js'

const { probeBackendVersionMock } = vi.hoisted(() => ({ probeBackendVersionMock: vi.fn() }))

vi.mock('../src/acp/backend-installer.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/acp/backend-installer.js')>()
  return { ...actual, probeBackendVersion: probeBackendVersionMock }
})

import { AcpRemoteGateway } from '../src/acp/gateway.js'

function silentLogger(): SafeLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as SafeLogger
}

function readyAcp(): CursorAcpLike {
  return {
    start: vi.fn(async () => undefined),
    isReady: () => true,
    call: vi.fn(async () => ({})),
    respond: vi.fn(async () => undefined),
    respondError: vi.fn(async () => undefined),
    onInbound: () => () => undefined,
    onUnavailable: () => () => undefined,
    close: vi.fn(async () => undefined),
  }
}

describe('AcpRemoteGateway backend versions', () => {
  it('retries a version probe that resolved undefined', async () => {
    probeBackendVersionMock.mockReset()
    probeBackendVersionMock.mockResolvedValueOnce(undefined).mockResolvedValueOnce('2.7.0')
    const gateway = new AcpRemoteGateway({
      enabled: true,
      backends: [{ id: 'claude', enabled: true, command: 'fixture', args: [] }],
    }, silentLogger(), () => readyAcp())
    await gateway.start()
    try {
      expect(await gateway.backendVersions()).toEqual({})
      expect(await gateway.backendVersions()).toEqual({ claude: '2.7.0' })
      expect(probeBackendVersionMock).toHaveBeenCalledTimes(2)
    } finally {
      await gateway.close()
    }
  })
})
