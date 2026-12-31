import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { CodexWorkspaceBridge } from '../src/codex-workspace-bridge.js'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'
import { createWorkspaceFixture } from './workspace-fixture.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

function gateway(dispatch: LocalTypertGateway['dispatch']): LocalTypertGateway {
  return {
    invoke: async () => undefined,
    dispatch,
    open: async () => (async function* () { return })(),
    failure: () => ({ code: 'internal', message: 'Request failed.', details: {} }),
    supportsCarrier: true,
  }
}

async function fixture(prefix = '.dsh-workspace-reason-') {
  const base = await createWorkspaceFixture(prefix)
  directories.push(base)
  const root = join(base, 'root')
  const outside = join(base, 'outside')
  await mkdir(root)
  await mkdir(outside)
  await mkdir(join(root, 'sub'))
  await writeFile(join(root, 'inside.txt'), 'inside')
  await writeFile(join(root, 'sub', 'nested.txt'), 'nested')
  await writeFile(join(outside, 'secret.txt'), 'secret')
  await symlink(join(outside, 'secret.txt'), join(root, 'link.txt'))
  await symlink(outside, join(root, 'dirlink'), process.platform === 'win32' ? 'junction' : 'dir')
  const big = await open(join(root, 'big.bin'), 'w')
  await big.truncate(5 * 1024 * 1024)
  await big.close()
  const alias = join(base, 'alias')
  await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  return { root, alias, outside }
}

function bridgeFor(root: string, dispatch: LocalTypertGateway['dispatch']) {
  return new HarnessRemoteBridge(
    gateway(dispatch),
    vi.fn(async () => undefined),
    undefined,
    undefined,
    undefined,
    undefined,
    async sessionId => sessionId === 's1' ? root : undefined,
  )
}

describe('workspace file denial reasons', () => {
  it.skipIf(process.platform === 'win32')('resolves sandbox downloads only for authorized file reads', async () => {
    const { root } = await fixture()
    const bridge = bridgeFor(root, vi.fn())
    const codex = new CodexWorkspaceBridge(async () => root, () => false, undefined, undefined, id => id === 'one')
    const signal = AbortSignal.timeout(5_000)
    const file = randomUUID() + '.png'
    const path = '/mnt/data/' + file
    const read = 'workspaceFiles/readBytes'
    const call = (endpoint: string, path: string, scope = 's1') =>
      bridge.call({ endpoint, payload: { args: { workspaceFileScopeId: scope, path } } })
    const missing = { details: { reason: 'not-found' } }
    const denied = { details: { reason: 'outside-root' } }

    // A nonexistent file reaches the filesystem only after the read scope check.
    await expect(call(read, path)).rejects.toMatchObject(missing)
    await expect(codex.call(read, { args: { workspaceFileScopeId: 'codex:one', path } }, signal)).rejects.toMatchObject(missing)
    await expect(codex.call(read, { args: { workspaceFileScopeId: 'codex:other', path } }, signal)).rejects.toMatchObject(denied)
    await expect(call(read, path, 'other')).rejects.toMatchObject({ code: 'WORKSPACE_UNAVAILABLE' })
    await expect(call('workspaceFiles/list', '/mnt/data')).rejects.toMatchObject(denied)
    for (const invalid of ['/mnt/data-other/', '/mnt/data/../', '/mnt/data/.private/']) {
      await expect(call(read, invalid + file)).rejects.toMatchObject(denied)
    }
  })

  if (process.platform !== 'win32') it('downloads a regular /tmp file only through an authorized session', async () => {
    const { root, outside } = await fixture()
    const temporary = await mkdtemp('/tmp/dsh-remote-download-')
    directories.push(temporary)
    const path = join(temporary, 'report.txt')
    await writeFile(path, 'report')
    await symlink(outside, join(temporary, 'link'))
    const dispatch = vi.fn<LocalTypertGateway['dispatch']>(async (endpoint, payload) => {
      const args = (payload as { args: { path: string } }).args
      const data = await readFile(args.path)
      const file = { absolutePath: args.path, version: '1', bytes: data.length }
      return { ok: true, value: endpoint === 'workspaceFiles/stat' ? file : { ...file, offset: 0, eof: true, data } }
    })
    const codex = new CodexWorkspaceBridge(async () => root, () => false)
    const signal = AbortSignal.timeout(5_000)
    for (const name of new Set([path, await realpath(path)])) {
      await expect(codex.call('workspaceFiles/read', { args: { workspaceFileScopeId: 'codex:one', path: name } }, signal))
        .resolves.toMatchObject({ value: { text: 'report' } })
    }
    const bridge = bridgeFor(root, dispatch)
    const downloads = bridge.workspaceDownloads
    await expect(downloads.open({ sessionId: 'missing', path })).rejects.toMatchObject({ code: 'WORKSPACE_UNAVAILABLE' })
    await expect(downloads.open({ sessionId: 's1', path: join(temporary, 'link', 'secret.txt') }))
      .rejects.toMatchObject({ details: { reason: 'symlink' } })
    expect(dispatch).not.toHaveBeenCalled()
    const { transferId } = await downloads.open({ sessionId: 's1', path })
    await expect(downloads.chunk({ transferId, index: 0 })).resolves.toMatchObject({ data: Buffer.from('report') })
  })

  it('keeps private storage out of Harness previews, related files and downloads', async () => {
    const { root, outside } = await fixture('dsh-storage-')
    const temporary = process.platform === 'win32' ? undefined : await mkdtemp('/tmp/dsh-private-')
    if (temporary) directories.push(temporary)
    const dispatch = vi.fn<LocalTypertGateway['dispatch']>(async () => {
      throw new Error('Private file request reached the gateway')
    })
    const bridge = bridgeFor(root, dispatch)
    const denied = { code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } }
    const locations = [outside, root, ...(temporary ? [temporary] : [])]
    try {
      await runScenarios(locations.flatMap((parent, index) => ['DSH_HOME', 'DSH_REMOTE_STORAGE_HOME'].map(key => ({
        name: key + ' location ' + index,
        run: async () => {
          const storage = join(parent, key)
          await mkdir(storage)
          const path = join(storage, 'fixture.txt')
          const baseFile = join(parent, 'report.md')
          await writeFile(path, 'private fixture')
          await writeFile(baseFile, 'report')
          vi.stubEnv(key, storage)
          const call = (endpoint: string, args: Record<string, unknown>) =>
            bridge.call({ endpoint, payload: { args: { workspaceFileScopeId: 's1', ...args } } })
          await expect(call('workspaceFiles/read', { path })).rejects.toMatchObject(denied)
          await expect(call('workspaceFiles/readBytes', { path: key + '/fixture.txt', options: { baseFile } }))
            .rejects.toMatchObject(denied)
          await expect(bridge.workspaceDownloads.open({ sessionId: 's1', path })).rejects.toMatchObject(denied)
        },
      }))))
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('checks native session authority on each external preview and download chunk without querying execution permissions', async () => {
    const { root, outside } = await fixture('dsh-preview-')
    const path = join(outside, 'secret.txt')
    const sessions = new Set(['s1', 's2'])
    const dispatch = vi.fn<LocalTypertGateway['dispatch']>(async (endpoint, payload) => {
      const { args } = payload as { args: { path: string } }
      expect(args.path).toBe(path)
      const data = await readFile(args.path)
      const file = { absolutePath: path, version: '1', bytes: data.length }
      return { ok: true, value: endpoint === 'workspaceFiles/read' ? { ...file, text: data.toString() } :
        endpoint === 'workspaceFiles/readBytes' ? { ...file, data, offset: 0, eof: true } : file }
    })
    const bridge = new HarnessRemoteBridge(gateway(dispatch), vi.fn(), undefined, '0.2.3', undefined, undefined,
      async id => sessions.has(id) ? root : undefined)
    const preview = (sessionId: string) => bridge.call({ endpoint: 'workspaceFiles/read',
      payload: { args: { workspaceFileScopeId: sessionId, path } } })
    await expect(preview('s1')).resolves.toMatchObject({ value: { text: 'secret' } })
    await expect(preview('s2')).resolves.toMatchObject({ value: { text: 'secret' } })
    await expect(bridge.call({ endpoint: 'officeKit/render', payload: { args: { workspaceFileScopeId: 's1', path } } }))
      .resolves.toMatchObject({ value: { absolutePath: path } })
    const download = () => bridge.workspaceDownloads.open({ sessionId: 's1', path })
    const completed = await download()
    await expect(bridge.workspaceDownloads.chunk({ transferId: completed.transferId, index: 0 }))
      .resolves.toMatchObject({ data: Buffer.from('secret') })
    const started = await download()
    sessions.delete('s1')
    await expect(bridge.workspaceDownloads.chunk({ transferId: started.transferId, index: 0 }))
      .rejects.toMatchObject({ code: 'WORKSPACE_UNAVAILABLE' })
    await expect(preview('s1')).rejects.toMatchObject({ code: 'WORKSPACE_UNAVAILABLE' })
    expect(dispatch.mock.calls.map(([endpoint]) => endpoint)).not.toContain('session/projections')
  })

  it('limits native external reads to ordinary files and safe relative references', async () => {
    const { root, outside } = await fixture('dsh-preview-')
    const dispatch = vi.fn<LocalTypertGateway['dispatch']>(async () => ({ ok: true, value: {} }))
    const bridge = bridgeFor(root, dispatch)
    const call = (endpoint: string, args: Record<string, unknown>) =>
      bridge.call({ endpoint, payload: { args: { workspaceFileScopeId: 's1', ...args } } })
    const baseFile = join(outside, 'report.md')
    await writeFile(baseFile, 'report')
    const denied = { code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } }
    await expect(call('workspaceFiles/stat', { path: outside })).rejects.toMatchObject({
      code: 'WORKSPACE_PATH_DENIED', details: { reason: 'not-regular-file' },
    })
    await expect(call('workspaceFiles/readBytes', { path: '../outside/secret.txt', options: { baseFile } }))
      .rejects.toMatchObject(denied)
    await runScenarios(['.hidden', 'backup.pem', 'credentials.json'].map(name => ({
      name,
      run: async () => {
        const path = join(outside, name)
        await writeFile(path, 'private')
        await expect(call('workspaceFiles/read', { path })).rejects.toMatchObject(denied)
        await expect(bridge.workspaceDownloads.open({ sessionId: 's1', path })).rejects.toMatchObject(denied)
      },
    })))
    expect(dispatch).not.toHaveBeenCalled()
    await expect(call('workspaceFiles/readBytes', { path: 'secret.txt', options: { baseFile } }))
      .resolves.toMatchObject({ ok: true })
  })

  it('classifies each containment rule without exposing paths or file contents', async () => {
    const { root, outside } = await fixture()
    const dispatch = vi.fn(async () => ({ ok: true as const, value: { text: 'inside' } }))
    const bridge = bridgeFor(root, dispatch)
    const call = (endpoint: string, args: Record<string, unknown>) => bridge.call({ endpoint, payload: { args } })

    await expect(call('workspaceFiles/read', { workspaceFileScopeId: 's1', path: 'inside.txt' }))
      .resolves.toMatchObject({ ok: true })
    for (const renderEndpoint of ['officeKit/render', 'officeToPdf/render']) {
      await expect(call(renderEndpoint, { workspaceFileScopeId: 's1', path: 'sub/nested.txt', priority: 'foreground' }))
        .resolves.toMatchObject({ ok: true })
      expect(dispatch).toHaveBeenLastCalledWith(
        renderEndpoint,
        { args: { workspaceFileScopeId: 's1', path: 'sub/nested.txt', priority: 'foreground' } },
        expect.any(AbortSignal),
      )
    }

    const scenarios = [
      { name: 'missing scope', endpoint: 'workspaceFiles/read', args: { path: 'inside.txt' }, code: 'WORKSPACE_UNAVAILABLE', reason: 'scope-missing' },
      { name: 'unknown session', endpoint: 'workspaceFiles/read', args: { workspaceFileScopeId: 'missing', path: 'inside.txt' }, code: 'WORKSPACE_UNAVAILABLE', reason: 'authority-unavailable' },
      { name: 'parent traversal', endpoint: 'workspaceFiles/read', args: { workspaceFileScopeId: 's1', path: '../outside/secret.txt' }, code: 'WORKSPACE_PATH_DENIED', reason: 'outside-root' },
      { name: 'absolute outside', endpoint: 'workspaceFiles/stat', args: { workspaceFileScopeId: 's1', path: join(outside, 'secret.txt') }, code: 'WORKSPACE_PATH_DENIED', reason: 'outside-root' },
      { name: 'symlink target', endpoint: 'workspaceFiles/read', args: { workspaceFileScopeId: 's1', path: 'link.txt' }, code: 'WORKSPACE_PATH_DENIED', reason: 'symlink' },
      { name: 'symlink ancestor', endpoint: 'workspaceFiles/read', args: { workspaceFileScopeId: 's1', path: 'dirlink/secret.txt' }, code: 'WORKSPACE_PATH_DENIED', reason: 'symlink' },
      { name: 'directory as file', endpoint: 'workspaceFiles/read', args: { workspaceFileScopeId: 's1', path: 'sub' }, code: 'WORKSPACE_PATH_DENIED', reason: 'not-regular-file' },
      { name: 'missing file', endpoint: 'workspaceFiles/read', args: { workspaceFileScopeId: 's1', path: 'sub/missing.txt' }, code: 'WORKSPACE_PATH_DENIED', reason: 'not-found' },
      { name: 'oversized readAll', endpoint: 'workspaceFiles/readAll', args: { workspaceFileScopeId: 's1', path: 'big.bin' }, code: 'WORKSPACE_TOO_LARGE', reason: 'too-large' },
      ...['officeKit/render', 'officeToPdf/render'].flatMap(endpoint => [
        { name: `${endpoint} missing scope`, endpoint, args: { path: 'inside.txt' }, code: 'WORKSPACE_UNAVAILABLE', reason: 'scope-missing' },
        { name: `${endpoint} unknown session`, endpoint, args: { workspaceFileScopeId: 'missing', path: 'inside.txt' }, code: 'WORKSPACE_UNAVAILABLE', reason: 'authority-unavailable' },
        { name: `${endpoint} parent traversal`, endpoint, args: { workspaceFileScopeId: 's1', path: '../outside/secret.txt' }, code: 'WORKSPACE_PATH_DENIED', reason: 'outside-root' },
        { name: `${endpoint} absolute outside`, endpoint, args: { workspaceFileScopeId: 's1', path: join(outside, 'secret.txt') }, code: 'WORKSPACE_PATH_DENIED', reason: 'outside-root' },
        { name: `${endpoint} symlink target`, endpoint, args: { workspaceFileScopeId: 's1', path: 'link.txt' }, code: 'WORKSPACE_PATH_DENIED', reason: 'symlink' },
        { name: `${endpoint} symlink ancestor`, endpoint, args: { workspaceFileScopeId: 's1', path: 'dirlink/secret.txt' }, code: 'WORKSPACE_PATH_DENIED', reason: 'symlink' },
        { name: `${endpoint} directory as file`, endpoint, args: { workspaceFileScopeId: 's1', path: 'sub' }, code: 'WORKSPACE_PATH_DENIED', reason: 'not-regular-file' },
        { name: `${endpoint} missing file`, endpoint, args: { workspaceFileScopeId: 's1', path: 'sub/missing.txt' }, code: 'WORKSPACE_PATH_DENIED', reason: 'not-found' },
      ]),
    ]

    for (const scenario of scenarios) {
      const before = dispatch.mock.calls.length
      await expect(call(scenario.endpoint, scenario.args)).rejects.toMatchObject({
        code: scenario.code,
        details: { reason: scenario.reason },
      })
      expect(dispatch.mock.calls.length, scenario.name).toBe(before)
    }
  })

  it('uses the canonical root when the session path is reached through a symlink', async () => {
    const { alias, outside } = await fixture()
    const dispatch = vi.fn(async () => ({ ok: true as const, value: { text: 'inside' } }))
    const bridge = bridgeFor(alias, dispatch)
    await expect(bridge.call({ endpoint: 'workspaceFiles/read', payload: { args: { workspaceFileScopeId: 's1', path: 'sub/nested.txt' } } }))
      .resolves.toMatchObject({ ok: true })
    await expect(bridge.call({ endpoint: 'workspaceFiles/read', payload: { args: { workspaceFileScopeId: 's1', path: join(outside, 'secret.txt') } } }))
      .rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
  })

  it('keeps baseFile traversal inside the same containment rules', async () => {
    const { root } = await fixture()
    const dispatch = vi.fn(async () => ({ ok: true as const, value: { text: 'inside' } }))
    const bridge = bridgeFor(root, dispatch)
    await expect(bridge.call({
      endpoint: 'workspaceFiles/readBytes',
      payload: { args: { workspaceFileScopeId: 's1', path: '../outside/secret.txt', options: { baseFile: 'inside.txt' } } },
    })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('enforces containment and rejects nested request scope shadowing on workspaceFiles/readRelated', async () => {
    const { root, outside } = await fixture()
    const dispatch = vi.fn(async () => ({ ok: true as const, value: { related: [] } }))
    const bridge = bridgeFor(root, dispatch)
    const call = (args: Record<string, unknown>) => bridge.call({ endpoint: 'workspaceFiles/readRelated', payload: { args } })

    await expect(call({ workspaceFileScopeId: 's1', path: 'inside.txt' })).resolves.toMatchObject({ ok: true })
    expect(dispatch).toHaveBeenLastCalledWith(
      'workspaceFiles/readRelated',
      { args: { workspaceFileScopeId: 's1', path: 'inside.txt' } },
      expect.any(AbortSignal),
    )

    const scenarios = [
      { name: 'missing scope', args: { path: 'inside.txt' }, code: 'WORKSPACE_UNAVAILABLE', reason: 'scope-missing' },
      { name: 'unknown session', args: { workspaceFileScopeId: 'missing', path: 'inside.txt' }, code: 'WORKSPACE_UNAVAILABLE', reason: 'authority-unavailable' },
      { name: 'parent traversal', args: { workspaceFileScopeId: 's1', path: '../outside/secret.txt' }, code: 'WORKSPACE_PATH_DENIED', reason: 'outside-root' },
      { name: 'absolute outside', args: { workspaceFileScopeId: 's1', path: join(outside, 'secret.txt') }, code: 'WORKSPACE_PATH_DENIED', reason: 'outside-root' },
      { name: 'symlink target', args: { workspaceFileScopeId: 's1', path: 'link.txt' }, code: 'WORKSPACE_PATH_DENIED', reason: 'symlink' },
      { name: 'symlink ancestor', args: { workspaceFileScopeId: 's1', path: 'dirlink/secret.txt' }, code: 'WORKSPACE_PATH_DENIED', reason: 'symlink' },
      { name: 'directory target', args: { workspaceFileScopeId: 's1', path: 'sub' }, code: 'WORKSPACE_PATH_DENIED', reason: 'not-regular-file' },
      { name: 'missing file', args: { workspaceFileScopeId: 's1', path: 'sub/missing.txt' }, code: 'WORKSPACE_PATH_DENIED', reason: 'not-found' },
      {
        name: 'nested request scope shadowing (missing top-level scope)',
        args: { path: 'inside.txt', request: { workspaceFileScopeId: 's1', path: 'inside.txt' } },
        code: 'WORKSPACE_UNAVAILABLE',
        reason: 'scope-missing',
      },
      {
        name: 'nested request scope shadowing (unauthorized top-level scope)',
        args: { workspaceFileScopeId: 'missing', path: 'inside.txt', request: { workspaceFileScopeId: 's1', path: 'inside.txt' } },
        code: 'WORKSPACE_UNAVAILABLE',
        reason: 'authority-unavailable',
      },
      {
        name: 'nested request path shadowing',
        args: { workspaceFileScopeId: 's1', path: '../outside/secret.txt', request: { workspaceFileScopeId: 's1', path: 'inside.txt' } },
        code: 'WORKSPACE_PATH_DENIED',
        reason: 'outside-root',
      },
    ]

    for (const scenario of scenarios) {
      const before = dispatch.mock.calls.length
      await expect(call(scenario.args)).rejects.toMatchObject({
        code: scenario.code,
        details: { reason: scenario.reason },
      })
      expect(dispatch.mock.calls.length, scenario.name).toBe(before)
    }
  })

  it('enforces physical workspace containment on workspaceFiles/list and workspaceFiles/changes across all Harness versions', async () => {
    const { root, outside } = await fixture()
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    await mkdir(join(root, 'inside'), { recursive: true })
    await symlink(join(root, 'inside'), join(root, 'internal-link'), linkType)

    let tmpFile: string | undefined
    if (process.platform !== 'win32') {
      const temporary = await mkdtemp('/tmp/dsh-remote-tree-iso-')
      directories.push(temporary)
      tmpFile = join(temporary, 'note.txt')
      await writeFile(tmpFile, 'note')
    }

    const versions: ReadonlyArray<string | undefined> = [undefined, '0.1.7-rc.1', '0.2.2', '0.2.3-alpha.3', '0.3.0', '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-rc.1', '0.4.1-alpha.1', '1.0.0']
    for (const version of versions) {
      const dispatch = vi.fn<LocalTypertGateway['dispatch']>(async () => ({ ok: true, value: { entries: [] } }))
      const open = vi.fn<LocalTypertGateway['open']>(async () => (async function* () { yield { kind: 'ready' } })())
      const host = gateway(dispatch)
      host.open = open
      const bridge = new HarnessRemoteBridge(
        host,
        vi.fn(async () => undefined),
        undefined,
        version,
        undefined,
        undefined,
        async sessionId => sessionId === 's1' ? root : undefined,
      )
      try {
        let streamSeq = 0
        const invoke = (endpoint: 'workspaceFiles/list' | 'workspaceFiles/changes', args: Record<string, unknown>) =>
          endpoint === 'workspaceFiles/list'
            ? bridge.call({ endpoint, payload: { args } })
            : bridge.openStream({ endpoint, payload: { args }, streamId: `s-${version ?? 'none'}-${++streamSeq}` })

        for (const endpoint of ['workspaceFiles/list', 'workspaceFiles/changes'] as const) {
          const native = endpoint === 'workspaceFiles/list' ? dispatch : open

          const deniedScenarios: ReadonlyArray<{ name: string; args: Record<string, unknown>; code: string; reason: string }> = [
            { name: 'missing scope', args: { path: '.' }, code: 'WORKSPACE_UNAVAILABLE', reason: 'scope-missing' },
            { name: 'unknown session', args: { workspaceFileScopeId: 'missing', path: '.' }, code: 'WORKSPACE_UNAVAILABLE', reason: 'authority-unavailable' },
            { name: 'parent traversal', args: { workspaceFileScopeId: 's1', path: '../outside' }, code: 'WORKSPACE_PATH_DENIED', reason: 'outside-root' },
            { name: 'absolute outside dir', args: { workspaceFileScopeId: 's1', path: outside }, code: 'WORKSPACE_PATH_DENIED', reason: 'outside-root' },
            { name: 'absolute outside file on a directory-only endpoint', args: { workspaceFileScopeId: 's1', path: join(outside, 'secret.txt') }, code: 'WORKSPACE_PATH_DENIED', reason: 'outside-root' },
            { name: 'external file symlink', args: { workspaceFileScopeId: 's1', path: 'link.txt' }, code: 'WORKSPACE_PATH_DENIED', reason: 'outside-root' },
            { name: 'external dir symlink', args: { workspaceFileScopeId: 's1', path: 'dirlink' }, code: 'WORKSPACE_PATH_DENIED', reason: 'outside-root' },
            { name: 'symlink ancestor escaping root', args: { workspaceFileScopeId: 's1', path: 'dirlink/secret.txt' }, code: 'WORKSPACE_PATH_DENIED', reason: 'outside-root' },
            ...(tmpFile !== undefined ? [
              { name: '/tmp file denied on list/changes', args: { workspaceFileScopeId: 's1', path: tmpFile }, code: 'WORKSPACE_PATH_DENIED', reason: 'outside-root' },
            ] : []),
          ]

          for (const scenario of deniedScenarios) {
            const before = native.mock.calls.length
            await expect(invoke(endpoint, scenario.args), `${version ?? 'undefined'} ${endpoint} ${scenario.name}`)
              .rejects.toMatchObject({ code: scenario.code, details: { reason: scenario.reason } })
            expect(native.mock.calls.length, `${version ?? 'undefined'} ${endpoint} ${scenario.name}`).toBe(before)
          }

          const expected = (path: string) => ({ args: {
            workspaceFileScopeId: 's1',
            ...(version === '0.4.0-alpha.2' || version === '0.4.0-rc.1' || version === '0.4.1-alpha.1' || version === '1.0.0' ? { location: { path: join(root, path) } } : { path }),
          } })
          await invoke(endpoint, { workspaceFileScopeId: 's1', path: '.' })
          expect(native).toHaveBeenLastCalledWith(endpoint, expected('.'), expect.any(AbortSignal))

          await invoke(endpoint, { workspaceFileScopeId: 's1', path: 'sub' })
          expect(native).toHaveBeenLastCalledWith(endpoint, expected('sub'), expect.any(AbortSignal))

          await invoke(endpoint, { workspaceFileScopeId: 's1', path: 'internal-link' })
          expect(native).toHaveBeenLastCalledWith(endpoint, expected('inside'), expect.any(AbortSignal))

          if (endpoint === 'workspaceFiles/changes') {
            await invoke(endpoint, { workspaceFileScopeId: 's1', path: 'sub/nested.txt' })
            expect(open).toHaveBeenLastCalledWith(endpoint, expected('sub/nested.txt'), expect.any(AbortSignal))

            if (version !== undefined) {
              await invoke(endpoint, { workspaceFileScopeId: 's1' })
              expect(open).toHaveBeenLastCalledWith(endpoint, expected('.'), expect.any(AbortSignal))
            }
          }
        }
      } finally {
        await bridge.closeAll()
      }
    }
  })

  it('preserves legacy < 0.1.7 path-less workspaceFiles/changes while validating session and explicit paths', async () => {
    const { root, outside } = await fixture()
    const open = vi.fn<LocalTypertGateway['open']>(async () => (async function* () { yield { kind: 'ready' } })())
    const host = gateway(vi.fn(async () => ({ ok: true as const, value: {} })))
    host.open = open
    const bridge = new HarnessRemoteBridge(
      host,
      vi.fn(async () => undefined),
      undefined,
      '0.1.6-alpha.2',
      undefined,
      undefined,
      async sessionId => sessionId === 's1' ? root : undefined,
    )
    try {
      await expect(bridge.openStream({
        streamId: 'legacy-unknown',
        endpoint: 'workspaceFiles/changes',
        payload: { args: { workspaceFileScopeId: 'missing' } },
      })).rejects.toMatchObject({ code: 'WORKSPACE_UNAVAILABLE', details: { reason: 'authority-unavailable' } })
      expect(open).not.toHaveBeenCalled()

      await expect(bridge.openStream({
        streamId: 'legacy-outside',
        endpoint: 'workspaceFiles/changes',
        payload: { args: { workspaceFileScopeId: 's1', path: join(outside, 'secret.txt') } },
      })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
      expect(open).not.toHaveBeenCalled()

      await expect(bridge.openStream({
        streamId: 'legacy-valid',
        endpoint: 'workspaceFiles/changes',
        payload: { args: { workspaceFileScopeId: 's1' } },
      })).resolves.toEqual({ opened: true, streamId: 'legacy-valid' })
      expect(open).toHaveBeenCalledWith(
        'workspaceFiles/changes',
        { args: { workspaceFileScopeId: 's1' } },
        expect.any(AbortSignal),
      )
    } finally {
      await bridge.closeAll()
    }
  })

  it('aborts openStream before gateway.open when closeStream or closeAll races workspace root resolution', async () => {
    const { root } = await fixture()
    for (const mode of ['closeStream', 'closeAll'] as const) {
      let releaseRoot!: (value: string | undefined) => void
      const rootPending = new Promise<string | undefined>(resolve => { releaseRoot = resolve })
      const open = vi.fn<LocalTypertGateway['open']>(async () => (async function* () { yield { kind: 'ready' } })())
      const host = gateway(vi.fn(async () => ({ ok: true as const, value: {} })))
      host.open = open
      const bridge = new HarnessRemoteBridge(
        host,
        vi.fn(async () => undefined),
        undefined,
        '0.2.2',
        undefined,
        undefined,
        () => rootPending,
      )
      const pending = bridge.openStream({
        streamId: 'race-stream',
        endpoint: 'workspaceFiles/changes',
        payload: { args: { workspaceFileScopeId: 's1', path: '.' } },
      })
      if (mode === 'closeStream') {
        expect(bridge.closeStream({ streamId: 'race-stream' })).toEqual({ closed: true, streamId: 'race-stream' })
      } else {
        await bridge.closeAll()
      }
      releaseRoot(root)
      await expect(pending).rejects.toThrow()
      expect(open).not.toHaveBeenCalled()
      if (mode === 'closeAll') {
        await expect(bridge.openStream({
          streamId: 'after-close',
          endpoint: 'workspaceFiles/changes',
          payload: { args: { workspaceFileScopeId: 's1', path: '.' } },
        })).rejects.toThrow()
        expect(open).not.toHaveBeenCalled()
      } else {
        await bridge.closeAll()
      }
    }
  })
})

describe('native message attachment preview authorization', () => {
  it('binds preview to structured attachments in the same session journal', async () => {
    const { root, outside } = await fixture()
    const attachment = { attachmentId: `sha256:${'a'.repeat(64)}`, name: 'report.txt', bytes: 6 }
    const stored = join(outside, attachment.name)
    await writeFile(stored, 'report')
    const path = `.dsh-remote-message-file/${attachment.attachmentId}/${attachment.name}`
    const record = { type: 'event', event: { type: 'user/message', data: { role: 'user', content: [{ type: 'file', attachment }] } } }
    const dispatch = vi.fn<LocalTypertGateway['dispatch']>(async (endpoint, payload) => {
      if (endpoint === 'session/page') return { ok: true, value: { records: [record] } }
      if (endpoint === 'workspaceFiles/readBytes') {
        const { args } = payload as { args: { path: string; options: { range: { offset: number; length: number } } } }
        const { offset, length } = args.options.range
        const data = (await readFile(args.path)).subarray(offset, offset + length)
        return { ok: true, value: { data, offset, eof: false } }
      }
      return { ok: true, value: {} }
    })
    const liveAttachment = { ...attachment, attachmentId: `sha256:${'b'.repeat(64)}` }
    const host = gateway(dispatch)
    host.open = async endpoint => (async function* () {
      if (endpoint === 'session/follow') {
        yield { ...record, event: { ...record.event, data: { role: 'user', content: [{ type: 'file', attachment: liveAttachment }] } } }
      }
    })()
    const publish = vi.fn(async () => undefined)
    const bridge = new HarnessRemoteBridge(host, publish, undefined, undefined,
      undefined, undefined, async () => root, undefined, undefined, ref => ref.name === attachment.name ? stored : undefined)
    const call = (endpoint: string, args: Record<string, unknown>) => bridge.call({ endpoint, payload: { args } })
    const args = { workspaceFileScopeId: 's1', path }

    await expect(call('workspaceFiles/stat', args)).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
    await expect(call('officeKit/render', { ...args, priority: 'foreground' })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
    expect(dispatch).not.toHaveBeenCalled()
    await call('session/page', { request: { address: { kind: 'session', sessionId: 's1' }, throughSeq: 12 } })
    await expect(call('workspaceFiles/stat', args)).resolves.toMatchObject({ ok: true })
    const resolvedStored = await realpath(stored)
    expect(dispatch).toHaveBeenLastCalledWith('workspaceFiles/stat', { args: { ...args, path: resolvedStored } }, expect.any(AbortSignal))
    await expect(call('workspaceFiles/readBytes', { ...args, options: { range: { offset: 1, length: 4 } } }))
      .resolves.toEqual({ ok: true, value: { data: 'ZXBvcg==', offset: 1, eof: false } })

    for (const attempt of [
      { ...args, workspaceFileScopeId: 'another-session' },
      { ...args, path: path.replace('report.txt', 'secret.txt') },
      { ...args, path: join(outside, 'secret.txt') },
      { ...args, options: { baseFile: join(outside, 'secret.txt') } },
    ]) {
      const before = dispatch.mock.calls.length
      await expect(call('workspaceFiles/readBytes', attempt)).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
      expect(dispatch.mock.calls.length).toBe(before)
    }
    await bridge.openStream({
      streamId: 'live-session', endpoint: 'session/follow',
      payload: { args: { request: { address: { kind: 'session', sessionId: 's1' } } } },
    })
    await vi.waitFor(() => expect(publish).toHaveBeenCalled())
    await expect(call('workspaceFiles/stat', { ...args, path: path.replace(attachment.attachmentId, liveAttachment.attachmentId) }))
      .resolves.toMatchObject({ ok: true })
    for (const renderEndpoint of ['officeToPdf/render', 'officeKit/render']) {
      await expect(call(renderEndpoint, { ...args, priority: 'foreground' })).resolves.toMatchObject({ ok: true })
      expect(dispatch).toHaveBeenLastCalledWith(
        renderEndpoint,
        { args: { ...args, priority: 'foreground', path: resolvedStored } },
        expect.any(AbortSignal),
      )
    }
    await expect(bridge.openStream({
      streamId: 'attachment-watch', endpoint: 'workspaceFiles/changes', payload: { args },
    })).resolves.toEqual({ opened: true, streamId: 'attachment-watch' })
    await bridge.closeAll()
    await expect(call('workspaceFiles/stat', args)).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
    await expect(call('officeKit/render', { ...args, priority: 'foreground' })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
  })
})
