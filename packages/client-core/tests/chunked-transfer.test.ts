import { describe, expect, it, vi } from 'vitest'
import { CODEX_APP_TRANSFER_CHUNK_BYTES, bytesToBase64 } from '@ds-harness-remote/protocol'
import { executeChunkedRpcTransfer, type ChunkedRpcTransferOptions } from '../src/chunked-transfer.js'
import { AgentAcpClient } from '../src/acp-client.js'
import { CodexRemoteClient } from '../src/codex-client.js'

const encoder = new TextEncoder()
const methods = {
  open: 'test.open',
  chunk: 'test.chunk',
  commit: 'test.commit',
  read: 'test.read',
  close: 'test.close',
} as const

function transferOptions(
  rpc: ReturnType<typeof vi.fn>,
  overrides: Partial<ChunkedRpcTransferOptions> = {},
): ChunkedRpcTransferOptions {
  return {
    core: { rpc: rpc as never },
    methods,
    transferId: 'transfer-1',
    requestBytes: encoder.encode(JSON.stringify({ method: 'test', params: { payload: 'abcdefghij' } })),
    chunkBytes: 8,
    maxBytes: 64,
    onRequestTooLarge: () => new Error('request-too-large'),
    onInvalidDescriptor: () => new Error('invalid-descriptor'),
    onInvalidChunk: reason => new Error('invalid-chunk:' + reason),
    ...overrides,
  }
}

function imagePrompt() {
  return {
    threadId: 'thr_1',
    input: [{ type: 'image', mediaType: 'image/png', data: 'aW1hZ2U=' }],
  }
}

describe('executeChunkedRpcTransfer', () => {
  it('streams ordered request chunks and decodes a multi-chunk response', async () => {
    const options = transferOptions(vi.fn())
    const requestBytes = options.requestBytes
    const responseBytes = encoder.encode(JSON.stringify({ accepted: true, payload: 'abcdefghijklmnop' }))
    const signal = new AbortController().signal
    const rpc = vi.fn(async (method: string, params: any) => {
      if (method === methods.commit) {
        return {
          kind: 'chunked',
          transferId: options.transferId,
          totalBytes: responseBytes.byteLength,
          totalChunks: Math.ceil(responseBytes.byteLength / options.chunkBytes),
        }
      }
      if (method === methods.read) {
        return {
          transferId: options.transferId,
          index: params.index,
          data: bytesToBase64(responseBytes.subarray(params.index * options.chunkBytes, (params.index + 1) * options.chunkBytes)),
        }
      }
      return {}
    })

    const result = await executeChunkedRpcTransfer(transferOptions(rpc, { commitTimeoutMs: 4321, canonicalBase64: true, signal }))

    expect(result).toEqual({ accepted: true, payload: 'abcdefghijklmnop' })
    expect(rpc.mock.calls[0]).toEqual([methods.open, {
      transferId: options.transferId,
      totalBytes: requestBytes.byteLength,
      totalChunks: Math.ceil(requestBytes.byteLength / options.chunkBytes),
    }, signal])
    const chunkCalls = rpc.mock.calls.filter(([method]) => method === methods.chunk)
    expect(chunkCalls.map(([, params]) => params.index)).toEqual([...Array(Math.ceil(requestBytes.byteLength / options.chunkBytes)).keys()])
    const sent = Buffer.concat(chunkCalls.map(([, params]) => Buffer.from(params.data, 'base64'))).toString()
    expect(sent).toBe(new TextDecoder().decode(requestBytes))
    for (const [, params] of chunkCalls) {
      expect(bytesToBase64(Uint8Array.from(Buffer.from(params.data, 'base64')))).toBe(params.data)
    }
    expect(rpc.mock.calls.filter(([method]) => method === methods.read).map(([, params]) => params.index)).toEqual([...Array(Math.ceil(responseBytes.byteLength / options.chunkBytes)).keys()])
    expect(rpc.mock.calls.find(([method]) => method === methods.commit)).toEqual([
      methods.commit, { transferId: options.transferId }, signal, 4321,
    ])
    expect(rpc.mock.calls.filter(([method]) => method !== methods.close).every(call => call[2] === signal)).toBe(true)
    expect(rpc.mock.calls.at(-1)).toEqual([methods.close, { transferId: options.transferId }])
  })

  it('returns inline commits without reading and omits an unset commit timeout', async () => {
    const rpc = vi.fn(async (method: string) => method === methods.commit ? { kind: 'inline', response: { accepted: true } } : {})
    const options = transferOptions(rpc)

    await expect(executeChunkedRpcTransfer(options)).resolves.toEqual({ accepted: true })
    expect(rpc.mock.calls.find(([method]) => method === methods.commit)).toEqual([
      methods.commit, { transferId: options.transferId }, undefined,
    ])
    expect(rpc.mock.calls.some(([method]) => method === methods.read)).toBe(false)
    expect(rpc.mock.calls.at(-1)).toEqual([methods.close, { transferId: options.transferId }])
  })

  it('rejects empty or oversized requests before opening a transfer', async () => {
    const cases = [
      { requestBytes: new Uint8Array(0), maxBytes: 64 },
      { requestBytes: encoder.encode('123456789'), maxBytes: 8 },
    ]
    for (const overrides of cases) {
      const rpc = vi.fn()
      await expect(executeChunkedRpcTransfer(transferOptions(rpc, overrides))).rejects.toThrow('request-too-large')
      expect(rpc).not.toHaveBeenCalled()
    }
  })

  it('closes ACP-style transfers even when open fails, but only closes opened Codex-style transfers', async () => {
    for (const closeOnlyIfOpened of [false, true]) {
      const failure = new Error('open failed')
      const rpc = vi.fn(async (method: string) => {
        if (method === methods.open) throw failure
        return {}
      })

      await expect(executeChunkedRpcTransfer(transferOptions(rpc, { closeOnlyIfOpened }))).rejects.toBe(failure)
      expect(rpc.mock.calls.filter(([method]) => method === methods.close)).toHaveLength(closeOnlyIfOpened ? 0 : 1)
    }
  })

  it('cleans up an opened transfer after failure without masking the original error', async () => {
    const failure = new Error('chunk rejected')
    const rpc = vi.fn(async (method: string) => {
      if (method === methods.chunk) throw failure
      if (method === methods.close) throw new Error('close failed')
      return {}
    })

    await expect(executeChunkedRpcTransfer(transferOptions(rpc, { closeOnlyIfOpened: true }))).rejects.toBe(failure)
    expect(rpc.mock.calls.filter(([method]) => method === methods.close)).toHaveLength(1)
    expect(rpc.mock.calls.some(([method]) => method === methods.commit)).toBe(false)
  })

  it('closes after abort without reusing the aborted signal and preserves the abort error', async () => {
    const controller = new AbortController()
    let enterCommit!: () => void
    const enteredCommit = new Promise<void>(resolve => { enterCommit = resolve })
    const rpc = vi.fn(async (method: string, _params: unknown, signal?: AbortSignal) => {
      if (method === methods.close) throw new Error('close failed')
      if (method !== methods.commit) return {}
      enterCommit()
      return new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
      })
    })
    const options = transferOptions(rpc, { closeOnlyIfOpened: true, signal: controller.signal })
    const pending = executeChunkedRpcTransfer(options)
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })

    await enteredCommit
    controller.abort()
    await rejected
    expect(rpc.mock.calls.at(-1)).toEqual([methods.close, { transferId: options.transferId }])
    expect(rpc.mock.calls.some(([method]) => method === methods.read)).toBe(false)
  })

  it('rejects malformed descriptors before reading and still closes the transfer', async () => {
    const descriptors = [
      { kind: 'unexpected', transferId: 'transfer-1', totalBytes: 2, totalChunks: 1 },
      { kind: 'chunked', transferId: 'another-transfer', totalBytes: 2, totalChunks: 1 },
      { kind: 'chunked', transferId: 'transfer-1', totalBytes: 0, totalChunks: 0 },
      { kind: 'chunked', transferId: 'transfer-1', totalBytes: 1.5, totalChunks: 1 },
      { kind: 'chunked', transferId: 'transfer-1', totalBytes: 65, totalChunks: 9 },
      { kind: 'chunked', transferId: 'transfer-1', totalBytes: 2, totalChunks: 2 },
    ]
    for (const descriptor of descriptors) {
      const rpc = vi.fn(async (method: string) => method === methods.commit ? descriptor : {})
      await expect(executeChunkedRpcTransfer(transferOptions(rpc))).rejects.toThrow('invalid-descriptor')
      expect(rpc.mock.calls.some(([method]) => method === methods.read)).toBe(false)
      expect(rpc.mock.calls.at(-1)?.[0]).toBe(methods.close)
    }
  })

  it('distinguishes ordering, encoding, and size failures while closing the transfer', async () => {
    const cases = [
      { read: { transferId: 'another-transfer', index: 0, data: 'e30=' }, reason: 'ordering' },
      { read: { transferId: 'transfer-1', index: 1, data: 'e30=' }, reason: 'ordering' },
      { read: { transferId: 'transfer-1', index: 0, data: 'e31=' }, reason: 'encoding' },
      { read: { transferId: 'transfer-1', index: 0, data: 42 }, reason: 'encoding' },
      { read: { transferId: 'transfer-1', index: 0, data: bytesToBase64(new Uint8Array(10)) }, reason: 'encoding' },
      { read: { transferId: 'transfer-1', index: 0, data: 'ew==' }, reason: 'size' },
    ]
    for (const { read, reason } of cases) {
      const rpc = vi.fn(async (method: string) => {
        if (method === methods.commit) return { kind: 'chunked', transferId: 'transfer-1', totalBytes: 2, totalChunks: 1 }
        if (method === methods.read) return read
        return {}
      })
      await expect(executeChunkedRpcTransfer(transferOptions(rpc, { canonicalBase64: true }))).rejects.toThrow('invalid-chunk:' + reason)
      expect(rpc.mock.calls.at(-1)?.[0]).toBe(methods.close)
    }
  })

  it('accepts non-canonical padding only when canonical validation is disabled', async () => {
    const makeRpc = () => vi.fn(async (method: string) => {
      if (method === methods.commit) return { kind: 'chunked', transferId: 'transfer-1', totalBytes: 2, totalChunks: 1 }
      if (method === methods.read) return { transferId: 'transfer-1', index: 0, data: 'e31=' }
      return {}
    })

    await expect(executeChunkedRpcTransfer(transferOptions(makeRpc(), { canonicalBase64: true }))).rejects.toThrow('invalid-chunk:encoding')
    await expect(executeChunkedRpcTransfer(transferOptions(makeRpc()))).resolves.toEqual({})
  })

  it('lets callers classify an empty response chunk as encoding or size', async () => {
    const rpc = vi.fn(async (method: string) => {
      if (method === methods.commit) return { kind: 'chunked', transferId: 'transfer-1', totalBytes: 1, totalChunks: 1 }
      if (method === methods.read) return { transferId: 'transfer-1', index: 0, data: '' }
      return {}
    })

    await expect(executeChunkedRpcTransfer(transferOptions(rpc, { canonicalBase64: true, rejectEmptyChunk: true }))).rejects.toThrow('invalid-chunk:encoding')
    await expect(executeChunkedRpcTransfer(transferOptions(rpc, { canonicalBase64: true }))).rejects.toThrow('invalid-chunk:size')
  })

  it('lets callers choose whether oversized encoded chunks fail before decoding', async () => {
    const rpc = vi.fn(async (method: string) => {
      if (method === methods.commit) return { kind: 'chunked', transferId: 'transfer-1', totalBytes: 10, totalChunks: 2 }
      if (method === methods.read) return { transferId: 'transfer-1', index: 0, data: bytesToBase64(new Uint8Array(10)) }
      return {}
    })

    await expect(executeChunkedRpcTransfer(transferOptions(rpc, { canonicalBase64: true, enforceEncodedChunkLength: true }))).rejects.toThrow('invalid-chunk:encoding')
    await expect(executeChunkedRpcTransfer(transferOptions(rpc, { canonicalBase64: true, enforceEncodedChunkLength: false }))).rejects.toThrow('invalid-chunk:size')
  })

  it('lets callers opt into legacy Codex descriptor checks', async () => {
    const rpc = vi.fn(async (method: string) => {
      if (method === methods.commit) return { kind: 'legacy', transferId: 'transfer-1', totalBytes: 2, totalChunks: 1 }
      if (method === methods.read) return { transferId: 'transfer-1', index: 0, data: 'e30=' }
      return {}
    })

    await expect(executeChunkedRpcTransfer(transferOptions(rpc, { canonicalBase64: true }))).rejects.toThrow('invalid-descriptor')
    await expect(executeChunkedRpcTransfer(transferOptions(rpc, { canonicalBase64: true, strictDescriptor: false }))).resolves.toEqual({})
  })
})

describe('client transfer adapters', () => {
  it('keeps ACP domain errors for malformed descriptors, chunk ordering, encoding, and size', async () => {
    const cases = [
      {
        name: 'descriptor',
        commit: () => ({ kind: 'chunked', transferId: 'another-transfer', totalBytes: 2, totalChunks: 1 }),
        message: 'Invalid ACP transfer descriptor.',
      },
      {
        name: 'ordering',
        read: (transferId: string) => ({ transferId, index: 1, data: 'e30=' }),
        message: 'Invalid ACP transfer chunk.',
      },
      {
        name: 'encoding',
        read: (transferId: string) => ({ transferId, index: 0, data: 'e31=' }),
        message: 'Invalid ACP transfer chunk.',
      },
      {
        name: 'empty encoding',
        read: (transferId: string) => ({ transferId, index: 0, data: '' }),
        message: 'Invalid ACP transfer chunk.',
      },
      {
        name: 'size',
        read: (transferId: string) => ({ transferId, index: 0, data: 'ew==' }),
        message: 'Invalid ACP transfer chunk size or encoding.',
      },
    ]
    for (const testCase of cases) {
      let transferId = ''
      const rpc = vi.fn(async (method: string, params: any) => {
        if (method === 'agent.acp.transfer.open') {
          transferId = params.transferId
          return {}
        }
        if (method === 'agent.acp.transfer.commit') {
          return testCase.commit?.() ?? { kind: 'chunked', transferId, totalBytes: 2, totalChunks: 1 }
        }
        if (method === 'agent.acp.transfer.read') return testCase.read!(transferId)
        return {}
      })
      const client = new AgentAcpClient({ rpc } as never)

      await expect(client.transferCall('dsh/sessionHistory', { sessionId: 'saved' })).rejects.toMatchObject({
        code: 'INVALID_RESPONSE',
        message: testCase.message,
      })
      expect(rpc.mock.calls.at(-1)?.[0]).toBe('agent.acp.transfer.close')
    }
  })

  it('closes ACP transfers even when the open RPC itself fails', async () => {
    const failure = Object.assign(new Error('connection lost'), { code: 'TRANSPORT_CLOSED' })
    const rpc = vi.fn(async (method: string) => {
      if (method === 'agent.acp.transfer.open') throw failure
      return {}
    })
    const client = new AgentAcpClient({ rpc } as never)

    await expect(client.transferCall('dsh/sessionHistory', { sessionId: 'saved' })).rejects.toBe(failure)
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['agent.acp.transfer.open', 'agent.acp.transfer.close'])
  })

  it('decodes a chunked Codex response through the shared loop without a commit timeout override', async () => {
    const response = { turn: { id: 'turn_1' }, output: 'x'.repeat(600_000) }
    const responseBytes = encoder.encode(JSON.stringify(response))
    let transferId = ''
    const rpc = vi.fn(async (method: string, params: any) => {
      if (method === 'codex.app.transfer.open') {
        transferId = params.transferId
        return {}
      }
      if (method === 'codex.app.transfer.commit') {
        return {
          kind: 'chunked',
          transferId,
          totalBytes: responseBytes.byteLength,
          totalChunks: Math.ceil(responseBytes.byteLength / CODEX_APP_TRANSFER_CHUNK_BYTES),
        }
      }
      if (method === 'codex.app.transfer.read') {
        return {
          transferId,
          index: params.index,
          data: bytesToBase64(responseBytes.subarray(
            params.index * CODEX_APP_TRANSFER_CHUNK_BYTES,
            (params.index + 1) * CODEX_APP_TRANSFER_CHUNK_BYTES,
          )),
        }
      }
      return {}
    })
    const client = new CodexRemoteClient({ rpc } as never)

    await expect(client.request('turn/start', imagePrompt())).resolves.toEqual(response)
    expect(rpc.mock.calls.find(([method]) => method === 'codex.app.transfer.commit')).toEqual([
      'codex.app.transfer.commit', { transferId }, undefined,
    ])
    expect(rpc.mock.calls.filter(([method]) => method === 'codex.app.transfer.read').map(([, params]) => params.index)).toEqual([0, 1])
    expect(rpc.mock.calls.at(-1)).toEqual(['codex.app.transfer.close', { transferId }])
  })

  it('keeps Codex domain errors for malformed descriptors, chunk ordering, encoding, and size', async () => {
    const cases = [
      {
        part: 'transfer descriptor',
        commit: () => ({ kind: 'chunked', transferId: 'another-transfer', totalBytes: 2, totalChunks: 1 }),
      },
      {
        part: 'transfer ordering',
        read: (transferId: string) => ({ transferId, index: 1, data: 'e30=' }),
      },
      {
        part: 'transfer data',
        read: (transferId: string) => ({ transferId, index: 0, data: 'e31=' }),
      },
      {
        part: 'transfer chunk',
        read: (transferId: string) => ({ transferId, index: 0, data: 'ew==' }),
      },
      {
        part: 'transfer chunk',
        read: (transferId: string) => ({ transferId, index: 0, data: '' }),
      },
    ]
    for (const testCase of cases) {
      let transferId = ''
      const rpc = vi.fn(async (method: string, params: any) => {
        if (method === 'codex.app.transfer.open') {
          transferId = params.transferId
          return {}
        }
        if (method === 'codex.app.transfer.commit') {
          return testCase.commit?.() ?? { kind: 'chunked', transferId, totalBytes: 2, totalChunks: 1 }
        }
        if (method === 'codex.app.transfer.read') return testCase.read!(transferId)
        return {}
      })
      const client = new CodexRemoteClient({ rpc } as never)

      await expect(client.request('turn/start', imagePrompt())).rejects.toMatchObject({
        code: 'INVALID_MESSAGE',
        message: 'The Host returned an invalid Codex ' + testCase.part + '.',
      })
      expect(rpc.mock.calls.at(-1)?.[0]).toBe('codex.app.transfer.close')
    }
  })

  it('retains legacy Codex descriptor checks when bounds and chunk counts match', async () => {
    let transferId = ''
    const rpc = vi.fn(async (method: string, params: any) => {
      if (method === 'codex.app.transfer.open') {
        transferId = params.transferId
        return {}
      }
      if (method === 'codex.app.transfer.commit') {
        return { kind: 'legacy', transferId, totalBytes: 2, totalChunks: 1 }
      }
      if (method === 'codex.app.transfer.read') return { transferId, index: 0, data: 'e30=' }
      return {}
    })
    const client = new CodexRemoteClient({ rpc } as never)

    await expect(client.request('turn/start', imagePrompt())).resolves.toEqual({})
    expect(rpc.mock.calls.at(-1)?.[0]).toBe('codex.app.transfer.close')
  })

  it('does not close a Codex transfer whose open RPC failed', async () => {
    const failure = new Error('open failed')
    const rpc = vi.fn(async (method: string) => {
      if (method === 'codex.app.transfer.open') throw failure
      return {}
    })
    const client = new CodexRemoteClient({ rpc } as never)

    await expect(client.request('turn/start', imagePrompt())).rejects.toBe(failure)
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['codex.app.transfer.open'])
  })

  it('forwards abort to an opened Codex transfer and closes it without the aborted signal', async () => {
    const controller = new AbortController()
    let transferId = ''
    let enterCommit!: () => void
    const enteredCommit = new Promise<void>(resolve => { enterCommit = resolve })
    const rpc = vi.fn(async (method: string, params: any, signal?: AbortSignal) => {
      if (method === 'codex.app.transfer.open') {
        transferId = params.transferId
        return {}
      }
      if (method !== 'codex.app.transfer.commit') return {}
      enterCommit()
      return new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
      })
    })
    const client = new CodexRemoteClient({ rpc } as never)
    const pending = client.request('turn/start', imagePrompt(), controller.signal)
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })

    await enteredCommit
    controller.abort()
    await rejected
    expect(rpc.mock.calls.at(-1)).toEqual(['codex.app.transfer.close', { transferId }])
    expect(rpc.mock.calls.some(([method]) => method === 'codex.app.transfer.read')).toBe(false)
  })
})
