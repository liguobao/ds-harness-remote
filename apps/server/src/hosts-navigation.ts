import type { IncomingMessage } from 'node:http'

// Only a user-activated top-level link from the workbench may open the public
// shell. Match the raw request target, not the normalized SPA fallback path.
export function isHostsNavigation({ method, url, headers }: Pick<IncomingMessage, 'method' | 'url' | 'headers'>): boolean {
  return method === 'GET' && url === '/app/hosts' && headers.origin === undefined
    && headers['sec-fetch-mode'] === 'navigate' && headers['sec-fetch-dest'] === 'document'
    && headers['sec-fetch-user'] === '?1'
}
