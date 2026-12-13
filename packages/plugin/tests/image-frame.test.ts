import { describe, expect, it } from 'vitest'
import { createEvent, encodeMessage, imageFrameReceiver, MAX_SECURE_MESSAGE_BYTES } from '@ds-harness-remote/protocol'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { imageFrameParts } from '../src/image-frame.js'

describe('large inline image notifications', () => {
  it('delivers complete image events under the negotiated limit and discards interrupted assemblies', async () => {
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' + 'A'.repeat(MAX_SECURE_MESSAGE_BYTES)
    const image = { type: 'image', mimeType: 'image/png', data }
    await runScenarios((['acp', 'codex'] as const).map(domain => ({
      name: domain,
      run() {
        const acp = domain === 'acp'
        const event = acp ? 'agent.acp.frame' : 'codex.app.frame'
        const frame = acp
          ? { method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: image } } }
          : { method: 'item/completed', params: { threadId: 't', item: { type: 'imageGeneration', result: data } } }
        const original = { streamId: acp ? 'session:s' : 'stream', frame }
        const limit = acp ? MAX_SECURE_MESSAGE_BYTES : MAX_SECURE_MESSAGE_BYTES / 2
        const parts = imageFrameParts(event, original, limit)!
        expect(parts.length).toBeGreaterThan(2)
        const receive = imageFrameReceiver(domain)
        for (const part of parts) {
          expect(encodeMessage(createEvent(event, part)).length).toBeLessThanOrEqual(limit)
        }
        expect(parts.filter((_, index) => index !== 1).map(receive).filter(Boolean)).toEqual([])
        expect(receive(parts[0]!)).toBeUndefined()
        expect(receive({ ...parts[1]!, streamId: 'other' })).toBeUndefined()
        expect(parts.slice(2).map(receive).filter(Boolean)).toEqual([])
        expect(parts.map(receive).filter(Boolean)).toEqual([original])
        expect(receive(parts.at(-1)!)).toBeUndefined()
      },
    })))
  })

  it('does not split oversized text, tool arguments or permission requests', () => {
    const image = { type: 'image', data: 'A'.repeat(8192) }
    const split = (method: string, params: unknown) => imageFrameParts('codex.app.frame', {
      streamId: 'stream', frame: { method, params },
    }, 2048)
    expect(split('item/completed', { item: { type: 'agentMessage', text: image.data, content: [image] } })).toBeUndefined()
    expect(split('item/completed', { item: { type: 'mcpToolCall', arguments: image.data } })).toBeUndefined()
    expect(split('item/completed', { item: { type: 'mcpToolCall', arguments: image } })).toBeUndefined()
    expect(split('item/commandExecution/requestApproval', { item: image })).toBeUndefined()
  })
})
