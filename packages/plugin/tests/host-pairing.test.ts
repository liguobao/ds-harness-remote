import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { generateKeyPair } from '@ds-harness-remote/crypto';
import { HostPairing, pairingProof } from '../src/host-pairing.js';
import { IdentityStore, assertOwnedRemoteStorage } from '../src/identity-store.js';
import { HostServerApi } from '../src/server-api.js';
import { ServerCredentialStore } from '../src/server-credentials.js';
import vectors from '../../protocol/fixtures/pairing/v1/proof.json' with { type: 'json' };
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function setup(compactQr = false) {
    const directory = await mkdtemp(join(tmpdir(), 'remote-pairing-'));
    directories.push(directory);
    const identity = await new IdentityStore({ directory }).loadOrCreate('Host');
    const host = { deviceId: identity.deviceId, name: identity.name, role: 'host' as const, platform: 'desktop', identityKey: identity.publicKey };
    const session = { v: 1, sessionId: '019a0000-0000-7000-8000-000000000001', expiresAt: Date.now() + 180000, serverPublicKey: generateKeyPair().publicKey, scanSecret: generateKeyPair().publicKey, host };
    let state = 'claimed';
    let lose = false;
    const submissions: string[] = [];
    const credentials = { account: 'device:test', accountKind: 'device_only' as const, device: host, inboundOnly: true, pairingRestricted: true, tokens: { accessToken: 'access-token-0123456789', accessTokenExpiresAt: Date.now() + 600000, refreshToken: 'refresh-token-0123456789', refreshTokenExpiresAt: Date.now() + 86400000 } };
    const adopt = vi.fn(async () => { });
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/oauth/providers')) return Response.json({ capabilities: compactQr ? { devicePairingQr: 'fragment-ticket-v1' } : {} });
        if (path.endsWith('/sessions'))
            return Response.json(session);
        if (path.endsWith('/confirm')) {
            submissions.push(String(init!.body));
            if (lose) {
                lose = false;
                state = 'approved';
                throw new Error('response lost');
            }
            state = 'completed';
        }
        return Response.json({ v: 1, sessionId: session.sessionId, state, expiresAt: session.expiresAt, recoverUntil: session.expiresAt + 300000, failureReason: state === 'failed' ? 'verification_failed' : null, attemptConsumed: submissions.length > 0, submissionId: submissions.length ? JSON.parse(submissions[0]!).submissionId : null, host, mobile: { ...host, deviceId: 'phone', role: 'client', identityKey: vectors.devicePublicKey }, credentials: state === 'completed' ? credentials : null });
    });
    return { directory, identity, host, session, adopt, fetcher, credentials, submissions, create: () => new HostPairing('http://127.0.0.1:8081', directory, identity, host, adopt, fetcher), lose: () => { lose = true; }, fail: () => { state = 'failed'; } };
}
it('matches independent C#/Python X25519/HKDF/HMAC fixtures', () => { for (const v of vectors.vectors)
    expect(pairingProof(vectors.devicePrivateKey, vectors.serverPublicKey, vectors.sessionId, v.path, v.body, v.side as 'host' | 'mobile')).toBe(v.proof); });
it('freezes one encrypted submission across response loss/restart and adopts credentials only once', async () => {
    const f = await setup();
    const first = f.create();
    await first.start();
    await first.status();
    f.lose();
    await expect(first.confirm(f.session.sessionId, '00123456')).rejects.toMatchObject({ code: 'PAIRING_CONNECTION_FAILED' });
    const file = join(f.directory, 'host-pairing.json');
    expect(await readFile(file, 'utf8')).not.toContain('00123456');
    if (process.platform !== 'win32')
        expect((await stat(file)).mode & 0o777).toBe(0o600);
    await assertOwnedRemoteStorage(f.directory);
    first.close();
    const resumed = f.create();
    expect(await resumed.status()).toMatchObject({ state: 'approved', canRetry: true });
    await expect(resumed.confirm(f.session.sessionId, '11111111')).rejects.toMatchObject({ code: 'PAIRING_ATTEMPT_USED' });
    const result = await resumed.confirm(f.session.sessionId);
    expect(result).toMatchObject({ state: 'completed', localSaved: true, canRetry: false });
    expect(f.submissions).toHaveLength(2);
    expect(f.submissions[0]).toBe(f.submissions[1]);
    expect(JSON.stringify(result)).not.toContain('access-token');
    await resumed.status();
    resumed.close();
    const next = f.create();
    expect(await next.status()).toBeUndefined();
    expect(f.adopt).toHaveBeenCalledTimes(1);
    await next.discard();
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('removes host-pairing.json once completed credentials are adopted and stops terminal status polling/writes', async () => {
    const f = await setup();
    const pairing = f.create();
    await pairing.start();
    await pairing.status();
    const callsBeforeConfirm = f.fetcher.mock.calls.length;
    const completed = await pairing.confirm(f.session.sessionId, '00123456');
    expect(completed).toMatchObject({ state: 'completed', localSaved: true, canRetry: false });
    expect(f.adopt).toHaveBeenCalledTimes(1);
    const file = join(f.directory, 'host-pairing.json');
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    const callsAfterConfirm = f.fetcher.mock.calls.length;
    expect(callsAfterConfirm).toBe(callsBeforeConfirm + 1);
    expect(await pairing.status()).toBeUndefined();
    expect(f.fetcher.mock.calls.length).toBe(callsAfterConfirm);

    // A failed terminal session stays readable once without rewriting disk or polling the server on repeated status checks.
    const failed = f.create();
    await failed.start();
    f.fail();
    expect(await failed.status()).toMatchObject({ state: 'failed', canRetry: false });
    const rawFailedBefore = await readFile(file, 'utf8');
    const callsAtFailed = f.fetcher.mock.calls.length;
    expect(await failed.status()).toMatchObject({ state: 'failed', canRetry: false });
    expect(f.fetcher.mock.calls.length).toBe(callsAtFailed);
    expect(await readFile(file, 'utf8')).toBe(rawFailedBefore);

    // Legacy 0.6.6 completed+localSaved files are cleaned up on load instead of lingering for 5 minutes.
    await writeFile(file, JSON.stringify({
        serverUrl: 'http://127.0.0.1:8081',
        deviceId: f.identity.deviceId,
        session: f.session,
        state: 'completed',
        localSaved: true,
    }));
    const callsBeforeLegacy = f.fetcher.mock.calls.length;
    expect(await f.create().status()).toBeUndefined();
    expect(f.fetcher.mock.calls.length).toBe(callsBeforeLegacy);
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('rejects terminal/stale sessions and changed Host keys before any adoption', async () => {
    const f = await setup();
    const p = f.create();
    await p.start();
    await p.status();
    f.fail();
    expect(await p.status()).toMatchObject({ state: 'failed' });
    await expect(p.confirm(f.session.sessionId, '00123456')).rejects.toMatchObject({ code: 'INVALID_MESSAGE' });
    await expect(p.confirm('019a0000-0000-7000-8000-000000000002', '00123456')).rejects.toMatchObject({ code: 'PAIRING_CLOSED' });
    expect(f.submissions).toHaveLength(0);
    expect(f.adopt).not.toHaveBeenCalled();
    f.fetcher.mockResolvedValueOnce(Response.json({ capabilities: {} }));
    f.fetcher.mockResolvedValueOnce(Response.json({ ...f.session, host: { ...f.host, identityKey: vectors.devicePublicKey } }));
    await expect(p.start()).rejects.toMatchObject({ code: 'PAIRING_IDENTITY_INVALID' });
});
it('persists Host-only policy and authorization metadata through refresh and legacy ownership validation', async () => {
    const f = await setup();
    const store = new ServerCredentialStore(f.directory);
    const api = new HostServerApi('http://127.0.0.1:8081', store, async () => Response.json({ ...f.credentials.tokens, accessToken: 'new-access-token-0123456789' }));
    api.bindIdentity(f.identity);
    await api.adoptPairing(f.credentials);
    await api.refreshCredentials();
    expect(await store.load(api.baseUrl, f.identity.deviceId)).toMatchObject({ authorizationMethod: 'device_pairing', pairingRestricted: true, accountKind: 'device_only' });
    const restored = new HostServerApi(api.baseUrl, store);
    restored.bindIdentity(f.identity);
    await restored.loadStoredPolicy();
    expect(restored.pairingHostOnly()).toBe(true);
    await assertOwnedRemoteStorage(f.directory);
    await expect(restored.adoptPairing({ ...f.credentials, account: 'other' })).rejects.toMatchObject({ code: 'PAIRING_ACCOUNT_CONFLICT' });
    await restored.clearAuthorization();
    await restored.loadStoredPolicy();
    expect(restored.pairingHostOnly()).toBe(true);
    const identities = new IdentityStore({ directory: f.directory, role: 'host' });
    const recoveredIdentity = await identities.reset('Host');
    restored.bindIdentity(recoveredIdentity);
    await restored.loadStoredPolicy();
    expect(restored.pairingHostOnly()).toBe(true);
    await writeFile(join(f.directory, 'pairing-host-only.json'), '{"hostOnly":false}');
    await expect(assertOwnedRemoteStorage(f.directory)).rejects.toThrow();
    const loggedOutIdentity = await identities.reset('Host', { clearPairingPolicy: true });
    expect(loggedOutIdentity.deviceId).not.toBe(recoveredIdentity.deviceId);
    restored.bindIdentity(loggedOutIdentity);
    await restored.loadStoredPolicy();
    expect(restored.pairingHostOnly()).toBe(false);
    api.close();
    restored.close();
});
it('fails closed on old servers and expires vanished sessions without allowing a new code attempt', async () => {
    const f = await setup();
    const bad = vi.fn<typeof fetch>(async () => new Response('old Server', { status: 404 }));
    const p = new HostPairing('http://127.0.0.1:8081', f.directory, f.identity, f.host, f.adopt, bad);
    await expect(p.start()).rejects.toMatchObject({ code: 'PAIRING_UNSUPPORTED' });
    expect(bad.mock.calls[0]![1]).toMatchObject({ redirect: 'error' });
    const existing = f.create();
    await existing.start();
    f.fetcher.mockResolvedValueOnce(Response.json({ error: { code: 'PAIRING_NOT_FOUND' } }, { status: 404 }));
    expect(await existing.status()).toMatchObject({ state: 'expired', canRetry: false });
});

it('uses a short fragment ticket only when advertised and retains it across restart', async () => {
    const f = await setup(true);
    const pairing = f.create();
    const view = await pairing.start();
    expect(view.qrPayload).toBe(`http://127.0.0.1:8081/pair#v1.${f.session.scanSecret}`);
    expect(view.qrPayload).not.toContain(f.session.serverPublicKey);
    expect(view.qrPayload).not.toContain(f.session.sessionId);
    await assertOwnedRemoteStorage(f.directory);
    expect(JSON.parse(await readFile(join(f.directory, 'host-pairing.json'), 'utf8')).qrFormat).toBe('fragment-ticket-v1');
    pairing.close();
});
it('preserves full JSON QR compatibility when compact discovery is absent', async () => {
    const f = await setup();
    const pairing = f.create();
    expect(JSON.parse((await pairing.start()).qrPayload!)).toMatchObject({ type: 'dsh.remote.pairing', ...f.session });
    pairing.close();
});

it('discards a completed pairing after another instance clears authorization', async () => {
    const f = await setup();
    const url = 'http://127.0.0.1:8081';
    const store = new ServerCredentialStore(f.directory);
    const api = new HostServerApi(url, store);
    api.bindIdentity(f.identity);
    let notifyPending!: () => void;
    let releaseResponse!: () => void;
    const pending = new Promise<void>(resolve => { notifyPending = resolve; });
    const resume = new Promise<void>(resolve => { releaseResponse = resolve; });
    const pairing = new HostPairing(url, f.directory, f.identity, f.host,
        (result, authorization) => api.adoptPairing(result, authorization), async (input, init) => {
            const response = await f.fetcher(input, init);
            if (String(input).endsWith('/confirm')) { notifyPending(); await resume; }
            return response;
        });
    await pairing.start();
    await pairing.status();
    const confirming = pairing.confirm(f.session.sessionId, '00123456');
    await pending;
    try { await new ServerCredentialStore(f.directory).clear(); }
    finally { releaseResponse(); }
    await expect(confirming).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
    expect(await store.load(url, f.identity.deviceId)).toBeUndefined();
    expect(await store.pairingHostOnly()).toBe(false);
});

it('keeps pending pairing files readable by the strict v1 reader', async () => {
    const f = await setup();
    const p = f.create();
    await p.start();
    await p.status();
    const saved = JSON.parse(await readFile(join(f.directory, 'host-pairing.json'), 'utf8'));
    expect(Object.keys(saved).sort()).toEqual(['deviceId', 'localSaved', 'mobile', 'serverUrl', 'session', 'state']);
    p.close();
});

it('never adopts an unversioned pending v1 pairing after a logout and restart', async () => {
    const f = await setup();
    const url = 'http://127.0.0.1:8081';
    const store = new ServerCredentialStore(f.directory);
    const api = new HostServerApi(url, store);
    api.bindIdentity(f.identity);
    const file = join(f.directory, 'host-pairing.json');
    await writeFile(file, JSON.stringify({ serverUrl: url, deviceId: f.identity.deviceId, session: f.session,
        state: 'claimed', localSaved: false }), { mode: 0o600 });
    await store.clear();
    const resumed = new HostPairing(url, f.directory, f.identity, f.host,
        (result, authorization) => api.adoptPairing(result, authorization), f.fetcher);
    await expect(resumed.confirm(f.session.sessionId, '00123456')).rejects.toMatchObject({ code: 'PAIRING_CLOSED' });
    expect(await store.load(url, f.identity.deviceId)).toBeUndefined();
    expect(f.fetcher).not.toHaveBeenCalled();
});

it('overwrites revoked credentials on re-pairing even when local refreshTokenExpiresAt is still in the future', async () => {
    const f = await setup();
    const url = 'http://127.0.0.1:8081';
    const store = new ServerCredentialStore(f.directory);
    const oldRefreshToken = 'old-revoked-refresh-token-0123456789';
    const newAccessToken = 'new-access-token-0123456789';
    const newRefreshToken = 'new-refresh-token-0123456789';
    const rotatedAccessToken = 'rotated-access-token-0123456789';
    const rotatedRefreshToken = 'rotated-refresh-token-0123456789';
    const now = Date.now();
    await store.save({
        serverUrl: url,
        deviceId: f.identity.deviceId,
        authorizationMethod: 'device_pairing',
        account: 'device:test',
        accountKind: 'device_only',
        pairingRestricted: true,
        inboundOnly: true,
        accessToken: 'old-access-token-0123456789',
        accessTokenExpiresAt: now - 1_000,
        refreshToken: oldRefreshToken,
        refreshTokenExpiresAt: now + 86_400_000,
    });

    const refreshTokensSent: string[] = [];
    const api = new HostServerApi(url, store, async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === '/api/v1/auth/refresh') {
            const body = JSON.parse(String(init?.body)) as { refreshToken: string };
            refreshTokensSent.push(body.refreshToken);
            if (body.refreshToken === oldRefreshToken) {
                return Response.json(
                    { error: { code: 'AUTH_INVALID', message: 'revoked', retryable: false } },
                    { status: 401 },
                );
            }
            if (body.refreshToken === newRefreshToken) {
                return Response.json({
                    accessToken: rotatedAccessToken,
                    accessTokenExpiresAt: Date.now() + 600_000,
                    refreshToken: rotatedRefreshToken,
                    refreshTokenExpiresAt: Date.now() + 86_400_000,
                });
            }
            if (body.refreshToken === rotatedRefreshToken) {
                return Response.json({
                    accessToken: 'rotated-access-token-2-0123456789',
                    accessTokenExpiresAt: Date.now() + 600_000,
                    refreshToken: 'rotated-refresh-token-2-0123456789',
                    refreshTokenExpiresAt: Date.now() + 86_400_000,
                });
            }
        }
        throw new Error(`unexpected api fetch: ${path}`);
    });
    api.bindIdentity(f.identity);

    try {
        await expect(api.refreshCredentials()).rejects.toMatchObject({ code: 'AUTH_INVALID' });
        expect(refreshTokensSent).toEqual([oldRefreshToken]);
        expect(await store.load(url, f.identity.deviceId)).toMatchObject({ refreshToken: oldRefreshToken });

        const newCredentials = {
            ...f.credentials,
            tokens: {
                accessToken: newAccessToken,
                accessTokenExpiresAt: Date.now() + 600_000,
                refreshToken: newRefreshToken,
                refreshTokenExpiresAt: Date.now() + 86_400_000,
            },
        };
        const repairFetcher: typeof fetch = async (input, init) => {
            const response = await f.fetcher(input, init);
            if (String(input).endsWith('/confirm')) {
                const payload = await response.json() as Record<string, unknown>;
                return Response.json({ ...payload, credentials: newCredentials });
            }
            return response;
        };
        const pairing = new HostPairing(
            url,
            f.directory,
            f.identity,
            f.host,
            (result, authorization) => api.adoptPairing(result, authorization),
            repairFetcher,
        );
        await pairing.start();
        await pairing.status();
        await expect(pairing.confirm(f.session.sessionId, '00123456')).resolves.toMatchObject({
            state: 'completed',
            localSaved: true,
        });
        pairing.close();

        expect(await store.load(url, f.identity.deviceId)).toMatchObject({
            accessToken: newAccessToken,
            refreshToken: newRefreshToken,
            authorizationMethod: 'device_pairing',
            pairingRestricted: true,
            inboundOnly: true,
        });
        expect((await api.authenticate()).accessToken).toBe(newAccessToken);

        // Crash recovery: re-adopting the identical pairing credentials is idempotent and preserves generation.
        const generationBeforeCrashRecovery = await store.authorizationGeneration();
        await api.adoptPairing(newCredentials);
        expect(await store.authorizationGeneration()).toBe(generationBeforeCrashRecovery);

        const refreshed = await api.refreshCredentials(newAccessToken);
        expect(refreshTokensSent).toEqual([oldRefreshToken, newRefreshToken]);
        expect(refreshed.accessToken).toBe(rotatedAccessToken);
        expect(refreshed.refreshToken).toBe(rotatedRefreshToken);

        // Refresh precedence: a refresh during an in-flight pairing invalidates that stale pairing session.
        let notifyPending!: () => void;
        let releaseResponse!: () => void;
        const pending = new Promise<void>(resolve => { notifyPending = resolve; });
        const resume = new Promise<void>(resolve => { releaseResponse = resolve; });
        const staleSession = { ...f.session, sessionId: '019a0000-0000-7000-8000-000000000099' };
        let staleState = 'claimed';
        let staleSubmissionId: string | null = null;
        const staleFetcher = vi.fn<typeof fetch>(async (input, init) => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/oauth/providers')) return Response.json({ capabilities: {} });
            if (path.endsWith('/sessions')) return Response.json(staleSession);
            if (path.endsWith('/confirm')) {
                staleSubmissionId = init?.body ? JSON.parse(String(init.body)).submissionId : null;
                staleState = 'completed';
                notifyPending();
                await resume;
            }
            return Response.json({
                v: 1,
                sessionId: staleSession.sessionId,
                state: staleState,
                expiresAt: staleSession.expiresAt,
                recoverUntil: staleSession.expiresAt + 300000,
                failureReason: null,
                attemptConsumed: staleSubmissionId !== null,
                submissionId: staleSubmissionId,
                host: f.host,
                mobile: { ...f.host, deviceId: 'phone', role: 'client', identityKey: vectors.devicePublicKey },
                credentials: staleState === 'completed' ? { ...newCredentials, tokens: { ...newCredentials.tokens, refreshToken: 'stale-pairing-refresh-token-0123456789' } } : null,
            });
        });
        const stalePairing = new HostPairing(
            url,
            f.directory,
            f.identity,
            f.host,
            (result, authorization) => api.adoptPairing(result, authorization),
            staleFetcher,
        );
        await stalePairing.start();
        await stalePairing.status();
        const confirming = stalePairing.confirm(staleSession.sessionId, '00123456');
        await pending;
        try {
            await api.refreshCredentials(rotatedAccessToken);
        } finally {
            releaseResponse();
        }
        await expect(confirming).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
        stalePairing.close();
        expect(await store.load(url, f.identity.deviceId)).toMatchObject({
            accessToken: 'rotated-access-token-2-0123456789',
            refreshToken: 'rotated-refresh-token-2-0123456789',
        });

        await expect(api.adoptPairing({ ...newCredentials, account: 'other-account' })).rejects.toMatchObject({
            code: 'PAIRING_ACCOUNT_CONFLICT',
        });
        expect(await store.load(url, f.identity.deviceId)).toMatchObject({
            accessToken: 'rotated-access-token-2-0123456789',
            refreshToken: 'rotated-refresh-token-2-0123456789',
        });
    } finally {
        api.close();
    }
});

it('rejects a pairing-restricted Host that would be allowed beyond inbound-only before adopting it', async () => {
    const f = await setup();
    f.credentials.inboundOnly = false;
    const pairing = f.create();
    try {
        await pairing.start();
        await pairing.status();
        await expect(pairing.confirm(f.session.sessionId, '00123456')).rejects.toMatchObject({
            code: 'DEVICE_SCOPE_REQUIRED',
            message: 'Paired Host must remain inbound only.',
        });
        expect(f.adopt).not.toHaveBeenCalled();
    } finally {
        await pairing.discard();
    }
});

it('keeps standard Host pairing compatible when it is neither restricted nor inbound-only', async () => {
    const f = await setup();
    f.credentials.pairingRestricted = false;
    f.credentials.inboundOnly = false;
    const pairing = f.create();
    try {
        await pairing.start();
        await pairing.status();
        const completed = await pairing.confirm(f.session.sessionId, '00123456');
        expect(completed).toMatchObject({ state: 'completed', localSaved: true, canRetry: false });
        expect(f.adopt).toHaveBeenCalledTimes(1);
        expect(f.adopt).toHaveBeenCalledWith(expect.objectContaining({
            pairingRestricted: false,
            inboundOnly: false,
        }), expect.anything());
    } finally {
        pairing.close();
    }
});
