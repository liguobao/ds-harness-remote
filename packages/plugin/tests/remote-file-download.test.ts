import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { downloadRemoteFile } from '../src/remote-file-download.js'
import type { RemoteTypertGateway } from '../src/remote-typert-gateway.js'
import { sessionToolInputs } from '../src/remote-session-tools.js'

describe('Remote file download integrity', () => {
  it('writes exact scoped bytes and removes partial downloads on invalid or canceled transfers', async () => {
    await runScenarios(['success', 'empty', 'changed', 'offset', 'oversized', 'cancel', 'authority'].map(kind => ({ name: kind, run: async () => {
      const directory = await mkdtemp(join(tmpdir(), 'remote-download-test-'))
      const controller = new AbortController()
      const bytes = kind === 'empty' ? new Uint8Array() : new Uint8Array([0, 255, 7])
      let calls = 0
      let authorized = true
      const stat = { absolutePath: '/workspace/result.bin', version: 'v1', bytes: bytes.length }
      const gateway = { invoke: async (request: { namespace: string; method: string; args: Record<string, unknown> }) => {
        expect(request.namespace).toBe('workspaceFiles')
        expect(request.args.workspaceFileScopeId).toBe('session')
        expect(request.args.path).toBe('result.bin')
        if (request.method === 'stat') return { ...stat, ...(kind === 'changed' && calls ? { version: 'v2' } : {}), ...(kind === 'oversized' ? { bytes: 51 * 1024 * 1024 } : {}) }
        calls++
        if (kind === 'cancel') controller.abort()
        if (kind === 'authority') authorized = false
        return { ...stat, offset: kind === 'offset' ? 1 : 0, data: bytes, eof: true }
      } } as unknown as RemoteTypertGateway
      try {
        const result = downloadRemoteFile(gateway, 'session', 'result.bin', controller.signal,
          () => { if (!authorized) throw new Error('AUTHORITY_CHANGED') }, directory)
        if (kind === 'success' || kind === 'empty') {
          const downloaded = await result
          expect(new Uint8Array(await readFile(downloaded.localPath))).toEqual(bytes)
          expect(downloaded.bytes).toBe(bytes.length)
        } else {
          await expect(result).rejects.toThrow()
          expect(await readdir(directory)).toEqual([])
        }
      } finally { await rm(directory, { recursive: true, force: true }) }
    } })))
  })

  it('uses collision-safe local names for Windows reserved devices and trailing-dot remote labels', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'remote-download-name-'))
    const bytes = new Uint8Array([1, 2, 3])
    const longName = 'x'.repeat(119) + '.tail'
    const cases: Array<[string, string]> = [
      ['/workspace/CON', '_CON'],
      ['C:\\reports\\NUL.txt', '_NUL.txt'],
      ['/workspace/com1.log', '_com1.log'],
      ['/workspace/AUX...', '_AUX'],
      ['C:\\reports\\LPT¹.txt', '_LPT¹.txt'],
      ['C:\\reports\\COM².log', '_COM².log'],
      ['/workspace/report...', 'report'],
      ['/workspace/report..txt', 'report..txt'],
      ['/workspace/...', 'download'],
      ['/workspace/' + longName, 'x'.repeat(119)],
    ]
    try {
      for (const [path, expectedName] of cases) {
        const gateway = { invoke: async (request: { method: string; args: Record<string, unknown> }) => {
          expect(request.args.path).toBe(path)
          const identity = { absolutePath: path, version: 'v1', bytes: bytes.length }
          if (request.method === 'stat') return identity
          expect(request.method).toBe('readBytes')
          return { ...identity, offset: 0, data: bytes, eof: true }
        } } as unknown as RemoteTypertGateway
        const result = await downloadRemoteFile(gateway, 'session', path, new AbortController().signal, () => undefined, directory)
        expect(basename(result.localPath)).toBe(expectedName)
        expect(new Uint8Array(await readFile(result.localPath))).toEqual(bytes)
      }
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it('rejects malformed paths before connecting and delegates absolute path authorization to the Host', () => {
    for (const path of ['/etc/hosts', 'C:\\reports\\file.txt']) {
      expect(sessionToolInputs.remote_download_file.safeParse({ hostId: 'host', backend: 'harness', workspaceId: 'workspace', sessionId: 'session', path }).success).toBe(true)
    }
    for (const path of ['../secret', '//server/share', 'C:secret', 'dir/../secret', 'bad\0name']) {
      expect(sessionToolInputs.remote_download_file.safeParse({ hostId: 'host', backend: 'harness', workspaceId: 'workspace', sessionId: 'session', path }).success).toBe(false)
    }
  })
})
