# Mobile read contract v1

The Worker owns this contract. `src/contracts.ts` remains the upload allowlist;
`src/read-contracts.ts` derives read schemas from it and adds receipt metadata and
the server-generated issue message. These schemas support documentation and
consumer checks; they do not change the deployed handlers or publisher protocol.

- [`read-v1.schema.json`](read-v1.schema.json): JSON Schema for workspace discovery,
  paginated reads, and errors. Its top-level union represents separate response
  shapes, not one response containing all of them.
- [`fixtures/read-v1.json`](fixtures/read-v1.json): synthetic workspace states and
  requests/responses covering all twelve published record kinds, pagination,
  empty results, and representative errors.
- [`fixtures/quota-status-v1.json`](fixtures/quota-status-v1.json): domain examples
  checked by the desktop's actual Rust status and timezone functions. Optional
  fixture inputs `resetReachedAt` and `usageIsStale` default to null and false;
  these defaults are fixture shorthand, not changes to the quota wire schema.
- [`../../docs/mobile-read-api-v1.md`](../../docs/mobile-read-api-v1.md): endpoints,
  consistency, errors, freshness, and quota semantics.

Run from the desktop repository:

```powershell
npm run cloud:contract:export
npm run cloud:contract:check
npm run cloud:typecheck
npm run test:cloud
cargo test --manifest-path src-tauri/Cargo.toml mobile_quota_contract_fixtures_match_desktop_domain --lib
```

The exporter uses [Zod's JSON Schema conversion](https://zod.dev/json-schema).
Do not hand-edit its output. The cloud tests verify generation drift, allowlist
compatibility, and the actual authenticated snapshot/read pipeline using disposable
local D1. Firebase signature verification has separate real-signature tests.

The mobile repository pins the two fixture files under `test/contracts/fixtures`.
When the contract changes, refresh those copies from this directory, run its Dart
decoding tests, and run `dart run tool/check_contract_sync.dart ../devventory`.
The mobile tests remain runnable without a sibling checkout. The decoding tests
are an interoperability baseline; feature DTO and repository tests are added with
their implementation phases.

Keep breaking wire changes versioned. Additive changes require coordinated schema,
fixture, and consumer updates; do not silently add private fields. Production
acceptance and deployment are recorded separately from synthetic contract tests.

# Remote control contract v1

[`src/remote-contracts.ts`](../src/remote-contracts.ts) owns the remote shutdown
messages and the exact text that is signed. The design and its reasons are in
[`../../docs/remote-shutdown-design.md`](../../docs/remote-shutdown-design.md).

[`fixtures/remote-v1.json`](fixtures/remote-v1.json) holds synthetic requests and
pairings with `signedText`, `proofText`, and whether each is `valid`. The Worker,
desktop, and phone must all agree with it. It proves signatures and proofs only.
Expiry, clock, and repeated-request checks are tested in each part.

**Encoding**

- IDs are lowercase UUIDs. Times are Unix seconds.
- `publicKey` is the 65-byte uncompressed P-256 point in unpadded base64url.
- `signature` is an ASN.1 DER ECDSA signature with SHA-256 in unpadded base64url.
- `proof` is a lowercase hex HMAC-SHA-256, keyed by the 32-byte QR secret.
- Signed and proof texts are UTF-8 with one line feed between values.
- The QR code holds `devventory-pair:1:<deviceId>:<pairingId>:<secret>`, with the
  secret in unpadded base64url. The fixture has a synthetic `pairingCode`. The phone
  must never send, log, or store the secret.

**WebSocket messages**

| Sent by | Message                                                                     |
| ------- | --------------------------------------------------------------------------- |
| Worker  | `{ type: "pairing", pairingId, phone }`                                     |
| Worker  | `{ type: "request", request }`                                              |
| Worker  | `{ type: "cancel", requestId }`                                             |
| Worker  | `{ type: "ack", requestId, state }` or `{ type: "error", code }`            |
| Laptop  | `{ type: "state", requestId, state, testMode, reason?, millisecondsLeft? }` |

The same pairing or request can arrive again after reconnecting. Reports move only
from `waiting` to `countdown`, `expired`, or `rejected`; from `countdown` to
`cancelled` or `shutting_down`; and from `shutting_down` to `blocked`. A laptop
sends `millisecondsLeft` only with `countdown`, and only if it understands `cancel`.
The reason `locked` comes only with `blocked`, because Windows refuses a normal
shutdown of a locked laptop. Every other reason comes only with `rejected`.
Close code 4000 means a newer connection replaced this one, and 4001 means its
sign-in expired.

**Reading a request** returns `state`, `reason`, `testMode`, `expiresAt`,
`laptopConnected`, `active`, `canCancel`, and `millisecondsLeft` (null unless a
countdown is running and its laptop sent it). When `active` is false, stop checking. A
`countdown` or `shutting_down` that is no longer active means the laptop stopped
reporting. `laptopConnected` can stay true for a while after a laptop suddenly
loses its network.

**Checking the connection:** `GET /v1/remote/phones/:phoneId` from the phone answers
`{ protocolVersion: 1, phoneId, laptopConnected }`. It only reads: it creates no
request and sends the laptop nothing. `laptopConnected` means that Devventory on the
computer has a live connection, not that the computer is on. It is false when the
computer is on but Devventory is closed, signed out, or has remote shutdown turned
off. It can stay true for a while after sudden network loss, sleep, or a power cut. A
phone that is unknown or was removed gets `403 PHONE_NOT_PAIRED`.

**Cancelling:** `POST /v1/remote/requests/:id/cancel` from the phone, with an empty
JSON body, answers like reading the request. It is not signed, because it can only
keep the laptop on. Repeating it, or sending it too late, is harmless. Offer it only
while `canCancel` is true. The state stays `countdown` until the laptop reports
`cancelled`, except that a request the laptop never got is cancelled at once.

| Error                                  | Meaning                                       |
| -------------------------------------- | --------------------------------------------- |
| `403 DEVICE_REQUIRED`                  | A laptop route without the current credential |
| `403 DEVICE_REVOKED`                   | The laptop was replaced during the request    |
| `403 PHONE_NOT_PAIRED`                 | Pair the phone again                          |
| `404 PAIRING_NOT_FOUND`                | Unknown, or replaced by a newer QR code       |
| `404 REQUEST_NOT_FOUND`                | Unknown, or deleted after a day               |
| `409 LAPTOP_REQUIRED`                  | No laptop is registered to the account        |
| `409 LAPTOP_REPLACED`                  | Signed for a different laptop                 |
| `409 PAIRING_USED`, `PAIRING_CONFLICT` | The QR code was already used or answered      |
| `409 PHONE_LIMIT`                      | Five phones are already paired                |
| `409 REQUEST_ACTIVE`                   | Another request is in progress                |
| `409 REQUEST_CONFLICT`                 | The request ID was reused with other contents |
| `410 PAIRING_EXPIRED`                  | Show a new QR code                            |
| `422 CLOCK_SKEW`                       | Check the phone's clock                       |
| `426 WEBSOCKET_REQUIRED`               | The connect route needs a WebSocket upgrade   |
