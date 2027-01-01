# Protocol v1 Conformance Fixtures

These fixtures define stable protocol examples for all implementations.

`manifest.json` lists the control, negotiation, account, and workspace suites consumed by the conformance runner. Consumers must reject unknown fixture format versions.

Each case has a unique name, an operation, an input, and an expected result.

An accepted case can include `value`. Consumers must compare that value after normalization.

A rejected case does not define an implementation-specific error message.

All identifiers, timestamps, keys, and tokens are synthetic. Do not add production data.

Fixture files must remain valid JSON. Do not use comments or language-specific numeric values.

## Operations

- `parseControlFrame` validates one Control frame.
- `selectProtocolVersion` selects the highest common protocol version.
- `selectCapabilities` selects supported capabilities in supported-list order.
- `acceptNegotiatedCapabilities` validates the Server capability selection.
- `parseDeviceRegistrationRequest` validates an account or owned-role registration request.
- `parseHostRegistrationCodeRequest` validates a Host registration-code request.
- `parseDeviceRefreshRequest` validates a device token refresh request.
- `parseDeviceTokenPair` validates device access and refresh credentials.
- `parseBrowserAuthorizationExchangeRequest` validates a Browser credential exchange request.
- `parseBrowserAuthorizationExchangeResponse` validates Browser device credentials and account data.
- `parseGrindRequest` checks the operation and body inside the [Grind route](negotiation/plugin-http.json), including the restriction on Host file sources.
- `parseRpcRequestPayload` checks the shared RPC request shape and method name. The [transport upgrade cases](negotiation/transport-upgrade-rpc.json) cover all five registered names and an unknown method.
- `parseRpcErrorPayload` validates one Remote RPC error payload.
- `decodeBinaryWorkspaceFrame` decodes the [upload and read header cases](workspace/binary-headers.json). Concatenate the eight bytes in `prefixHex`, the four-byte big-endian UTF-8 byte length of `headerJson`, the verbatim UTF-8 header, and the raw bytes in `bodyHex`. Preserve duplicate keys and JSON escapes when constructing the frame.
- `encodeControlFrameWithLimits` validates and encodes a Control frame with negotiated limits.
- `decodeControlFrameWithLimits` decodes a Control frame with negotiated limits.
- `decodeRelayDataFrameWithLimits` decodes a frame from the independent Relay data socket with negotiated limits.

`selected: null` represents no common protocol version.

An omitted `negotiated` field represents a legacy Server without a capability list.

The [gateway discovery vectors](account/gateway-discovery.json) cover the authenticated
routing response separately from the control manifest. The protocol and HarmonyOS tests
use the same cases. A null origin means the response must be rejected.

The [binary workspace response vector](workspace/binary-read.json) pins the encrypted-channel
message codec separately from the control conformance manifest. `frameHex` represents the
plaintext RPC frame before secure fragmentation and Noise encryption.

The [compact history vector](negotiation/compact-history.json) covers the optional
tool filter, its legacy fallback and an empty page with an advancing boundary.

The [secure message limit vector](negotiation/secure-message-limit.json) shows the authenticated
RPC opt-in for 16 MiB messages after Noise. It uses the existing Remote message envelope.

The [Codex permission snapshots](codex/permission-snapshots.json) show the permission
fields of an authorized `dsh/sessionHistory` response when the current policy is
unknown. A last confirmed value is display-only and must never select a policy.
