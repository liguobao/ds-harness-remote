import { createHmac, timingSafeEqual } from 'node:crypto'

export interface RelayConfig { endpoint: string; secret: string }

export function relayConfig(env = process.env): RelayConfig | undefined {
  const endpoint = env.DSH_RELAY_ENDPOINT
  const secret = env.DSH_RELAY_SECRET
  if (!endpoint || !secret || !/^[\w-]{32,128}$/.test(secret)) return undefined
  const input = endpoint.includes('://') ? endpoint : 'ws://' + endpoint
  const url = URL.parse(input)
  if (!url || !['ws:', 'wss:'].includes(url.protocol) || !['/', '/ws'].includes(url.pathname)
    || url.port === '0' || url.username || url.password || /[?#@\\\s]/.test(input)
    || !/^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)) return undefined
  // Match the public gateway's address policy before sending any reservation.
  const [a, b, c] = url.hostname.split('.').map(Number)
  if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99)))
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113)) return undefined
  url.pathname = '/ws'
  return { endpoint: url.href, secret }
}

export async function reserveRelay(config: RelayConfig, connectionId: string, host: string, client: string, probe = false) {
  const issued = Date.now()
  const url = new URL('/reserve', config.endpoint)
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  const body = JSON.stringify({ connectionId, host, client, nodeId: url.host, issued, ...(probe && { probe: true }) })
  const signature = createHmac('sha256', config.secret).update('reserve:' + body).digest('base64url')
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1500),
    headers: { authorization: 'HMAC ' + signature, 'content-type': 'application/json' },
    body,
  })
  if (response.status !== 204) {
    await response.body?.cancel()
    return undefined
  }
  const epoch = Number(response.headers.get('x-relay-epoch'))
  const proof = Buffer.from(response.headers.get('x-relay-proof') ?? '')
  const expected = createHmac('sha256', config.secret).update('ready:' + epoch + ':' + body).digest('base64url')
  if (!Number.isSafeInteger(epoch) || epoch <= 0 || epoch >= 2 ** 48 || proof.length !== expected.length
    || !timingSafeEqual(proof, Buffer.from(expected))) return undefined
  const assignment = (device: string, peer: string) => ({
    relayEndpoint: config.endpoint, relayEpoch: epoch,
    relayTicket: createHmac('sha256', config.secret)
      .update(JSON.stringify(['relay.attach', url.host, epoch, connectionId, device, peer])).digest('base64url'),
  })
  return { host: assignment(host, client), client: assignment(client, host) }
}
