# @kumiai/hub-client

A typed client for `@kumiai/hub-protocol`. Wraps an `@enkaku` `Client<HubProtocol>` so each hub
procedure is a method with named parameters instead of a `request` call and a param object.

## Exports

- `HubClient` — the wrapper. `publish`, `subscribe`, `unsubscribe`, `fetchTopic`, `receive`,
  `uploadKeyPackages`, `uploadLastResortKeyPackage`, `fetchKeyPackages`, `keyPackageStatus` — one
  per hub procedure, with nothing left over. Each method takes a single named-parameters object
  rather than positional arguments. `uploadKeyPackages` takes an optional `notAfter` (seconds) so
  the hub can expire a stale batch instead of holding it against the per-DID cap forever.
- `HubClientParams`, `PublishParams` — `PublishParams.payload` is `Uint8Array`; `publish` encodes
  it to base64 before sending, so callers never handle the wire encoding themselves.

```ts
import { HubClient } from '@kumiai/hub-client'

const hub = new HubClient({ client })
// `topicID` is opaque to this wrapper, but the hub validates it against the protocol schema: it
// must be a 43-character base64url string — the shape `@kumiai/rpc`'s topic helpers mint over
// `@kumiai/broadcast`'s `deriveTopicID`. A readable literal like 'topic:abc' is rejected at the
// server with EK08 ("Invalid protocol message").
await hub.subscribe({ topicID, retention: 86400 })
await hub.publish({ topicID, payload: bytes, retain: 'log' })
```

Construct with an HTTP URL for bounded response decoding:

```ts
const hub = new HubClient({ url, identity, serverID })
try {
  const page = await hub.fetchTopic({ topicID, limit: 500 })
} finally {
  await hub.dispose()
}
```

The hub RPC endpoint must not redirect. `createHubFetch` defaults URL requests to `redirect: 'error'`.
An explicit `RequestInit.redirect` takes precedence. Otherwise, a supplied `Request` retains its `redirect` policy, including its default `follow`.
Callers overriding the policy accept redirect handling by their fetch implementation.
Opaque, opaque-redirect, error-type and status-zero responses reject with the exported `HubResponseError` before body wrapping.
Readable responses preserve status, status text and headers, with a bounded body.
The constructed response has native `url: ''`, `redirected: false` and `type: 'default'` metadata.
HubClient and Enkaku use the configured endpoint URL and do not read those response fields.

The HTTP reader counts UTF-8 bytes before decoding each chunk.
The same bounds apply per SSE event, including replies delivered through an open receive stream.
It refuses JSON bodies and SSE events above 16 MiB by default.
Set `maxResponseBytes` to a positive safe integer for a different byte budget.
It counts collection entries and nesting before JSON parsing, refusing collections above 500 entries or nesting above 16 containers.
Refusal cancels the remaining body and rejects the pending call.
Content-Length can reject a body early, but absent or understated headers never bypass the streamed byte count.
For large frames, request smaller pages or set an explicit byte budget.

The injected `{ client }` form bypasses automatic wire protection.
Callers supplying encoded transports must bound bytes and collection lengths before decoding.
For HTTP, apply `createHubFetch` at the Enkaku client's decoder boundary:

```ts
import { ClientTransport } from '@enkaku/http-fetch'
import { createHubFetch } from '@kumiai/hub-client'

const transport = new ClientTransport({ url, fetch: createHubFetch({ fetch: hostFetch }) })
```

The injected `{ client }` form also supports trusted in-process transports.
The injected-client API remains accepted without transport branding or migration.
`fetchTopic` additionally refuses decoded pages above 500 messages on every transport.
The decoded 500-message check cannot provide this protection.
Methods retain their `RequestCall` metadata, or return a `ChannelCall` for `receive`.
`dispose()` disposes the underlying Enkaku client in either construction form.

There is no accessor for the wrapped client. Injected clients remain accessible to their host.
Reaching it back through `HubClient` bought nothing and let a caller bypass the typed surface —
along with any authorization or retry layered onto it later.

## Payloads are bytes; the client encodes them

`payload` is `Uint8Array`. The wire schema declares it `contentEncoding: 'base64'`, and
`HubClient.publish` encodes with standard Base64 (`toB64` from `@sozai/codec`) before sending —
the caller hands over raw bytes. On the read side, `receive`/`fetchTopic` still surface the wire's
base64 `payload` string; decode those with `fromB64`.

## Absent and `null` are different requests

`expectedHead` is the topic's compare-and-set. Absent means "append unconditionally"; `null` means
"only if this topic has never had an accepted log publish". Because those are genuinely different
requests, `publish` only sends the key when the caller actually set it — `'expectedHead' in params`,
not a truthiness check. A caller that spreads an options object with an undefined `expectedHead` gets
an unconditional publish, which is the intent; a caller that means the empty-topic case must pass
`null` explicitly.

A lost compare-and-set rejects with the `HeadMismatchError` wire code, which is how a caller tells it
from an unreachable hub — see `hubErrorFromCode` in `@kumiai/hub-protocol`.

## The last-resort key package is the caller's to keep alive

`uploadLastResortKeyPackage` fills a single reusable slot the hub serves without consuming, so a
drained ordinary pool can no longer strand a member. Build the package with
`createLastResortKeyPackageBundle` from `@kumiai/mls`; sending an ordinary one here means the hub
hands the same init key to two inviters.

Two obligations sit on the host, and the hub cannot enforce either — it stores opaque bytes and
reports success either way, so both fail silently:
- **Re-upload before `LAST_RESORT_LIFETIME_DAYS` (90) elapses.** The hub cannot see the expiry, so
  it goes on reporting the slot full while serving a dead package that every inviter refuses.
  Uploading once at enrolment buys 90 days, not forever.
- **Retain the bundle's `privatePackage` for as long as it may be reused.** Deleting it after a
  Welcome — as a host correctly would for an ordinary, single-use bundle — makes the member
  silently unaddable forever, the exact outage the slot exists to prevent.

## Reading a topic's log

`fetchTopic` pulls log-class frames only, and the hub gates it on the caller's **own** subscription:
the subscriber DID is the authenticated identity, never a wire field, so naming someone else does not
read their topics. Draining terminates on the `head` / `oldest` pair the result already carries —
there is no `hasMore`. A frame pushed on `receive` carries `logPosition` for the topic's log
alongside the delivery-queue `sequenceID`; advance a log cursor with the former and never the latter.
