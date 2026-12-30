# Self-hosted Server

**English** · [中文](README.zh.md)

A single-account Remote Server with WebRTC (LAN / P2P / TURN) and end-to-end encrypted Relay, configured through environment variables. Its Web UI includes a landing page, sign-in, and device status page. The Server is deployed separately from the Host plugin bundle.

This remains a small self-hosted Server that we intend to maintain. The product shape of the full Server Web is still evolving, so this repository does not promise to open source the current or future full site.

To move encrypted Relay traffic to a separate node without changing the Host or Client, see the [independent Relay guide](../../relayserver/README.md).

## Self-hosted Web flow

The `/` landing page links to `/app/login`; a successful sign-in continues to `/app/remote`. Point both Host and Client at the same Server URL and use the same account and password. Device credentials are persisted by the Server, while Web sessions use an HttpOnly cookie.

The device list lets you rename a device and revoke ones you no longer use (`DELETE /api/v1/account/devices/:id`, requires a Web session). A revoked device disappears from the list immediately and all of its access/refresh credentials stop working; the record is kept as a revoked tombstone, so the same `deviceId` cannot register again with either the original or a new key. The device itself clears its local credentials on `DEVICE_REVOKED` and registers a rotated identity the next time you sign in.

## QR pairing and upgrades

[QR pairing](../../docs/device-pairing-v1.md) is enabled by default. Set `DSH_SERVER_DEVICE_PAIRING_ENABLED=0` in `.env` and recreate the container to disable it. This clears pairing recovery records. Revoke existing relationships separately.

Each instance has one Web login (`DSH_SERVER_ACCOUNT`) and supports multiple paired devices. Either the Host or the phone must already have an active registration under that account. If both devices are new, sign in and register either one before scanning. Each confirmation authorizes only that pair. Restoring a revoked relationship requires explicit pairing again.

The self-hosted Server no longer creates independent `device_only` accounts. Upgrades retain their device identities but reject their credentials and never transfer the devices to the configured account.

**Stop the Server and back up the data volume before upgrading.** Startup migrates the state file to v2. Older builds reject it. To roll back, stop the Server and restore the backup, including its original authorization and revocation state. Never edit the version number manually.

The single-process Server encrypts short-lived pairing records with a key derived separately from the configured password. Restarting with unchanged credentials preserves the original deadlines and token pairs. Changing the password clears recovery records and invalidates device tokens.

## Refresh response recovery

If a refresh succeeds but its response is lost, retrying the previous refresh token returns the same successor pair, including after a Server restart. Recovery requires an unexpired predecessor and ends when the successor rotates, is revoked, or expires; it does not extend either token's lifetime. An expired recovered access token can be replaced by rotating the recovered refresh token. Older tokens are rejected without revoking current credentials.

Existing device state remains compatible. Tokens already consumed before this Server upgrade have no recovery metadata and cannot be recovered. Revoked or expired credentials still require sign-in. Updating the Plugin alone does not add this Server behavior. Recovery metadata contains no plaintext bearer tokens; see [the refresh protocol](../../docs/protocol.md#82-refresh).

## Headless Host reauthorization

After a Headless Host's refresh token expires, it can renew device credentials without enrolling a new device:

```http
POST /api/v1/devices/reauthorize
Authorization: Bearer <webAccountToken>
```

The body matches `/api/v1/devices/register`. The Server issues a new token pair only when that `deviceId` already exists, is not revoked, and its `role` and `identityKey` match exactly. The original identity is preserved so paired Clients keep trusting its public key. A missing record returns `404 DEVICE_NOT_FOUND`, a revoked one `403 DEVICE_REVOKED`, and a mismatch `409 PEER_IDENTITY_MISMATCH`; none of these enroll a new device. Older Servers return `404 METHOD_NOT_FOUND`, which the Plugin reports as unsupported instead of falling back to ordinary registration.

Run this locally on the Host:

```bash
DSH_REMOTE_SERVER=https://remote.example.com \
  ds-harness-remote reauthorize --email owner@example.com
```

The command renews credentials for the existing Host identity and preserves its device name and version information. Hosts waiting for credentials with automatic reconnect enabled resume after renewal. Otherwise start or restart Harness. See [the Host plugin integration guide](../../docs/plugin-integration.md#55-已有设备的重新授权不新建登记) for details.

## Docker deployment

Deploy the latest official image (`latest`):

```text
ghcr.io/liguobao/ds-harness-remote/server:latest
```

```bash
cd apps/server
cp .env.example .env
# Edit .env: set your account, password, and public URL
docker compose pull server
docker compose up -d --no-build server
```

Open <http://localhost:8080>. Device credentials persist in the `server-data` volume. Stop the service with `docker compose down`.

To update to the latest published image, run these commands in the same directory, keeping your `.env` and existing data volume:

```bash
docker compose pull server
docker compose up -d --no-build server
```

`latest` tracks the most recent image published by the Tag workflow, rather than the main branch. To build from the current source instead, run `docker compose up -d --build server`.

If an image fails to resolve `@ds-harness-remote/protocol` (`@dsh-remote/protocol` in older images), update the source and rebuild with `docker compose build --no-cache server && docker compose up -d server`. The image explicitly includes the compiled protocol package and checks the Server import graph during the build. Rebuilding preserves the data volume.

The GitHub Tag workflow publishes a multi-platform production image for `linux/amd64` and `linux/arm64`. Docker automatically selects the matching architecture when pulling the image. Put an HTTPS reverse proxy in front of it instead of exposing the Node listener directly to the public internet.

### Blank page or static assets returning 403

`DSH_SERVER_PUBLIC_URL` must match the browser-facing origin, including `http` / `https`, hostname, and any non-default port. Do not use the internal container address or a page path. For access through `https://remote.example.com`, set this in `.env`:

```dotenv
DSH_SERVER_PUBLIC_URL=https://remote.example.com
```

Apply it with `docker compose up -d --force-recreate server`; `docker compose restart` does not update environment variables. Add `--no-build` when using a prebuilt image. Keep the existing data volume; do not run `down -v`.

If JS/CSS returns 403 with `AUTH_INVALID` in the JSON response, compare this setting with the request's `Origin`. The Server checks origins before serving static assets, so the HTML may load while JS/CSS is rejected. The browser then reports an `application/json` MIME error and displays a blank page. Do not change MIME types or remove origin checks to bypass this. If the response comes from the reverse proxy, check its access rules; preserve the browser's original `Origin` header.

For protocol entry-resolution errors during Docker source builds, also inspect source permissions (`ls -ld packages/protocol packages/protocol/package.json`). The image normalizes read/directory-traversal permissions on published files and checks module loading as the final `node` user.

## Local setup

Requires Node.js 22 and pnpm 9.15.4. From the repository root:

```bash
pnpm install
pnpm --filter @ds-harness-remote/protocol build
pnpm --filter @ds-harness-remote/server build
cp apps/server/.env.example apps/server/.env
```

Edit `apps/server/.env` with your account and a password of at least 12 characters, then start:

```bash
cd apps/server
node --env-file=.env dist/main.js
```

Open <http://localhost:8080>. Set the same Server URL on your Host and Client, then sign in with the same account. Use an email address as the account name for compatibility with existing clients.

| Variable | Purpose / default |
| --- | --- |
| `DSH_SERVER_ACCOUNT` | Required login account |
| `DSH_SERVER_PASSWORD` | Required; at least 12 characters |
| `DSH_SERVER_PUBLIC_URL` | Browser-facing URL; default `http://localhost:8080` |
| `DSH_SERVER_HOST` | Listen / port-binding address; default `127.0.0.1`, use `0.0.0.0` for LAN access |
| `DSH_SERVER_PORT` | Default `8080` |
| `DSH_SERVER_DATA_FILE` | Default `data/state.json`, relative to the working directory |
| `DSH_SERVER_TRUSTED_PROXY_IPS` | Comma-separated trusted reverse-proxy peer IPs; empty (default) disables forwarded-IP handling |
| `DSH_SERVER_P2P_ENABLED` | Standalone signaling, default `0`. Only `1` enables `/ws/v1/p2p`. |
| `DSH_SERVER_WEBRTC_ENABLED` | Main `/ws/v1/connect` WebRTC, default `1`. Set `0` to disable server-coordinated WebRTC and advertise Relay only (blocking in-band `remote.transport.upgrade.v1` also requires an updated Host plugin or Client). Leaves `/ws/v1/p2p` unchanged. |
| `DSH_SERVER_STUN_URLS` | Comma-separated STUN URLs handed to Host/Client; empty (default) keeps host candidates only |
| `DSH_SERVER_WEBRTC_FALLBACK_TIMEOUT_MS` | WebRTC fallback timeout hint advertised in `hello.ack`, in milliseconds (integer 1–2147483647). Unset or empty uses 3000 for direct-only WebRTC and 12000 otherwise. Clients apply their own timeout rules. |
| `DSH_SERVER_TURN_URLS` | Comma-separated TURN URLs; requires `DSH_SERVER_TURN_SECRET` or `DSH_SERVER_TURN_USERNAME` + `DSH_SERVER_TURN_PASSWORD` |
| `DSH_SERVER_TURN_SECRET` | coturn REST API shared secret; never sent to clients |
| `DSH_SERVER_TURN_USERNAME` | Static TURN username for deployments that cannot use a shared secret; mutually exclusive with `DSH_SERVER_TURN_SECRET` |
| `DSH_SERVER_TURN_PASSWORD` | Static TURN password; must be set together with `DSH_SERVER_TURN_USERNAME` |
| `DSH_SERVER_TURN_TTL_SECONDS` | TURN credential lifetime in seconds, 60–3600, default `300` (applies to short-lived credentials only) |
| `DSH_SERVER_MAX_UPLOAD_BYTES` | Optional TURN/Relay file-transfer limit in bytes, 1–1073741824. Empty keeps the plugin defaults (20 MiB, or 100 MiB for members). LAN/P2P remains capped at 1 GiB by the plugin. |
| `DSH_SERVER_ATTENTION_WEBHOOK_URL` | Optional zero-plaintext blind attention webhook URL; empty (default) disables it. Allows only `https:` or loopback `http://127.0.0.1` / `http://localhost` / `http://[::1]`, rejects embedded credentials, and never follows redirects |
| `DSH_SERVER_DEVICE_PAIRING_ENABLED` | Device QR pairing (`dsh-pairing-v1` / `fragment-ticket-v1`), default `1`. Set `0` to disable `/api/v1/device-pairing/*` and omit `devicePairing` from `/api/v1/auth/oauth/providers` |
| `DSH_SERVER_REFRESH_SLIDING_ENABLED` | Default `0` keeps the initial 30-day deadline. Set to `1` to renew for 30 days on each successful device token rotation. An expired token cannot renew. A stolen token in regular use can stay valid until revocation or the configured limit. |
| `DSH_SERVER_REFRESH_MAX_LIFETIME_DAYS` | Optional with sliding enabled. Set an integer from 30 to 36500 (e.g. `365`) to cap renewed deadlines from initial device authorization. Empty means no cap. Changes apply on rotation and do not rewrite existing deadlines. |

For public access, use an HTTPS reverse proxy and set `DSH_SERVER_PUBLIC_URL` to your domain. The proxy must support WebSocket Upgrade at `/ws/v1/connect` with an idle timeout above 75 seconds.

## Optional standalone P2P signaling

This endpoint is off by default. To offer rendezvous to two external clients, set `DSH_SERVER_P2P_ENABLED=1` in `.env` and forward WebSocket upgrades for `/ws/v1/p2p`. The switch leaves `/ws/v1/connect` and DSH WebRTC, TURN and Relay unchanged. The standalone endpoint shares only `DSH_SERVER_STUN_URLS`. An empty list allows host candidates only. Browser origins must match `DSH_SERVER_PUBLIC_URL`.

The endpoint requires no DSH login. Each peer sends `{"type":"join","roomId":"…","deviceId":"…"}` within five seconds. Use the unpadded base64url encoding of 32 random bytes agreed by both peers or derived locally from a shared key. Supply a persistent random installation UUID as `deviceId`, or omit it for a new identity on every join. The first peer receives `waiting`. Both receive `matched` with their role, session ID and STUN configuration, exchange `offer`, `answer` and `ice`, and send `ready` to end signaling. Rooms last at most 60 seconds. Matching does not authenticate peers. Authenticate each other before sending application data and keep shared keys off the wire.

The existing data volume stores one hashed device observation per join in `<DSH_SERVER_DATA_FILE>.p2p-devices.jsonl` and one summary per closed signaling session in `<DSH_SERVER_DATA_FILE>.p2p-connections.jsonl`. Both files use the same session ID and omit raw device IDs, room IDs, IP addresses, SDP and ICE. They grow until rotated. An abrupt shutdown can leave a session without its final record.

## WebRTC and TURN

The Server coordinates the same four paths as the hosted Server: `LAN -> P2P -> TURN -> Relay`.

- It forwards WebRTC `signal.offer` / `signal.answer` / `signal.ice` between the two devices of an authorized connection, and forwards the initiator's `transport.selected` (including the legacy `lan -> p2p` downgrade for older Hosts).
- It issues short-lived STUN/TURN servers through `GET /api/v1/turn/credentials` only to the two devices of an establishing connection. TURN credentials use the coturn REST API: `username=<expiryUnixSeconds>:<deviceId>`, `credential=base64(HMAC-SHA1(secret, username))`.
- `DSH_SERVER_MAX_UPLOAD_BYTES` optionally overrides the TURN/Relay file-transfer limit. The Server includes it in `connect.incoming`; the Host advertises the effective value to the Client and both enforce it. Leaving it empty preserves the existing 20 MiB / 100 MiB member tiers. LAN/P2P remains 1 GiB because that traffic does not pass through the Server.
- It never sees or decrypts session traffic: WebRTC carries Noise ciphertext directly, TURN only forwards WebRTC packets, and Relay forwards ciphertext over WebSocket.
- Clients fall back to encrypted Relay when WebRTC is unavailable. Empty STUN and TURN lists still allow direct LAN connections through host candidates. Set `DSH_SERVER_WEBRTC_ENABLED=0` to disable server-coordinated WebRTC on `/ws/v1/connect` and advertise `webrtcEnabled: false`. Because the Server blind-forwards Noise ciphertext, also blocking in-band WebRTC upgrades (`remote.transport.upgrade.v1`) requires either an updated Host plugin or an updated Client (auto-mode mobile clients otherwise attempt in-band upgrades against older Host plugins).

Deploy coturn separately with `use-auth-secret` and `static-auth-secret` matching `DSH_SERVER_TURN_SECRET`, open the TURN ports (normally 3478/UDP and TCP plus a relay port range), and point the STUN/TURN URLs at addresses reachable from the Host and Client. The HTTPS reverse proxy is only needed for the control WebSocket and REST API; WebRTC and TURN traffic do not pass through it.

For a TURN deployment that cannot use a shared secret, set `DSH_SERVER_TURN_USERNAME` + `DSH_SERVER_TURN_PASSWORD` instead of `DSH_SERVER_TURN_SECRET` (never both); the Server then hands the static pair to connection participants. Prefer short-lived REST API credentials — static ones are shared by every connection until rotated.

### Rate limiting behind a reverse proxy

By default the Server rate-limits by the socket peer IP and ignores `X-Forwarded-For`. Behind a reverse proxy every connection comes from the proxy, so all clients share one 240/min API limit and one 20/min login limit. Set `DSH_SERVER_TRUSTED_PROXY_IPS` to a comma-separated list of proxy peer IPs to restore per-client limits:

```dotenv
DSH_SERVER_TRUSTED_PROXY_IPS=172.18.0.2,2001:db8::2
```

Only bare IPv4 and IPv6 literals are accepted. Ports (`10.0.0.1:8080`), CIDR ranges (`10.0.0.0/8`) and hostnames make the Server fail at startup; no private network is trusted implicitly. IPv4-mapped IPv6 (`::ffff:127.0.0.1`) is normalized to `127.0.0.1`, so either form matches the same entry.

A request from a trusted peer must carry exactly one `X-Forwarded-For` header whose value is a single IP literal. A missing or duplicate header, a comma-separated list, an `IP:port` value or a hostname is rejected with HTTP 400 `INVALID_MESSAGE`. Requests from any other peer always use their socket IP, so a client cannot spoof a different address by sending the header itself.

The trusted proxy must **overwrite** `X-Forwarded-For` with the real client IP (do not append to or pass through a client-supplied value), and the Server port must not be reachable directly from the public internet, or the trust boundary is bypassed. In Docker the trusted IP is the proxy's address **as seen from the Server container** (check `docker network inspect <network>`), not `127.0.0.1`: inside the container that address is the Server itself. WebSocket upgrades and clients sharing one public NAT IP still share a per-IP limit.

Apply the change with `docker compose up -d --force-recreate server`; `docker compose restart` does not reload environment variables.

## Features

- Device registration, credential refresh, device discovery, Control, WebRTC LAN/P2P/TURN coordination, and end-to-end encrypted Relay.
- Single-process operation with persistent data. Device credentials survive restarts; Web users sign in again. Changing the password requires devices to reauthorize.

Tests: `pnpm --filter @ds-harness-remote/server test`. Cross-machine and long-running validation remain pending. UI sources: [web/UPSTREAM.md](web/UPSTREAM.md).

## FAQ

### Will this repository open source the current full Server Web?

Not for now. The product shape of Server Web is still being worked out and will continue to evolve with that direction. This repository only promises to maintain the small self-hosted version described above.

### Why are multi-account support, full membership, and Remote Web not included?

These capabilities are not especially difficult to build, but users have different scenarios and trade-offs, so it is reasonable to adapt them to your own needs. Remote Web may be added to this Server after it becomes stable; there is no fixed schedule.

## Release Tag checks

A release tag must match the versions in the root `package.json` and `packages/plugin/package.json`, for example `v0.4.15`. The Tag workflow runs workspace checks, tests, builds, npm plugin packing, browser-extension packaging, and SHA256 checksums; the Server image is built from the same tag.

Run the checks locally before creating a tag:

```bash
pnpm --filter './packages/**' -r build
pnpm -r check
pnpm -r test
NODE_ENV=production pnpm --workspace-concurrency=1 -r build
node scripts/verify-dsh-plugin.mjs
pnpm --dir packages/plugin pack --pack-destination /tmp/dsh-release-assets
```
