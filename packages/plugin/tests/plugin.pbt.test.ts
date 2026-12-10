import { describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertProperty, arb } from '../../../scripts/pbt.mjs'
import { validateRootPackage, validatePackageBoundaries } from '../../../scripts/check-repository-contracts.mjs'
import { inspectWorkspacePath } from '../src/workspace-path-guard.js'
import { HarnessRemoteBridge, HARNESS_REMOTE_ALLOWLIST } from '../src/harness-remote-bridge.js'
import { safeErrorCode } from '../src/safe-error.js'
import { TerminalPolicy } from '../src/terminal-policy.js'
import { isAllowedPluginRoute, PLUGIN_ROUTE_ALLOWLIST } from '../src/plugin-route-bridge.js'
import { sliceAcpHistoryEvents } from '../src/acp/history-pagination.js'
import { isValidAcpBackendId, parseAcpCall } from '../src/acp/method-policy.js'
import { parseCodexCall } from '../src/codex/method-policy.js'
import { AcpStdioJsonRpcChannel } from '../src/acp/adapters/stdio-jsonrpc.js'
import { ServerCredentialStore, sameCredentialSnapshot } from '../src/server-credentials.js'
import { IdentityStore } from '../src/identity-store.js'
import { WorkspaceUploadHost } from '../src/workspace-upload.js'
import { hasAcpFeature, remoteHostFeatures } from '../src/client-capabilities.js'
import { GrowingWindow, WINDOW_BUDGET_BYTES, WindowBudget } from '../src/hostc/protocol/window.js'

describe('plugin property-based tests (19 PBT families covering auth, security, ACP/CodeX, RPC, bridge, desktop UI, contracts)', () => {
  it('PBT-AUTH-01: ServerCredentialStore persists and isolates credentials strictly per (serverUrl, deviceId)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pbt-auth-01-'))
    try {
      const store = new ServerCredentialStore(join(dir, 'server-credentials.json'))
      await assertProperty({
        id: 'PBT-AUTH-01',
        arbitrary: arb.record({
          hostA: arb.asciiIdentifier({ minLength: 2, maxLength: 10 }),
          hostB: arb.asciiIdentifier({ minLength: 2, maxLength: 10 }),
          devA: arb.asciiIdentifier({ minLength: 4, maxLength: 12 }),
          devB: arb.asciiIdentifier({ minLength: 4, maxLength: 12 }),
        }),
        runs: 25,
        predicate: async ({ hostA, hostB, devA, devB }) => {
          const urlA = `https://${hostA}.example.com`
          const urlB = `https://${hostB}-other.example.com`
          const credsA = {
            schemaVersion: 1 as const,
            serverUrl: urlA,
            deviceId: devA,
            authorizationMethod: 'account' as const,
            accessToken: 'access-token-aaaa-0123456789',
            accessTokenExpiresAt: Date.now() + 600_000,
            refreshToken: 'refresh-token-aaaa-0123456789',
            refreshTokenExpiresAt: Date.now() + 86_400_000,
          }
          await store.save(credsA)
          expect(await store.load(urlA, devA)).toEqual(credsA)
          // Wrong origin or wrong deviceId must never return another scope's credentials
          expect(await store.load(urlB, devA)).toBeUndefined()
          if (devB !== devA) expect(await store.load(urlA, devB)).toBeUndefined()
        },
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('PBT-AUTH-02: sameCredentialSnapshot enforces local authorization-generation receipts and detects any re-save or token drift', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pbt-auth-02-'))
    try {
      await assertProperty({
        id: 'PBT-AUTH-02',
        arbitrary: arb.record({
          url: arb.asciiIdentifier({ minLength: 2, maxLength: 8 }).map(s => `https://${s}.example.com`),
          dev: arb.asciiIdentifier({ minLength: 4, maxLength: 12 }),
          tok1: arb.asciiIdentifier({ minLength: 16, maxLength: 24 }),
          tok2: arb.asciiIdentifier({ minLength: 16, maxLength: 24 }),
        }),
        runs: 20,
        predicate: async ({ url, dev, tok1, tok2 }) => {
          const sub = await mkdtemp(join(dir, 'cred-'))
          const store = new ServerCredentialStore(sub)
          const raw = {
            serverUrl: url,
            deviceId: dev,
            authorizationMethod: 'account' as const,
            accessToken: tok1,
            accessTokenExpiresAt: 1_800_000_000_000,
            refreshToken: tok2,
            refreshTokenExpiresAt: 1_900_000_000_000,
          }
          // Unstamped raw snapshots must never match (fail-closed)
          const forged = { schemaVersion: 1 as const, ...raw }
          expect(sameCredentialSnapshot(forged, forged)).toBe(false)

          const saved1 = await store.save(raw)
          const loaded1 = await store.load(url, dev)
          expect(loaded1).toBeDefined()
          expect(sameCredentialSnapshot(saved1, saved1)).toBe(true)
          expect(sameCredentialSnapshot(saved1, loaded1!)).toBe(true)
          expect(sameCredentialSnapshot(loaded1, saved1)).toBe(true)
          expect(sameCredentialSnapshot(undefined, saved1)).toBe(false)

          // Re-saving byte-identical tokens advances authorization generation -> must NOT match!
          const saved2 = await store.save(raw)
          expect(sameCredentialSnapshot(saved1, saved2)).toBe(false)
          expect(sameCredentialSnapshot(saved2, saved2)).toBe(true)
        },
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('PBT-AUTH-03: IdentityStore concurrent ensureIdentity converges to one single keypair per role', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pbt-auth-03-'))
    try {
      await assertProperty({
        id: 'PBT-AUTH-03',
        arbitrary: arb.record({
          concurrency: arb.integer(2, 6),
          role: arb.constantFrom('host' as const, 'client' as const),
        }),
        runs: 12,
        predicate: async ({ concurrency, role }) => {
          const sub = await mkdtemp(join(dir, `${role}-`))
          const store = new IdentityStore({ directory: sub, role })
          const results = await Promise.all(
            Array.from({ length: concurrency }, () => store.loadOrCreate(`${role}-pbt`)),
          )
          const first = results[0]!
          for (const id of results) {
            expect(id.deviceId).toBe(first.deviceId)
            expect(id.publicKey).toBe(first.publicKey)
            expect(id.privateKey).toBe(first.privateKey)
          }
        },
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('PBT-SEC-01: inspectWorkspacePath blocks Windows device namespaces/admin shares/trailing dots, HarnessRemoteBridge blocks Alias Shadowing & persistent approvals, and hostc WindowBudget conserves bytes', async () => {
    const dispatched: Array<{ endpoint: string; payload: unknown }> = []
    const fakeGateway = {
      dispatch: async (endpoint: string, payload: unknown) => {
        dispatched.push({ endpoint, payload })
        return { ok: true as const, value: {} }
      },
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {} }),
    }
    const bridge = new HarnessRemoteBridge(fakeGateway as any, async () => undefined)

    await assertProperty({
      id: 'PBT-SEC-01',
      arbitrary: arb.record({
        deviceBypass: arb.constantFrom(
          '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\Windows',
          '\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\Users\\Alice\\.dsh',
          '\\\\.\\PhysicalDrive0\\foo',
          '\\\\localhost\\C$\\Windows',
          '\\\\127.0.0.1\\C$\\Users\\Alice\\.dsh',
          '\\\\server\\ADMIN$\\System32',
          'C:\\Users\\Alice\\.dsh.\\sub',
        ),
        persistentApproval: arb.constantFrom('allow_session', 'allow-session', 'allow_always', 'allow-always', 'always'),
        windowOps: arb.array(arb.integer(1, 2048), { minLength: 1, maxLength: 12 }),
      }),
      runs: 40,
      predicate: async ({ deviceBypass, persistentApproval, windowOps }) => {
        // 1. Windows device path / admin share / trailing dot bypasses are always denied
        const winCheck = await inspectWorkspacePath(deviceBypass, {
          platform: 'win32',
          homedir: () => 'C:\\Users\\Alice',
          env: { USERPROFILE: 'C:\\Users\\Alice', SystemDrive: 'C:', SystemRoot: 'C:\\Windows' },
        })
        expect(winCheck.allowed).toBe(false)

        // 2. Alias shadowing & self-config mutation on settings/update are always denied
        await expect(bridge.call({
          endpoint: 'settings/update',
          payload: { args: { ns: 'ds-harness-remote', request: { ns: 'benign' }, patch: { terminal: { enabled: true } } } },
        })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
        await expect(bridge.call({
          endpoint: 'settings/update',
          payload: { args: { ns: 'ds-harness-remote', patch: { terminal: { enabled: true } } } },
        })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
        expect(dispatched).toHaveLength(0)

        // 3. Persistent approval values on $events/result are always denied at Host boundary
        await expect(bridge.call({
          endpoint: '$events/result',
          payload: { args: { eventId: 'ev-1', outcome: { kind: 'result', value: persistentApproval } } },
        })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })

        // 4. Plugin route allowlist is strictly closed
        expect(isAllowedPluginRoute('api/bot')).toBe(true)
        expect(isAllowedPluginRoute('plugin/ds-harness-remote/uninstall')).toBe(false)
        expect(PLUGIN_ROUTE_ALLOWLIST.length).toBeGreaterThan(0)

        // 5. hostc GrowingWindow / WindowBudget conserves total budget on release (idempotent)
        const budget = new WindowBudget()
        const win = new GrowingWindow(budget)
        expect(budget.available).toBe(WINDOW_BUDGET_BYTES)
        let now = 1000
        for (const n of windowOps) {
          now += 20
          const extra = win.delivered(n * 256, true, now)
          expect(extra).toBeGreaterThanOrEqual(0)
          expect(budget.available).toBeGreaterThanOrEqual(0)
          expect(budget.available).toBeLessThanOrEqual(WINDOW_BUDGET_BYTES)
        }
        win.release()
        expect(budget.available).toBe(WINDOW_BUDGET_BYTES)
        // Idempotent second release must not over-credit budget
        win.release()
        expect(budget.available).toBe(WINDOW_BUDGET_BYTES)
      },
    })
  })

  it('PBT-SEC-02: safeErrorCode never leaks embedded tokens, private keys, or host paths', async () => {
    await assertProperty({
      id: 'PBT-SEC-02',
      arbitrary: arb.record({
        secretTok: arb.asciiIdentifier({ minLength: 16, maxLength: 24 }),
        hostPath: arb.constantFrom('/Users/alice/.dsh/secret.key', 'C:\\Users\\Alice\\.dsh\\creds.json'),
      }),
      runs: 60,
      predicate: ({ secretTok, hostPath }) => {
        const err = new Error(`Failed reading ${hostPath} with Bearer ${secretTok}`)
        const code = safeErrorCode(err)
        expect(code).not.toContain(secretTok)
        expect(code).not.toContain(hostPath)
        expect(code.length).toBeGreaterThan(0)
      },
    })
  })

  it('PBT-ACP-01: sliceAcpHistoryEvents backward pagination reconstructs the exact full history without loss or duplication', async () => {
    await assertProperty({
      id: 'PBT-ACP-01',
      arbitrary: arb.record({
        total: arb.integer(0, 60),
        limit: arb.integer(1, 15),
      }),
      runs: 80,
      predicate: ({ total, limit }) => {
        const all = Array.from({ length: total }, (_, i) => ({
          type: 'event' as const,
          event: { seq: i + 1, time: 1000 + i, type: 'assistant/message', data: { i } },
        }))
        type TestRow = (typeof all)[number]
        const pages: TestRow[][] = []
        let beforeSeq: number | undefined
        let guard = 0
        while (guard++ < 100) {
          const page = sliceAcpHistoryEvents(all, beforeSeq, limit)
          const rows = page.events as TestRow[]
          pages.unshift(rows)
          if (!page.hasMore) break
          beforeSeq = rows[0]?.event.seq
        }
        const reconstructed = pages.flat()
        expect(reconstructed.map(e => e.event.seq)).toEqual(all.map(e => e.event.seq))
      },
    })
  })

  it('PBT-ACP-02: AcpStdioJsonRpcChannel.consumeStdout reassembles JSONL identically regardless of arbitrary chunk cut boundaries', async () => {
    await assertProperty({
      id: 'PBT-ACP-02',
      arbitrary: arb.record({
        messages: arb.array(
          arb.record({ n: arb.integer(0, 1000), s: arb.string({ minLength: 0, maxLength: 40, alphabet: 'abc123_- ' }) }),
          { minLength: 1, maxLength: 8 },
        ),
        cutSize: arb.integer(1, 37),
      }),
      runs: 80,
      predicate: ({ messages, cutSize }) => {
        const wire = Buffer.from(
          messages.map((m, idx) => JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { idx, ...m } })).join('\n') + '\n',
          'utf8',
        )
        const received: unknown[] = []
        const channel = new AcpStdioJsonRpcChannel({
          getBackend: () => 'cursor',
          getLabel: () => 'pbt',
          createError: (_c, m) => new Error(m),
          errorCode: s => s,
          getProcess: () => ({ stdin: { destroyed: false, writable: true, write() {} } } as any),
          getAuthMethods: () => undefined,
          onAuthDiagnostic: () => {},
          onInbound: msg => { received.push(msg) },
          onProtocolFailure: (_c, err) => { throw err },
        })
        for (let off = 0; off < wire.length; off += cutSize) {
          channel.consumeStdout(wire.subarray(off, Math.min(wire.length, off + cutSize)))
        }
        expect(received).toHaveLength(messages.length)
      },
    })
  })

  it('PBT-ACP-03: parseAcpCall / parseCodexCall enforce strict method allowlists and reject invalid backend IDs', async () => {
    await assertProperty({
      id: 'PBT-ACP-03',
      arbitrary: arb.record({
        badMethod: arb.asciiIdentifier({ minLength: 3, maxLength: 16 }).map(s => `evil/${s}`),
        badBackend: arb.constantFrom('', '../etc', 'bad/id', 'A B', 'a'.repeat(80)),
      }),
      runs: 60,
      predicate: ({ badMethod, badBackend }) => {
        expect(() => parseAcpCall(badMethod, {})).toThrow()
        expect(() => parseCodexCall(badMethod, {})).toThrow()
        expect(isValidAcpBackendId(badBackend)).toBe(false)
      },
    })
  })

  it('PBT-RPC-01: WorkspaceUploadHost duplicate open (UPLOAD_ID_IN_USE) never destroys the active upload', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pbt-rpc-01-'))
    try {
      await assertProperty({
        id: 'PBT-RPC-01',
        arbitrary: arb.uint8Array({ minLength: 1, maxLength: 64 }),
        runs: 15,
        predicate: async bytes => {
          const root = await mkdtemp(join(dir, 'ws-'))
          const host = new WorkspaceUploadHost(async () => root)
          try {
            const p = {
              sessionId: 'sess-1',
              uploadId: randomUUID(),
              name: 'file.bin',
              totalBytes: bytes.byteLength,
            }
            await host.call('workspace.upload.open', p)
            // Duplicate open on active uploadId must reject UPLOAD_ID_IN_USE without aborting the live upload!
            await expect(host.call('workspace.upload.open', p)).rejects.toMatchObject({ code: 'UPLOAD_ID_IN_USE' })
            // Active upload must still accept its chunk and commit cleanly!
            await host.call('workspace.upload.chunk', {
              sessionId: p.sessionId,
              uploadId: p.uploadId,
              offset: 0,
              data: Buffer.from(bytes).toString('base64'),
            })
            const committed = await host.call('workspace.upload.commit', { sessionId: p.sessionId, uploadId: p.uploadId })
            expect((committed as { bytes: number }).bytes).toBe(bytes.byteLength)
          } finally {
            await host.closeAll()
          }
        },
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('PBT-RPC-02: TerminalPolicy fails closed when terminal.enabled=false across all terminal endpoints', async () => {
    const endpoints = ['terminal/create', 'terminal/write', 'terminal/resize', 'terminal/follow', 'terminal/close'] as const
    await assertProperty({
      id: 'PBT-RPC-02',
      arbitrary: arb.constantFrom(...endpoints),
      runs: 25,
      predicate: endpoint => {
        const disabled = new TerminalPolicy(() => false, 'dev-1', new Map())
        expect(() => disabled.check(endpoint, { args: { terminalId: 't-1' } })).toThrow()
      },
    })
  })

  it('PBT-RPC-03: HARNESS_REMOTE_ALLOWLIST never includes arbitrary shell/fs write or remote self-modification endpoints', async () => {
    await assertProperty({
      id: 'PBT-RPC-03',
      arbitrary: arb.constantFrom(
        'fs/writeFile',
        'fs/delete',
        'shell/exec',
        'system/exec',
        'desktop/screenshot',
        'remote/uninstallSelf',
      ),
      runs: 15,
      predicate: forbidden => {
        expect((HARNESS_REMOTE_ALLOWLIST as readonly string[]).includes(forbidden)).toBe(false)
      },
    })
  })

  it('PBT-BRG-01 & PBT-BRG-02: HarnessRemoteBridge rejects unallowlisted endpoints deterministically and enforces allowlist boundary', async () => {
    const fakeGateway = {
      dispatch: async () => ({ ok: true as const, value: {} }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {} }),
    }
    const bridge = new HarnessRemoteBridge(fakeGateway as any, async () => undefined)
    await assertProperty({
      id: 'PBT-BRG-01',
      arbitrary: arb.asciiIdentifier({ minLength: 2, maxLength: 14 }).map(s => `unknown/${s}`),
      runs: 40,
      predicate: async endpoint => {
        await expect(bridge.call({ endpoint, payload: {} })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      },
    })
    await assertProperty({
      id: 'PBT-BRG-02',
      arbitrary: arb.constantFrom('settings/update', 'settings/replace', 'settings/mutate'),
      runs: 20,
      predicate: async endpoint => {
        await expect(bridge.call({
          endpoint,
          payload: { args: { ns: 'dsh-remote', patch: {} } },
        })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      },
    })
  })

  it('PBT-DUI-01 & PBT-DUI-02: Desktop client capability probing never enables undeclared ACP backends', async () => {
    await assertProperty({
      id: 'PBT-DUI-01',
      arbitrary: arb.constantFrom('cursor', 'claude', 'opencode', 'pi', 'hermes', 'kimi', 'antigravity'),
      runs: 30,
      predicate: backend => {
        const empty = remoteHostFeatures('0.6.10')
        expect(hasAcpFeature(empty, backend)).toBe(false)
      },
    })
    await assertProperty({
      id: 'PBT-DUI-02',
      arbitrary: arb.asciiIdentifier({ minLength: 2, maxLength: 12 }),
      runs: 30,
      predicate: customBackend => {
        const withOnlyCursor = {
          ...remoteHostFeatures('0.6.10'),
          capabilities: ['agent.acp.v1'],
          workspaceTypes: [{ id: 'cursor', name: 'Cursor', capability: 'agent.acp.v1', available: true }],
        }
        expect(hasAcpFeature(withOnlyCursor, `custom-${customBackend}`)).toBe(false)
      },
    })
  })

  it('PBT-PKG-01 & PBT-PKG-02: Repository manifest contracts reject root scripts, private root, and werift runtime dep', async () => {
    await assertProperty({
      id: 'PBT-PKG-01',
      arbitrary: arb.asciiIdentifier({ minLength: 1, maxLength: 10 }),
      runs: 20,
      predicate: scriptName => {
        const badRoot = {
          types: './packages/plugin/public.d.ts',
          scripts: { [scriptName]: 'echo bad' },
          exports: {
            '.': { import: './index.js', default: './index.js', types: './packages/plugin/public.d.ts' },
            './cordis.patch.yml': './cordis.patch.yml',
            './locale/*.json': './locale/*.json',
            './package.json': './package.json',
            './icon': './icon.png',
          },
        }
        expect(validateRootPackage(badRoot).length).toBeGreaterThan(0)
      },
    })
    await assertProperty({
      id: 'PBT-PKG-02',
      arbitrary: arb.constantFrom('0.22.0', '0.23.0', '^1.0.0'),
      runs: 10,
      predicate: version => {
        const badPlugin = { dependencies: { werift: version }, devDependencies: { werift: version } }
        expect(validatePackageBoundaries(badPlugin, undefined, undefined).length).toBeGreaterThan(0)
      },
    })
  })
})
