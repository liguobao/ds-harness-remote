import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { WorkspaceUploadHost } from '../src/workspace-upload.js'
import type { ConnectedRemote } from '../src/client-runtime-contract.js'
import { describe, expect, it, vi } from 'vitest'
import type { RemoteTypertGatewayTarget } from '../src/typert-gateway-contract.js'
import { uploadLocalMentions, withLocalMentions } from '../src/local-mention-upload.js'

const path = 'C:\\Users\\liguobao\\Downloads\\dsh-latest-windows-x64.exe'
const prompt = { args: { request: { sessionId: 's1', content: [{ type: 'text', text: `@${path} 这个文件是什么` }] } } }
const signal = new AbortController().signal
function setup(receipt = 'receipt-1', remotePaths: string[] = []) {
  const remote = { dispatch: vi.fn(async (endpoint: string) => endpoint === 'fileReferences/list'
    ? { ok: true as const, value: remotePaths.map(path => ({ path, kind: 'file' })) }
    : { ok: true as const, value: { receiptId: receipt } }) } as unknown as RemoteTypertGatewayTarget
  const fileIO = { lstat: vi.fn(async () => ({ isFile: () => true, isSymbolicLink: () => false, size: 4 })),
    readFile: vi.fn(async () => Buffer.from([0, 1, 2, 3])) } as unknown as NonNullable<Parameters<typeof uploadLocalMentions>[4]>
  return { remote, fileIO }
}

describe('local file mention upload', () => {
  it('stages exact bytes in the selected Session and submits the Host receipt', async () => {
    const { remote, fileIO } = setup()
    const result = await uploadLocalMentions(prompt, remote, signal, 'win32', fileIO)
    expect(remote.dispatch).toHaveBeenCalledWith('fileUploads/upload', { args: {
      agentId: 's1', request: { data: 'AAECAw==', name: 'dsh-latest-windows-x64.exe' },
    } }, signal)
    expect((result as typeof prompt).args.request.content).toEqual([
      { type: 'file', receiptId: 'receipt-1' }, { type: 'text', text: ' 这个文件是什么' },
    ])
  })
  it('uploads quoted macOS and Linux paths through the same Session flow', async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const { remote, fileIO } = setup()
      const local = { args: { request: { sessionId: 's2', content: [{ type: 'text', text: '@"/Users/liguobao/Downloads/report draft.pdf" 请查看' }] } } }
      const result = await uploadLocalMentions(local, remote, signal, platform, fileIO)
      expect(remote.dispatch).toHaveBeenCalledWith('fileUploads/upload', { args: {
        agentId: 's2', request: { data: 'AAECAw==', name: 'report draft.pdf' },
      } }, signal)
      expect((result as typeof local).args.request.content).toEqual([
        { type: 'file', receiptId: 'receipt-1' }, { type: 'text', text: ' 请查看' },
      ])
    }
  })
  it('preserves text on other platforms and fails closed when the local read fails', async () => {
    const { remote, fileIO } = setup()
    expect(await uploadLocalMentions(prompt, remote, signal, 'darwin', fileIO)).toBe(prompt)
    expect(remote.dispatch).not.toHaveBeenCalled()
    vi.mocked(fileIO.lstat).mockRejectedValueOnce(new Error('ENOENT'))
    await expect(uploadLocalMentions(prompt, remote, signal, 'win32', fileIO)).rejects.toThrow('ENOENT')
    expect(remote.dispatch).not.toHaveBeenCalledWith('fileUploads/upload', expect.anything(), signal)
  })
  it('keeps a remote workspace file on the remote Host even when the client has the same path', async () => {
    const { remote, fileIO } = setup('receipt-1', [path])
    expect(await uploadLocalMentions(prompt, remote, signal, 'win32', fileIO)).toBe(prompt)
    expect(fileIO.lstat).not.toHaveBeenCalled()
    expect(remote.dispatch).not.toHaveBeenCalledWith('fileUploads/upload', expect.anything(), signal)
  })
  it('keeps an absent client path for remote Host resolution', async () => {
    const { remote, fileIO } = setup()
    vi.mocked(fileIO.lstat).mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))
    expect(await uploadLocalMentions(prompt, remote, signal, 'win32', fileIO)).toBe(prompt)
  })
  it('rejects missing Host receipts and non-regular files before sending the prompt', async () => {
    const { remote, fileIO } = setup('')
    await expect(uploadLocalMentions(prompt, remote, signal, 'win32', fileIO)).rejects.toThrow('receipt')
    vi.mocked(fileIO.lstat).mockResolvedValueOnce({ isFile: () => false, isSymbolicLink: () => false, size: 4 } as never)
    await expect(uploadLocalMentions(prompt, remote, signal, 'win32', fileIO)).rejects.toThrow('unavailable')
  })
})

it('keeps mixed remote and local Harness references in order without duplicating text', async () => {
  const { remote, fileIO } = setup('r', ['/repo/a'])
  const request = { sessionId: 's', content: [{ type: 'text', text: 'see @/repo/a and @/local/b then @/repo/a' }] }
  await expect(uploadLocalMentions({ args: { request } }, remote, signal, 'darwin', fileIO)).resolves.toEqual({
    args: { request: { sessionId: 's', content: [
      { type: 'text', text: 'see @/repo/a and ' }, { type: 'file', receiptId: 'r' }, { type: 'text', text: ' then @/repo/a' },
    ] } },
  })
})

it('stages native Desktop references before forwarding virtual prompts and fails closed on uncertain writes', async () => {
  await runScenarios(['invoke', 'dispatch', 'wrong session', 'old Host', 'changed', 'lost commit', 'bad receipt', 'symlink', 'remote'].map(name => ({
    name, run: async () => {
      const root = await mkdtemp(join(tmpdir(), 'desktop-mention-'))
      const dest = join(root, 'host')
      const file = '验收 报告.pdf'
      const source = join(root, file)
      const sessionId = name === 'invoke' ? 'codex:thread' : 'cursor:session'
      const host = new WorkspaceUploadHost(async id => id === sessionId ? dest : undefined)
      let current = true
      const rpc = vi.fn(async (method: string, params: unknown) => {
        const result = await host.call(method, params)
        if (method === 'workspace.upload.open' && name === 'changed') current = false
        if (method === 'workspace.upload.commit' && name === 'lost commit') throw new Error('lost')
        if (method === 'workspace.upload.commit' && name === 'bad receipt') return { ...result as object, path: '../outside' }
        return result
      })
      const remote = { client: { rpc }, features: { workspaceUpload: name !== 'old Host', binaryUpload: true } } as unknown as ConnectedRemote
      const forward = vi.fn()
      const target = withLocalMentions({
        invoke: async request => forward(request.args),
        dispatch: async (endpoint, payload) => {
          if (endpoint === 'workspaceFiles/stat') return { ok: true, value: { absolutePath: source } }
          forward((payload as { args: unknown }).args)
          return { ok: true }
        },
        open: vi.fn(),
      }, {
        remote, resolveRoot: async id => {
          if (id !== sessionId || name === 'wrong session') throw new Error('wrong session')
          return name === 'remote' ? root : dest
        },
        assertCurrent: () => { if (!current) throw new Error('changed') },
      })
      try {
        await mkdir(dest)
        const bytes = Buffer.alloc(270000, 47)
        await writeFile(join(dest, file), 'existing')
        if (name === 'symlink') await symlink(join(dest, file), source)
        else await writeFile(source, bytes)
        const text = `read @"${source}" and @"${source}"`
        const args = { request: { sessionId, content: [{ type: 'text', text }] } }
        const sent = name === 'invoke' ? target.invoke({ namespace: 'session', method: 'prompt', args, signal })
          : target.dispatch('session/prompt', { args }, signal)
        if (name === 'invoke' || name === 'dispatch') {
          await sent
          expect(forward).toHaveBeenCalledTimes(1)
          expect(forward).toHaveBeenCalledWith({ request: { sessionId, content: [{
            type: 'text', text: 'read @"./验收 报告 (1).pdf" and @"./验收 报告 (1).pdf"',
          }] } })
          expect(await readFile(join(dest, '验收 报告 (1).pdf'))).toEqual(bytes)
          expect(await readFile(join(dest, file), 'utf8')).toBe('existing')
        } else if (name === 'remote') {
          await sent
          expect(forward).toHaveBeenCalledWith(args)
          expect(rpc).not.toHaveBeenCalled()
        } else {
          await expect(sent).rejects.toThrow()
          expect(forward).not.toHaveBeenCalled()
        }
        expect(rpc.mock.calls.filter(([method]) => method === 'workspace.upload.commit')).toHaveLength(
          ['invoke', 'dispatch', 'lost commit', 'bad receipt'].includes(name) ? 1 : 0)
      } finally {
        await host.closeAll()
        await rm(root, { recursive: true, force: true })
      }
    },
  })))
})
