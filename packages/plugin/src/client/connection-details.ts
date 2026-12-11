import type { Translate } from '../client-locale.js'
import { formatBitrate, formatByteSize, formatLocalTime, shortDeviceId, transportLabel } from './presentation.js'
import type { ClientReact, RemoteStatus } from './types.js'

/** Shared read-only connection facts for the session header and borrowed models. */
export function renderConnectionDetails(React: ClientReact, status: Pick<RemoteStatus, 'network' | 'transport' | 'target'>, t: Translate): unknown {
  const transport = status.network?.webRtc?.mode ?? status.transport ?? 'Disconnected'
  const routeVia = transport === 'P2P'
    ? t('connectionRouteP2p')
    : transport === 'TURN'
      ? t('connectionRouteTurn')
      : transport === 'Relay'
        ? t('connectionRouteRelay')
        : t('connectionRouteLan')
  const routeViaDetail = transport === 'P2P'
    ? t('connectionRouteP2pDetail')
    : transport === 'TURN'
      ? t('connectionRouteTurnDetail')
      : transport === 'Relay'
        ? t('connectionRouteRelayDetail')
        : t('connectionRouteLanDetail')
  const network = status.network
  const webRtc = network?.webRtc
  const controlStateLabel = network?.controlChannelState === 'connecting'
    ? t('controlStateConnecting')
    : network?.controlChannelState === 'open'
      ? t('controlStateOpen')
      : network?.controlChannelState === 'closing'
        ? t('controlStateClosing')
        : t('controlStateClosed')
  const detailValue = (value: string | number | undefined): string => value === undefined || value === ''
    ? t('notProvided')
    : String(value)
  const candidateLabel = (value: string | undefined): string => value === 'host'
    ? t('candidateHost')
    : value === 'srflx'
      ? t('candidateSrflx')
      : value === 'prflx'
        ? t('candidatePrflx')
        : value === 'relay'
          ? t('candidateRelay')
          : detailValue(value)
  const fact = (label: string, value: string, mono = false): unknown => React.createElement('div', null,
    React.createElement('dt', null, label),
    React.createElement('dd', { className: mono ? 'isMono' : undefined, title: mono ? value : undefined }, value))
  return React.createElement('div', { className: 'dshRemoteRouteContent' },
      React.createElement('ol', null,
        React.createElement('li', null,
          React.createElement('small', null, t('connectionRouteFrom')),
          React.createElement('strong', null, network?.local.name ?? t('connectionRouteCurrentDevice')),
          network === undefined ? null : React.createElement('span', null, `${network.local.platform} · ${shortDeviceId(network.local.deviceId)}`)),
        React.createElement('li', null,
          React.createElement('small', null, t('connectionRouteVia')),
          React.createElement('strong', null, routeVia),
          React.createElement('span', null, routeViaDetail)),
        React.createElement('li', null,
          React.createElement('small', null, t('connectionRouteTo')),
          React.createElement('strong', null, network?.remote.name ?? status.target?.name ?? t('host')),
          React.createElement('span', null, network === undefined
            ? t('connectionRouteHost')
            : `${network.remote.platform} · ${shortDeviceId(network.remote.deviceId)}`))),
      network === undefined ? null : React.createElement('section', { className: 'dshRemoteRouteSection' },
        React.createElement('h3', null, t('connectionDetailsConnection')),
        React.createElement('dl', null,
          fact(t('connectionId'), detailValue(network.connectionId), true),
          fact(t('connectedAt'), network.connectedAt === undefined ? t('notProvided') : formatLocalTime(network.connectedAt)),
          fact(t('preferredTransports'), network.preferredTransports.map(value => transportLabel(value, t)).join(' → ')),
          fact(t('controlChannel'), `WebSocket · ${controlStateLabel}`),
          fact(t('controlAddress'), network.controlChannelUrl, true))),
      webRtc === undefined ? null : React.createElement('section', { className: 'dshRemoteRouteSection' },
        React.createElement('h3', null, t('connectionDetailsWebRtc')),
        React.createElement('dl', null,
          fact(t('peerState'), `${webRtc.connectionState} · ICE ${webRtc.iceConnectionState}`),
          fact(t('dataChannel'), detailValue(webRtc.dataChannelState)),
          fact(t('localCandidate'), candidateLabel(webRtc.localCandidateType)),
          fact(t('remoteCandidate'), candidateLabel(webRtc.remoteCandidateType)),
          fact(t('localAddress'), detailValue(webRtc.localAddress), true),
          fact(t('remoteAddress'), detailValue(webRtc.remoteAddress), true),
          fact(t('networkProtocol'), detailValue(webRtc.protocol?.toUpperCase())),
          fact(t('relayProtocol'), detailValue(webRtc.relayProtocol?.toUpperCase())),
          fact(t('roundTripTime'), webRtc.currentRoundTripTimeMs === undefined
            ? t('notProvided')
            : `${webRtc.currentRoundTripTimeMs.toLocaleString()} ms`),
          fact(t('availableBitrate'), webRtc.availableOutgoingBitrate === undefined
            ? t('notProvided')
            : formatBitrate(webRtc.availableOutgoingBitrate)),
          fact(t('bytesSent'), webRtc.bytesSent === undefined ? t('notProvided') : formatByteSize(webRtc.bytesSent)),
          fact(t('bytesReceived'), webRtc.bytesReceived === undefined ? t('notProvided') : formatByteSize(webRtc.bytesReceived)))),
      React.createElement('p', null, t('connectionRouteEncrypted')))
}
