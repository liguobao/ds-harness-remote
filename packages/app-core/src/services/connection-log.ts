import type { AdaptiveConnectionDetails } from '@ds-harness-remote/webrtc'

/** Payload-free diagnostics for the current app process, bounded to 500 events. */
const entries: string[] = []
const limit = 500
const allowed = new Set(['delayMs', 'timeoutMs', 'preferLan', 'attempt', 'forceRelay', 'phase', 'reason', 'closeCode', 'heartbeatTimeout', 'serverShutdown', 'transport',
  'bootstrapMs', 'credentialLoadMs', 'directoryMs', 'autoConnectWaitMs', 'gatewayResolveMs',
  'relaySocketOpenMs', 'relayAttachMs', 'hostDescribeMs', 'startupToReadyMs',
  'fastLan', 'controlReadyMs', 'acceptedMs', 'clientIceMs', 'rtcReadyMs', 'noiseReadyMs', 'totalMs',
  'stageMs', 'lateMs', 'background', 'available', 'retryable', 'code', 'stream', 'generation', 'routeChanged', 'gatewayCached',
  'closeSource', 'channelState', 'bufferedBytes', 'connectionState', 'iceConnectionState', 'localCandidates', 'remoteCandidates', 'localScope', 'remoteScope', 'rttMs',
  'protocol', 'localCandidateType', 'remoteCandidateType', 'status', 'durationMs', 'method', 'request', 'stage', 'errorName', 'lane',
  'listed', 'resolved', 'unpinned', 'keyMismatch', 'lookupFailed', 'missingTrusted', 'from', 'to', 'outcome', 'relaySentBytes', 'relayReceivedBytes'])
const safeWords = new Set(['hit', 'miss', 'local', 'remote', 'route-change', 'network-restored', 'foreground', 'periodic',
  'cleanup', 'control', 'negotiation', 'path', 'capabilities', 'subscriptions', 'busy', 'events', 'follow',
  'scheduled', 'exhausted', 'delayed', 'background', 'preference', 'recovery', 'transport', 'loading', 'authenticating',
  'private', 'public', 'loopback', 'link-local', 'cgnat', 'reserved', 'start', 'stop',
  'cooldown', 'paused', 'backoff', 'kept', 'reconnect', 'authenticated-progress', 'recheck',
  'auto', 'lan', 'p2p', 'turn', 'relay', 'starting', 'secure', 'ready', 'failed',
  'partial-send', 'receive-error', 'pc-terminal', 'ice-terminal', 'send-stall', 'send-watchdog', 'open', 'closing',
  'closed', 'new', 'connecting', 'connected', 'disconnected', 'checking', 'completed', 'file-read', 'text-decode', 'outside-root',
  'gathering', 'complete', 'host', 'srflx', 'prflx', 'GET', 'POST', 'PATCH', 'DELETE',
  'tcp', 'udp', 'reassembly', 'message-handler', 'control-closed', 'webrtc-closed', 'timeout', 'network', 'control-close', 'control-error', 'invalid-control-frame',
  'transport-close', 'data-channel-close', 'decrypt', 'decode', 'dispatch', 'unknown',
  'auth', 'devices', 'device-directory', 'account', 'turn', 'routing', 'primary', 'pro', 'shared', 'other', 'authorization', 'handshake', 'unavailable', 'Relay', 'TURN', 'P2P', 'LAN', 'activated', 'skipped-not-higher', 'rejected', 'aborted', 'reorder-gap-timeout', 'TimeoutError', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'ZodError'])

// Server and Gateway codes can be arbitrary strings. Keep their vocabulary separate
// from ordinary log labels and never serialize a failure object or its message.
const codes = new Set([
  'RPC_TIMEOUT', 'STREAM_TIMEOUT', 'TRANSPORT_SETUP_FAILED', 'TRANSPORT_CLOSED', 'CLIENT_CLOSED',
  'CONNECTION_FAILED', 'CONNECTION_REPLACED', 'DEVICE_OFFLINE', 'HOST_OFFLINE', 'DEVICE_NOT_FOUND',
  'AUTH_REQUIRED', 'AUTH_INVALID', 'TOKEN_EXPIRED', 'DEVICE_REVOKED', 'MEMBERSHIP_REQUIRED',
  'RATE_LIMITED', 'INVALID_MESSAGE', 'METHOD_NOT_FOUND', 'METHOD_NOT_ALLOWED', 'DISCONNECTED',
  'gateway/service-unavailable', 'gateway/invocation-unavailable', 'gateway/arguments-invalid', 'internal',
])

export function connectionErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') return undefined
  return codes.has(error.code) ? error.code : 'unknown'
}

// Never stringify arbitrary errors, URLs, server responses, SDP or business data.
function safeValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value
  if (typeof value === 'string') return safeWords.has(value) ? value : '[redacted]'
  if (depth < 2 && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).filter(([key]) => ['host', 'srflx', 'prflx', 'relay'].includes(key))
      .map(([key, child]) => [key, safeValue(child, depth + 1)]))
  }
  return '[redacted]'
}

// Opaque node IDs and private authorities are useful only for correlating retries
// within this process. Stop allocating aliases at the limit instead of reusing them.
const endpointRefs = new Map<string, number>()
function endpointRef(key: string): number | undefined {
  const existing = endpointRefs.get(key)
  if (existing !== undefined) return existing
  if (endpointRefs.size >= 128) return undefined
  const ref = endpointRefs.size + 1
  endpointRefs.set(key, ref)
  return ref
}

// Only accept a DNS authority from the gateway origin or selected Relay.
// Never pass WebRTC candidates, arbitrary URLs or server messages through here.
function diagnosticHost(authority?: string): string {
  if (!authority || authority.length > 260 || /^(?:eyJ|dshrt\.)/i.test(authority)) return 'unknown'
  const match = /^([a-z0-9.-]+|\[[a-f0-9:.]+\])(?::([1-9]\d{0,4}))?$/i.exec(authority)
  if (!match || Number(match[2]) > 65535) return 'unknown'
  const host = match[1]!.toLowerCase().replace(/\.$/, '')
  const port = match[2] ? ':' + match[2] : ''
  if (host.length <= 253 && /\.[a-z]{2,63}$/.test(host)
    && !/\.(?:localhost|local|localdomain|lan|home|internal|intranet|corp|private|arpa|onion|ts\.net)$/.test(host)
    && !/(?:^|\.)\d{1,3}(?:\.\d{1,3}){3}\./.test(host)
    && host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return host + port
  }
  const ref = endpointRef('host:' + host)
  return ref === undefined ? '[redacted]' : 'host#' + ref + port
}

export interface ConnectionLogEndpoints {
  gateway: string
  relay?: AdaptiveConnectionDetails['relay']
}

function diagnosticEndpoints({ gateway, relay }: ConnectionLogEndpoints) {
  const gatewayHost = diagnosticHost(/^https?:\/\/([^/?#]+)/i.exec(gateway)?.[1])
  if (!relay) return { gatewayHost }
  if (relay.path === 'control') return { gatewayHost, relayPath: 'control', relayHost: gatewayHost }
  return {
    gatewayHost, relayPath: 'node', relayHost: diagnosticHost(relay.host),
    relayNodeRef: typeof relay.id === 'string' && /^[a-z0-9_.:-]{1,128}$/i.test(relay.id)
      ? endpointRef('node:' + relay.id) : undefined,
  }
}

type ConnectionLogListener = (line: string) => void
const listeners = new Set<ConnectionLogListener>()

/** Copy of the bounded in-process diagnostics buffer. */
export function connectionLogEntries(): readonly string[] {
  return [...entries]
}

/** Subscribe to new diagnostic lines; returns an unsubscribe function. */
export function subscribeConnectionLog(listener: ConnectionLogListener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function connectionLog(
  event: 'startup' | 'connect' | 'handshake' | 'disconnect' | 'rtc-state' | 'fallback' | 'selected-path' | 'relay-path' | 'stream-failed'
    | 'upgrade-probe' | 'network-change' | 'carrier-check' | 'stream-ended' | 'connect-stage'
    | 'recovery' | 'app-state' | 'route' | 'session-restore' | 'foreground-service'
    | 'workspace-text-preview' | 'health-failed' | 'secure-send-failed' | 'secure-receive-failed' | 'http' | 'devices' | 'transport-upgrade',
  fields: Record<string, unknown> = {},
  endpoints?: ConnectionLogEndpoints,
): void {
  const safe = Object.fromEntries(Object.entries(fields)
    .filter(([key, value]) => allowed.has(key) && value !== undefined)
    .map(([key, value]) => [key, key === 'code'
      ? (typeof value === 'string' && codes.has(value) ? value : 'unknown')
      : safeValue(value)]))
  if (endpoints) Object.assign(safe, diagnosticEndpoints(endpoints))
  const line = `${new Date().toISOString()} ${event} ${JSON.stringify(safe)}`
  entries.push(line)
  if (entries.length > limit) entries.splice(0, entries.length - limit)
  try { console.info(`[ds-harness-remote] ${line}`) } catch { /* Diagnostics must not break connections. */ }
  for (const listener of [...listeners]) {
    try { listener(line) } catch { /* Diagnostics must not break connections. */ }
  }
}

export function connectionLogText(version: string): string {
  return `DSH Remote connection diagnostics\nApp version: ${version.replace(/[^a-zA-Z0-9.+-]/g, '').slice(0, 80)}\nExported: ${new Date().toISOString()}\nCurrent app process; latest ${limit} events. Credentials and conversation content excluded.\n\n${entries.join('\n')}\n`
}

/** Categorize failure without retaining arbitrary messages from the network. */
export function connectionFailure(error: unknown): string {
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout'
  const code = connectionErrorCode(error)
  if (code === 'RPC_TIMEOUT' || code === 'STREAM_TIMEOUT') return 'timeout'
  const message = error instanceof Error ? error.message.toLowerCase() : ''
  if (/timed? ?out|timeout/.test(message)) return 'timeout'
  if (/unauthor|forbidden|credential|token|401|403/.test(message)) return 'authorization'
  if (/noise|handshake|identity|trust|key/.test(message)) return 'handshake'
  if (/unsupported|unavailable|no supported/.test(message)) return 'unavailable'
  if (/network|socket|econn|connection (?:lost|closed|failed)/.test(message)) return 'network'
  return 'unknown'
}
