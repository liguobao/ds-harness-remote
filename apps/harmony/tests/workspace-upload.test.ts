/**
 * Conformance tests for the HarmonyOS workspace-upload path.
 *
 * The phone's "文件" attachment used to only type the file NAME into the prompt,
 * so the Host had no such file and the agent always answered "not found" — the
 * user saw a file that never arrived. These cover the two halves of the fix:
 * the name must satisfy the Host's `validName`, and the upload must walk
 * `open` → `chunk`* → `commit` with correctly sized, correctly offset chunks.
 */
import { build } from 'esbuild'
import { writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const etsRoot = join(here, '..', 'entry', 'src', 'main', 'ets')
const nameEntry = join(here, '.upload-name-entry.ts')
const nameBundle = join(here, '.upload-name-bundle.mjs')
const clientEntry = join(here, '.upload-client-entry.ts')
const clientBundle = join(here, '.upload-client-bundle.mjs')

interface UploadNameModule {
  lastNameOfUri(uri: string): string
  sanitizeUploadName(raw: string): string
  MAX_UPLOAD_NAME_BYTES: number
}

interface UploadClient {
  supportsWorkspaceUpload: boolean
  uploadWorkspaceFile(
    sessionId: string,
    name: string,
    read: (offset: number, length: number) => Uint8Array,
    totalBytes: number,
    onProgress?: (sent: number, total: number) => void,
  ): Promise<string>
}

let names!: UploadNameModule
let HarnessAlphaClient!: new (
  core: { rpc: (method: string, params: unknown) => Promise<unknown> },
  format: number,
  onFrame: () => void,
  capabilities: string[],
) => UploadClient

beforeAll(async () => {
  writeFileSync(nameEntry,
    `export { lastNameOfUri, sanitizeUploadName, MAX_UPLOAD_NAME_BYTES } from ${JSON.stringify(join(etsRoot, 'util', 'UploadName.ets'))}\n`,
    'utf8')
  writeFileSync(clientEntry,
    `export { HarnessAlphaClient } from ${JSON.stringify(join(etsRoot, 'net', 'HarnessClient.ets'))}\n`,
    'utf8')
  const shared = {
    bundle: true,
    write: false,
    format: 'esm',
    loader: { '.ets': 'ts' },
    resolveExtensions: ['.ets', '.ts', '.js'],
    plugins: [{
      name: 'arkts-kits',
      setup(builder: {
        onResolve(opts: { filter: RegExp }, cb: () => { path: string; namespace: string }): void
        onLoad(opts: { filter: RegExp; namespace: string }, cb: () => { contents: string }): void
      }) {
        builder.onResolve({ filter: /^@kit\./ }, () => ({ path: 'kit', namespace: 'shim' }))
        builder.onLoad({ filter: /^kit$/, namespace: 'shim' }, () => ({
          contents: [
            'export const hilog = {};',
            'export const util = { Base64Helper: class { encodeToStringSync(b){ return Buffer.from(b).toString("base64") } }, TextEncoder: class { encodeInto(s){ return new TextEncoder().encode(s) } } };',
            'let seq = 0;',
            'export const cryptoFramework = { createRandom: () => ({ generateRandomSync: (n) => ({ data: Uint8Array.from({ length: n }, () => ++seq) }) }) };',
            'export const common = {};',
          ].join('\n'),
        }))
      },
    }],
  }
  const nameOut = await build({ ...shared, entryPoints: [nameEntry], platform: 'neutral' })
  writeFileSync(nameBundle, nameOut.outputFiles[0]!.text, 'utf8')
  const clientOut = await build({ ...shared, entryPoints: [clientEntry], platform: 'neutral' })
  writeFileSync(clientBundle, clientOut.outputFiles[0]!.text, 'utf8')
  names = (await import(`file://${nameBundle}`)) as UploadNameModule
  const clientModule = (await import(`file://${clientBundle}`)) as {
    HarnessAlphaClient: typeof HarnessAlphaClient
  }
  HarnessAlphaClient = clientModule.HarnessAlphaClient
})

afterAll(() => {
  for (const path of [nameEntry, nameBundle, clientEntry, clientBundle]) rmSync(path, { force: true })
})

const HOST_NAME_RULE = /^[^/\\\x00-\x1f\x7f<>:"|?*]+$/u

describe('sanitizeUploadName', () => {
  it('avoids reserved names and never splits a code point or leaves a trailing space', () => {
    expect(names.sanitizeUploadName('.GiT')).not.toMatch(/^\.git$/i)
    expect(names.sanitizeUploadName('x'.repeat(219) + '😀')).toBe('x'.repeat(219))
    expect(names.sanitizeUploadName('x'.repeat(219) + ' 后')).toBe('x'.repeat(219))
  })

  it('keeps an ordinary Chinese name intact', () => {
    expect(names.sanitizeUploadName('三年级2班_2026-11-02_2026-11-30.xlsx'))
      .toBe('三年级2班_2026-11-02_2026-11-30.xlsx')
  })

  it('strips path separators and reserved characters so the Host accepts it', () => {
    const out = names.sanitizeUploadName('../a/b:c*d?.xlsx')
    expect(out).toMatch(HOST_NAME_RULE)
    expect(out.endsWith('.xlsx')).toBe(true)
  })

  it('never ends in a dot or space, which the Host rejects', () => {
    expect(names.sanitizeUploadName('report.  ')).toBe('report')
  })

  it('does not masquerade as the Host temp prefix', () => {
    expect(names.sanitizeUploadName('.dsh-upload-abc.part').startsWith('.dsh-upload-')).toBe(false)
  })

  it('falls back for names that would be empty', () => {
    expect(names.sanitizeUploadName('   ')).toBe('file')
    expect(names.sanitizeUploadName('..')).toBe('file')
  })

  it('truncates by UTF-8 bytes, keeping the extension', () => {
    const out = names.sanitizeUploadName(`${'学'.repeat(200)}.xlsx`)
    expect(new TextEncoder().encode(out).byteLength).toBeLessThanOrEqual(names.MAX_UPLOAD_NAME_BYTES)
    expect(out.endsWith('.xlsx')).toBe(true)
  })
})

describe('lastNameOfUri', () => {
  it('decodes the percent-encoded name the document picker returns', () => {
    expect(names.lastNameOfUri('file://docs/storage/Users/currentUser/%E4%B8%89%E5%B9%B4%E7%BA%A72%E7%8F%AD.xlsx'))
      .toBe('三年级2班.xlsx')
  })
})

describe('uploadWorkspaceFile', () => {
  it('walks open → chunk → commit with exact offsets and returns the committed path', async () => {
    const payload = new Uint8Array(200_000).map((_, i) => i % 251)
    const chunkCalls: { offset: number; length: number }[] = []
    const rpc = vi.fn(async (method: string, params: unknown) => {
      const record = params as Record<string, unknown>
      if (method === 'workspace.upload.open') {
        expect(record['name']).toBe('a.xlsx')
        expect(record['totalBytes']).toBe(payload.byteLength)
        return { uploadId: record['uploadId'], chunkBytes: 64 * 1024 }
      }
      if (method === 'workspace.upload.chunk') {
        const data = Buffer.from(String(record['data']), 'base64')
        chunkCalls.push({ offset: Number(record['offset']), length: data.byteLength })
        expect(data).toEqual(Buffer.from(payload.subarray(Number(record['offset']), Number(record['offset']) + data.byteLength)))
        return { uploadId: record['uploadId'], receivedBytes: Number(record['offset']) + data.byteLength }
      }
      if (method === 'workspace.upload.commit') return { name: 'a.xlsx', path: './a.xlsx', bytes: payload.byteLength }
      throw new Error(`unexpected ${method}`)
    })
    const client = new HarnessAlphaClient({ rpc }, 3, () => {}, ['workspace.upload.v1'])
    expect(client.supportsWorkspaceUpload).toBe(true)

    const sent: number[] = []
    const path = await client.uploadWorkspaceFile('session-1', 'a.xlsx',
      (offset, length) => payload.subarray(offset, offset + length), payload.byteLength,
      (done) => { sent.push(done) })

    expect(path).toBe('./a.xlsx')
    expect(chunkCalls).toEqual([
      { offset: 0, length: 64 * 1024 },
      { offset: 64 * 1024, length: 64 * 1024 },
      { offset: 128 * 1024, length: 64 * 1024 },
      { offset: 192 * 1024, length: payload.byteLength - 192 * 1024 },
    ])
    expect(sent.at(-1)).toBe(payload.byteLength)
    // Abort is only for failures; a committed upload must not be discarded.
    expect(rpc.mock.calls.some(([method]) => method === 'workspace.upload.abort')).toBe(false)
  })

  it('aborts the Host-side upload when a chunk is short', async () => {
    const rpc = vi.fn(async (method: string) => {
      if (method === 'workspace.upload.open') return { chunkBytes: 64 * 1024 }
      if (method === 'workspace.upload.abort') return { aborted: true }
      return { receivedBytes: 0 }
    })
    const client = new HarnessAlphaClient({ rpc }, 3, () => {}, ['workspace.upload.v1'])
    await expect(client.uploadWorkspaceFile('session-1', 'a.bin',
      () => new Uint8Array(0), 1000)).rejects.toMatchObject({ code: 'UPLOAD_INVALID' })
    expect(rpc.mock.calls.some(([method]) => method === 'workspace.upload.abort')).toBe(true)
  })

  it('refuses locally when the Host does not advertise the capability', async () => {
    const rpc = vi.fn()
    const client = new HarnessAlphaClient({ rpc }, 3, () => {}, ['harness.remote.v3'])
    expect(client.supportsWorkspaceUpload).toBe(false)
    await expect(client.uploadWorkspaceFile('session-1', 'a.bin', () => new Uint8Array(1), 1))
      .rejects.toMatchObject({ code: 'FEATURE_NOT_SUPPORTED' })
    expect(rpc).not.toHaveBeenCalled()
  })
})
