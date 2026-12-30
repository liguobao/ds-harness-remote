import { createHmac, timingSafeEqual } from 'node:crypto'

export interface RelayConfig { endpoint: string; secret: string }

export function relayConfig(endpoint = '', secret = ''): RelayConfig | undefined {
  if (!endpoint && !secret) return undefined
  const input = endpoint.includes('://') ? endpoint : 'ws://' + endpoint
  const url = URL.parse(input)
  if (!url || !['ws:', 'wss:'].includes(url.protocol) || !['/', '/ws'].includes(url.pathname)
    || url.username || url.password || /[?#@\\\s]/.test(input)
    || !/^[\w-]{32,128}$/.test(secret)) throw new Error('Invalid independent Relay configuration')
  url.pathname = '/ws'
  return { endpoint: url.href, secret }
}

export async function reserveRelay(config: RelayConfig, connectionId: string, host: string, client: string) {
  const issued = Date.now()
  const url = new URL('/reserve', config.endpoint)
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  const body = JSON.stringify({ connectionId, host, client, nodeId: url.host, issued })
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
  if (!Number.isSafeInteger(epoch) || epoch <= 0 || proof.length !== expected.length
    || !timingSafeEqual(proof, Buffer.from(expected))) return undefined
  const assignment = (device: string, peer: string) => ({
    relayEndpoint: config.endpoint, relayNodeId: url.host, relayEpoch: epoch,
    relayTicket: createHmac('sha256', config.secret)
      .update(JSON.stringify(['relay.attach', url.host, epoch, connectionId, device, peer])).digest('base64url'),
  })
  return { host: assignment(host, client), client: assignment(client, host) }
}
