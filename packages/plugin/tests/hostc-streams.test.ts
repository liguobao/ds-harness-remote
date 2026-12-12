import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { decodeHead, FrameType, type HeaderList, WindowBudget } from '../src/hostc/protocol/index.js'
import { fromRawHeaders } from '../src/hostc/rewrite.js'
import { createStream, type Stream } from '../src/hostc/streams.js'

interface CapturedUpgrade {
  rawHeaders: HeaderList
  headerMap: Map<string, string[]>
}

async function createLoopbackUpgradeServer(): Promise<{
  origin: URL
  nextUpgrade: () => Promise<CapturedUpgrade>
  close: () => Promise<void>
}> {
  const wss = new WebSocketServer({ noServer: true })
  const queue: CapturedUpgrade[] = []
  const waiters: Array<(captured: CapturedUpgrade) => void> = []

  const server = http.createServer((_req, res) => {
    res.writeHead(426)
    res.end()
  })

  server.on('upgrade', (req, socket, head) => {
    const rawHeaders = fromRawHeaders(req.rawHeaders)
    const headerMap = new Map<string, string[]>()
    for (const [name, value] of rawHeaders) {
      const lower = name.toLowerCase()
      const existing = headerMap.get(lower)
      if (existing) {
        existing.push(value)
      } else {
        headerMap.set(lower, [value])
      }
    }
    const captured: CapturedUpgrade = { rawHeaders, headerMap }
    const waiter = waiters.shift()
    if (waiter) {
      waiter(captured)
    } else {
      queue.push(captured)
    }

    wss.handleUpgrade(req, socket, head, ws => {
      wss.emit('connection', ws, req)
    })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  return {
    origin: new URL(`http://127.0.0.1:${port}`),
    nextUpgrade: () => {
      const existing = queue.shift()
      if (existing) return Promise.resolve(existing)
      return new Promise<CapturedUpgrade>(resolve => waiters.push(resolve))
    },
    close: async () => {
      for (const client of wss.clients) {
        client.terminate()
      }
      await new Promise<void>(resolve => wss.close(() => resolve()))
      await new Promise<void>(resolve => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
    },
  }
}

async function runWebSocketUpgrade(target: URL, headers: HeaderList, nextUpgrade: () => Promise<CapturedUpgrade>): Promise<{
  captured: CapturedUpgrade
  status: number
  stream: Stream
}> {
  const upgradePromise = nextUpgrade()
  let resolveHead!: (status: number) => void
  const headPromise = new Promise<number>(resolve => {
    resolveHead = resolve
  })

  const stream = createStream(
    {
      target,
      publicOrigin: 'https://public.example',
      stripResponseHeaders: responseHeaders => responseHeaders,
      send: (type, _streamId, payload) => {
        if (type === FrameType.Head && payload) {
          resolveHead(decodeHead(payload).status)
        }
      },
      log: () => {},
      remove: () => {},
      windowBudget: new WindowBudget(),
    },
    1,
    {
      method: 'GET',
      path: '/ws',
      headers,
      body: false,
      websocket: [],
    },
  )

  stream.start()
  const [captured, status] = await Promise.all([upgradePromise, headPromise])
  return { captured, status, stream }
}

describe('hostc WebSocketStream upgrade headers', () => {
  let closeServer: (() => Promise<void>) | null = null
  const activeStreams: Stream[] = []

  afterEach(async () => {
    while (activeStreams.length > 0) {
      activeStreams.pop()?.abort()
    }
    if (closeServer) {
      const close = closeServer
      closeServer = null
      await close()
    }
  })

  it('forwards prototype-colliding headers, semicolon-joined cookies, comma-joined custom headers, and empty first values on the wire', async () => {
    const server = await createLoopbackUpgradeServer()
    closeServer = server.close

    const scenarios: Array<{
      name: string
      headers: HeaderList
      verify: (captured: CapturedUpgrade) => void
    }> = [
      {
        name: 'Object.prototype colliding headers (Constructor, __proto__, toString, valueOf)',
        headers: [
          ['Constructor', 'v1'],
          ['constructor', 'v2'],
          ['__proto__', 'p1'],
          ['__proto__', 'p2'],
          ['toString', 'ts1'],
          ['valueOf', 'vo1'],
        ],
        verify: captured => {
          expect(captured.headerMap.get('constructor')).toEqual(['v1, v2'])
          expect(captured.headerMap.get('__proto__')).toEqual(['p1, p2'])
          expect(captured.headerMap.get('tostring')).toEqual(['ts1'])
          expect(captured.headerMap.get('valueof')).toEqual(['vo1'])
        },
      },
      {
        name: 'repeated Cookie headers joined with "; " across mixed casing',
        headers: [
          ['Cookie', 'a=1'],
          ['cookie', 'b=2'],
          ['COOKIE', 'c=3'],
        ],
        verify: captured => {
          expect(captured.headerMap.get('cookie')).toEqual(['a=1; b=2; c=3'])
        },
      },
      {
        name: 'repeated custom headers joined with ", " and Host derived from target',
        headers: [
          ['Host', 'public.example'],
          ['X-Custom', 'one'],
          ['x-custom', 'two'],
          ['Origin', 'https://public.example'],
        ],
        verify: captured => {
          expect(captured.headerMap.get('x-custom')).toEqual(['one, two'])
          expect(captured.headerMap.get('host')).toEqual([server.origin.host])
          expect(captured.headerMap.get('origin')).toEqual([server.origin.origin])
        },
      },
      {
        name: 'empty first header values join cleanly for both custom headers and cookies',
        headers: [
          ['X-Empty-First', ''],
          ['X-Empty-First', 'v2'],
          ['Cookie', ''],
          ['Cookie', 'sid=abc'],
        ],
        verify: captured => {
          expect(captured.headerMap.get('x-empty-first')).toEqual([', v2'])
          expect(captured.headerMap.get('cookie')).toEqual(['; sid=abc'])
        },
      },
    ]

    await runScenarios(
      scenarios.map(scenario => ({
        name: scenario.name,
        run: async () => {
          const { captured, status, stream } = await runWebSocketUpgrade(
            server.origin,
            scenario.headers,
            server.nextUpgrade,
          )
          activeStreams.push(stream)
          expect(status).toBe(101)
          scenario.verify(captured)
          stream.abort()
        },
      })),
      async () => {
        while (activeStreams.length > 0) {
          activeStreams.pop()?.abort()
        }
      },
    )
  })
})
