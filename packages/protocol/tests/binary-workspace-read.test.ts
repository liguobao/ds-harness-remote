import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { workspaceDownloadOpenSchema, workspaceDownloadDescriptorSchema, decodeMessage, encodeMessage, WORKSPACE_DOWNLOAD_4M_BYTES } from '../src/index.js'

const fixture = JSON.parse(readFileSync(new URL(
  '../fixtures/protocol/v1/workspace/binary-read.json', import.meta.url,
), 'utf8'))
const message = fixture.message
message.payload.result.data = Uint8Array.from(message.payload.result.data)
const frame = Uint8Array.from(Buffer.from(fixture.frameHex, 'hex'))

it('matches the binary workspace response fixture on encode and decode', () => {
  expect(encodeMessage(message)).toEqual(frame)
  const view = new Uint8Array(frame.length + 7)
  view.set(frame, 7)
  expect(decodeMessage(view.subarray(7))).toEqual(message)
})

it('rejects invalid binary workspace response frames', () => {
  for (const end of [5, 11, frame.length - 3]) {
    expect(() => decodeMessage(frame.subarray(0, end))).toThrow()
  }
  const badVersion = frame.slice()
  badVersion[5] = 2
  expect(() => decodeMessage(badVersion)).toThrow()
  const badHeader = frame.slice()
  new DataView(badHeader.buffer).setUint32(8, 4097)
  expect(() => decodeMessage(badHeader)).toThrow()
  const tooLarge = new Uint8Array(frame.length + WORKSPACE_DOWNLOAD_4M_BYTES)
  tooLarge.set(frame)
  expect(() => decodeMessage(tooLarge)).toThrow()
})

it('negotiates Office metadata separately from the binary response frame', () => {
  const { officeOpen, officeDescriptor } = fixture
  expect(workspaceDownloadOpenSchema.parse(officeOpen)).toEqual(officeOpen)
  expect(workspaceDownloadDescriptorSchema.parse(officeDescriptor)).toEqual(officeDescriptor)
  expect(() => workspaceDownloadOpenSchema.parse({ ...officeOpen, office: 'workspaceFiles' })).toThrow()
  expect(() => workspaceDownloadDescriptorSchema.parse({ ...officeDescriptor, office: { ...officeDescriptor.office, data: 'JVBERg==' } })).toThrow()
})

it('requires the fixed download window on both sides of negotiation when supplied', () => {
  const { windowOpen, windowDescriptor } = fixture
  expect(workspaceDownloadOpenSchema.parse(windowOpen)).toEqual(windowOpen)
  expect(workspaceDownloadDescriptorSchema.parse(windowDescriptor)).toEqual(windowDescriptor)
  expect(workspaceDownloadOpenSchema.safeParse({ ...windowOpen, window: 5 }).success).toBe(false)
  expect(workspaceDownloadDescriptorSchema.safeParse({ ...windowDescriptor, window: 0 }).success).toBe(false)
})

it('accepts only explicit 1, 2 and 4 MiB block sizes', () => {
  for (const name of ['direct', 'large']) {
    const open = fixture[name + 'Open']
    const descriptor = fixture[name + 'Descriptor']
    expect(workspaceDownloadOpenSchema.parse(open)).toEqual(open)
    expect(workspaceDownloadDescriptorSchema.parse(descriptor)).toEqual(descriptor)
    expect(workspaceDownloadOpenSchema.safeParse({ ...open, chunkBytes: open.chunkBytes + 1 }).success).toBe(false)
  }
})
