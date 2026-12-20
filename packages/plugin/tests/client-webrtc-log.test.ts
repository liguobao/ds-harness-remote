import { describe, expect, it } from 'vitest'
import { RtcConnectError, type RtcConnectionDiagnostics } from '@ds-harness-remote/webrtc'
import { rtcFailureCode, webrtcDiagnosticsLogFields } from '../src/client-runtime-contract.js'
import { SafeLogger } from '../src/logging.js'

describe('Client WebRTC logs', () => {
  it('keeps useful diagnostics without addresses, URLs, or unexpected backend strings', () => {
    const candidate = {
      total: 2,
      byType: { host: 1, '203.0.113.10': 1 },
      byFamily: { ipv4: 1 },
      byScope: { public: 1 },
      byProtocol: { udp: 1, 'turn:private.example': 1 },
    }
    const pairs = {
      total: 1,
      nominated: 0,
      selected: 0,
      byState: { failed: 1, 'credential=hidden': 1 },
      byLocalType: { host: 1 },
      byRemoteType: { relay: 1 },
      byLocalFamily: { ipv4: 1 },
      byRemoteFamily: { ipv4: 1 },
      byLocalScope: { public: 1 },
      byRemoteScope: { public: 1 },
    }
    const diagnostics = {
      role: 'initiator',
      connectionState: '203.0.113.10',
      iceConnectionState: 'failed',
      iceGatheringState: 'wss://private.example',
      localCandidates: candidate,
      remoteCandidates: candidate,
      candidatePairs: pairs,
      filteredLocalCandidates: candidate,
      filteredCandidatePairs: candidate,
      selectedPath: {
        transport: 'turn',
        mode: 'TURN',
        relayUrl: 'turn:private.example?credential=hidden',
        localCandidateType: 'host',
        remoteCandidateType: '198.51.100.20',
        protocol: 'udp',
        relayProtocol: 'credential=hidden',
        currentRoundTripTimeMs: 8,
      },
    } as unknown as RtcConnectionDiagnostics

    const fields = webrtcDiagnosticsLogFields(diagnostics)
    expect(fields).toMatchObject({
      rtcConnectionState: 'unknown',
      rtcIceConnectionState: 'failed',
      rtcIceGatheringState: 'unknown',
      rtcLocalCandidates: { total: 2, byType: { host: 1 }, byProtocol: { udp: 1 } },
      rtcCandidatePairs: { total: 1, byState: { failed: 1 } },
      rtcSelectedPath: { transport: 'turn', mode: 'TURN', localCandidateType: 'host', protocol: 'udp', currentRoundTripTimeMs: 8 },
    })
    expect(fields.rtcSelectedPath).not.toHaveProperty('relayUrl')
    expect(fields.rtcSelectedPath).not.toHaveProperty('remoteCandidateType')
    expect(JSON.stringify(fields)).not.toMatch(/203\.0\.113\.10|198\.51\.100\.20|private\.example|credential=hidden/)
  })

  it('logs only approved RTC codes for fallback errors', () => {
    const lines: string[] = []
    const logger = new SafeLogger({
      debug: line => lines.push(line), info: line => lines.push(line),
      warn: line => lines.push(line), error: line => lines.push(line),
    }, 'debug')
    const timeout = new RtcConnectError('RTC_CONNECT_TIMEOUT', 'TURN failed at turn:private.example?credential=hidden')
    const unknown = Object.assign(new Error('wss://private.example?token=hidden'), { code: 'RTC_FAILED secret=hidden' })

    logger.warn('remote Harness TURN WebRTC failed; using relay', { reasonCode: rtcFailureCode(timeout) })
    logger.warn('remote Harness direct WebRTC failed; trying TURN', { reasonCode: rtcFailureCode(unknown) })

    expect(lines[0]).toContain('"reasonCode":"RTC_CONNECT_TIMEOUT"')
    expect(lines[1]).toContain('"reasonCode":"RTC_FAILED"')
    expect(lines.join(' ')).not.toMatch(/private\.example|credential=hidden|token=hidden|secret=hidden/)
  })
})
