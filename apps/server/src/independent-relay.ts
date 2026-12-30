import { createHmac } from 'node:crypto'

export interface RelayConfig { endpoint: string; secret: string }

export function relayConfig(endpoint = '', secret = ''): RelayConfig | undefined {
  if (!endpoint && !secret) return undefined
  const url = URL.parse(endpoint)
  if (!url || url.pathname !== '/ws' || endpoint !== url.protocol + '//' + url.host + '/ws'
    || !(url.protocol === 'wss:' || (url.protocol === 'ws:' && url.hostname === '127.0.0.1'))
    || !/^[\w-]{32,128}$/.test(secret)) throw new Error('Invalid independent Relay configuration')
  return { endpoint, secret }
}

export async function reserveRelay(config: RelayConfig, connectionId: string, host: string, client: string) {
  const epoch = Date.now()
  const url = new URL('/reserve', config.endpoint)
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1500),
    headers: { authorization: 'Bearer ' + config.secret, 'content-type': 'application/json' },
    body: JSON.stringify({ connectionId, host, client, nodeId: url.host, epoch }),
  })
  if (response.status !== 204) {
    await response.body?.cancel()
    return undefined
  }
  const assignment = (device: string, peer: string) => ({
    relayEndpoint: config.endpoint, relayNodeId: url.host, relayEpoch: epoch,
    relayTicket: createHmac('sha256', config.secret)
      .update(JSON.stringify(['relay.attach', url.host, epoch, connectionId, device, peer])).digest('base64url'),
  })
  return { host: assignment(host, client), client: assignment(client, host) }
}
