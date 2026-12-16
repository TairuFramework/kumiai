# @kumiai/hub-client

A typed client for `@kumiai/hub-protocol`. Wraps an `@enkaku` `Client<HubProtocol>` so each hub
procedure is a method with named parameters instead of a `request` call and a param object.

## Exports

- `HubClient` - the wrapper. `publish`, `subscribe`, `unsubscribe`, `fetchTopic`, `receive`,
  `uploadKeyPackages`, `uploadLastResortKeyPackage`, `fetchKeyPackages`, `keyPackageStatus` - one
  per hub procedure, with nothing left over. Each method takes a single named-parameters object
  rather than positional arguments. `uploadKeyPackages` takes an optional `notAfter` (seconds) so
  the hub can expire a stale batch instead of holding it against the per-DID cap forever.
- `HubClientParams`, `PublishParams` - `PublishParams.payload` is `Uint8Array`; `publish` encodes
  it to base64 before sending, so callers never handle the wire encoding themselves.
- `createHubLike`, `CreateHubLikeParams`, `CreateAuthenticatedHubLikeParams`,
  `AuthenticatedHubParams`, `DeviceHub`, `DeviceHubReceiveOptions`,
  `DeviceHubReceiveParams`, `ReconnectingDeviceHub` - a reconnecting device hub over an injected
  `createClient(signal)`, with batched acks, reconnect backoff and request pacing.
- `computeBackoff`, `ComputeBackoffParams`, `createRequestPacer`, `RequestPacer`,
  `RequestPacerParams`, `HUB_REQUEST_PACE`, `rateLimitCode` - backoff and a token-bucket request
  pacer; `HUB_REQUEST_PACE` stays under the hub's per-DID rate limit.
- `createHTTPHubClient`, `CreateHTTPHubClientParams`, `CreateHubClient`, `CreateHubClientOptions` -
  a factory building a `Client<HubProtocol>` per hub URL over HTTP, with an optional `serverID`.
- `createSenderScopedHubView`, `SenderScopedHubViewParams`, `publishWithin`,
  `createPeerScopedHubView`, `PeerScopedHubViewParams`, `createBufferedPeerHubView`,
  `BufferedPeerHubView`, `BufferedPeerHubViewParams`, `BufferedPeerHubViewError`,
  `BufferedEpochInspection` - views over a device hub that surface one peer's frames; the buffered
  view holds future-epoch frames until the `epochs` port reports that epoch, or they expire.
  `publishWithin` (and the sender-scoped view's `publishTimeoutMs`) rejects with
  `TimeoutInterruption` from `@sozai/async` when no hub accepts the send in time.
- `fetchHubInfo`, `FetchHubInfoParams`, `HubInfo` - reads a hub's `GET /info` (`did`, `protocols`)
  against the URL's origin, with an injected `fetch`, `timeoutMs` (default 5000) and `signal`.

```ts
import { HubClient } from '@kumiai/hub-client'

const hub = new HubClient({ client })
// `topicID` is opaque to this wrapper, but the hub validates it against the protocol schema: it
// must be a 43-character base64url string - the shape `@kumiai/rpc`'s topic helpers mint over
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

The HTTP transport uses `@enkaku/http-fetch` to bound each JSON response body and each SSE
event to 16 MiB by default, before JSON parsing. Set `maxResponseBytes` and `maxEventBytes`
independently to positive safe integers to change these budgets. The transport validates UTF-8,
refuses redirects by default, and rejects unreadable responses. Supply `fetch` to use a host fetch
implementation while retaining Enkaku's transport limits.

Every request result and the receive channel's final result is validated against hub-protocol;
invalid results reject the call with an exported `HubProtocolError`. Invalid receive frames error
the readable stream with the same type, rejecting pending reads so hosts can reconnect or recover.
The error carries `procedure` and validation `issues` (message and path), without retaining payload
values or the original validation error. These checks also apply to injected clients.
Topic pages contain at most `MAX_TOPIC_PAGE_SIZE` (500) messages and require boolean `gap`;
key-package results contain at most 10 packages. The server defaults an omitted topic limit to
500 and rejects larger limits through its request schema. These checks run after JSON parsing.
Methods preserve `RequestCall` and `ChannelCall` metadata and controls.
`dispose()` disposes the underlying Enkaku client in either construction form.

The injected `{ client }` form also supports trusted in-process transports. Hosts supplying an
encoded transport configure its byte limits themselves; for HTTP, use `maxResponseBytes` and
`maxEventBytes` on Enkaku's `ClientTransport`.

There is no accessor for the wrapped client. Injected clients remain accessible to their host.
Reaching it back through `HubClient` bought nothing and let a caller bypass the typed surface -
along with any authorisation or retry layered onto it later.

## Proofs and chain transport

`HubClient` accepts base64 statement strings in `PublishParams.proof`, `SubscribeParams.proof`
and `FetchTopicParams.proof`. Publish also accepts base64 `rotation`, `handover` and `delegation`.
`registerChain`, `bindChain`, `proveChain`, `chainInfo` and `controlChain` expose the chain procedures.

`createHubLike` accepts `HubProofFactory` callbacks through publish, subscribe and topic-fetch parameters.
`HubProofFactory` comes from `@kumiai/hub-tunnel` and has the signature `() => Promise<string>`.
Each callback returns a base64 proof statement. The adapter invokes it for each request attempt,
including rate-limit retries and subscription restoration after reconnecting.
A rejected proof factory rejects the direct call without sending that attempt.
The adapter retains subscription proof factories for later restoration.

Adapter publishes accept `transition: HubPublishTransition` with byte-valued `rotation` and nullable
`handover` and `delegation`. The adapter encodes these statements for the wire.
It decodes received and fetched transitions into `StoredMessage.transition`.

`fetchTopic({ subscriberDID, topicID, bound: true })` charges one request-pacer token.
An omitted `bound` charges zero tokens. `bound` is a local hint and never a wire field.
`publish({..., node?: string})` and `fetchTopic({..., node?: string})` forward caller nodes.
Bound member publication requires the node from its sealing handle, retained with exact retry
bytes. A new ID needs exact proof and liveness; accepted retries return their original receipt
after node/proof checks but before liveness. Missing member nodes or nodes on unbound,
rendezvous or rotation publishes give `InvalidStatementError`.

H is cumulative per audience/chain/DID, including dead/superseded proofs, with no ancestor or
interval grant. Binding accepts any live proved node; member/commit subscriptions need any epoch
proof. Normal fetch still requires subscription: omit node for union H or specify an exact proved
node. Hidden frames are filtered before pagination, head/oldest/gap. An unproved selector gives
`ProofRequiredError`; a selector on unbound, rendezvous or liveHead gives `InvalidPayloadError`.
Fetch and receive expose wire `node`; the adapter maps it to `StoredMessage.nodeID`, preserving
transitions and log positions. Unbound/rendezvous envelopes omit node.

`liveHead: true` requests frame-free bound commit metadata under rendezvous or epoch authority,
without subscription: empty messages, null oldest, false gap. Normal commit heads aggregate only
authorised outgoing parents; a child's acceptance is not its normal head. Rotation CAS comes from
`chain.info({chainID, nodes: [P]})`, or the authenticated delegated-parent head, never a union
fetch head or liveHead. Permanent topic/node removal maxima govern normal gap/head metadata;
mailbox cleanup creates no log gap.

`HubLikeEvent` includes `{ type: 'subscriptionFailed', topicID, error }` on the `status` event stream.
It reports failed subscription restoration, including proof-factory failures, with the original proof error or decoded hub error.

## Payloads are bytes; the client encodes them

`payload` is `Uint8Array`. The wire schema declares it `contentEncoding: 'base64'`, and
`HubClient.publish` encodes with standard Base64 (`toB64` from `@sozai/codec`) before sending -
the caller hands over raw bytes. On the read side, `receive`/`fetchTopic` still surface the wire's
base64 `payload` string; decode those with `fromB64`.

## Absent and `null` are different requests

`expectedHead` is the topic's compare-and-set. Absent means "append unconditionally"; `null` means
"only if this topic has never had an accepted log publish". Because those are genuinely different
requests, `publish` only sends the key when the caller actually set it - `'expectedHead' in params`,
not a truthiness check. A caller that spreads an options object with an undefined `expectedHead` gets
an unconditional publish, which is the intent; a caller that means the empty-topic case must pass
`null` explicitly.

A lost compare-and-set rejects with the `HeadMismatchError` wire code, which is how a caller tells it
from an unreachable hub - see `hubErrorFromCode` in `@kumiai/hub-protocol`.

## The last-resort key package is the caller's to keep alive

`uploadLastResortKeyPackage` fills a single reusable slot the hub serves without consuming, so a
drained ordinary pool can no longer strand a member. Build the package with
`createLastResortKeyPackageBundle` from `@kumiai/mls`; sending an ordinary one here means the hub
hands the same init key to two inviters.

Two obligations sit on the host, and the hub cannot enforce either - it stores opaque bytes and
reports success either way, so both fail silently:
- **Re-upload before `LAST_RESORT_LIFETIME_DAYS` (90) elapses.** The hub cannot see the expiry, so
  it goes on reporting the slot full while serving a dead package that every inviter refuses.
  Uploading once at enrolment buys 90 days, not forever.
- **Retain the bundle's `privatePackage` for as long as it may be reused.** Deleting it after a
  Welcome - as a host correctly would for an ordinary, single-use bundle - makes the member
  silently unaddable forever, the exact outage the slot exists to prevent.

## Reading a topic's log

`fetchTopic` pulls log-class frames only, and the hub gates it on the caller's **own** subscription:
the subscriber DID is the authenticated identity, never a wire field, so naming someone else does not
read their topics. Draining terminates on the `head` / `oldest` pair the result already carries -
there is no `hasMore`. A frame pushed on `receive` carries `logPosition` for the topic's log
alongside the delivery-queue `sequenceID`; advance a log cursor with the former and never the latter.

## Sharing receive with peers and tunnels

A host running a group peer and external directed tunnels shares one receive lane per DID.
Adapt this client's channel to a `LogHub` or `MailboxHub`, then wrap that adapter once with
`createSharedHub` from `@kumiai/hub-tunnel`.
Give each peer a separate `shared.createView()` and external tunnels `shared.hub`.
The wrapper handles local fan-out, topic filtering, acknowledgement ownership and consumer teardown.


Each subscribe creates a local retain with its proof options and optional `ownerSignal`.
Subscribe and reconnect use the most recent live retain's proof factory. Aborting an owner
signal removes its retains locally without sending a wire unsubscribe. Topics with no live
owners stop resubscribing. Retains without a signal last for the adapter lifetime.
Explicit `unsubscribe` accepts the same optional `ownerSignal` to release that owner’s retain.
Without a signal it releases an unsignalled retain, or decrements the aggregate count while
preserving signalled registrations for reconnect. Conflicting chain guards are rejected.

## Recovering from access denial

`createHubLike` accepts `onAccessDenied?: () => Promise<boolean>`.
The handler runs before the adapter tears down the refused connection.
The handler must not await calls on the same adapter, such as `publish()` or `retryNow()`, because those calls wait for the handler.
Return `true` only after repairing credentials or checking the new DID used by `createClient` or `authenticatedHub.getHubDID`.
The adapter then reconnects through its normal backoff, retaining topics, subscription options, proof factories and open receive subscriptions.
Repeated denials retain the growing backoff until the usual successful-connection or received-message reset.

While the handler waits, callers follow the usual reconnect behaviour.
The adapter queues acknowledgements and subscription changes, and honours unsubscriptions.
`retryNow()` called during the handler waits for the next attempt without starting another connection during the handler.
A call waiting before an attempt returns `false` if that attempt is denied, even when the handler repairs access.
Each call waits for at most one further attempt and reports that attempt's result.
Disposal completes independently of the handler, and ignores its eventual result.
Concurrent denials share one handler decision. Denials from replaced connections are ignored.
Unacknowledged deliveries follow the ordinary reconnect behaviour.

Returning `false`, returning `undefined` at runtime, throwing, or omitting the handler makes the denial terminal.
Terminal denial closes receive subscriptions and emits `{ type: 'disconnected', error }` with the original denial.
Recovery emits `{ type: 'disconnected' }`, followed by `reconnecting` and `connected` as connection attempts progress.
The caller whose open failed still receives the original denial. Later calls can succeed after recovery.

This changes the handler return type from `Promise<void>` to `Promise<boolean>`.

## Authenticated chain capability

Pass `authenticatedHub` instead of `createClient` to expose `adapter.chain`:

```ts
const adapter = createHubLike({
  runtime,
  localDID: identity.id,
  authenticatedHub: {
    identity,
    getHubDID: () => pinnedHubDID,
    createTransport: (signal) => transportForConnection(signal),
    requestTimeoutMs: 30_000,
  },
  onAccessDenied: repairHubConnection,
})
```

The identity must be a resolved `SigningIdentity`. The adapter builds a client per connection,
embeds the requester's long-form DID and verifies every request reply against the configured pin.
`getHubDID()` is read once before transport creation. Keep a did:peer:4 long form in the pin so
Enkaku can resolve its signing key; `chain.audience` always exposes the normalised short form.
The capability exists before opening, so a creator can call `register` before subscribing.
Legacy `createClient` adapters have no chain capability.

`register`, `bind`, `prove`, `info` and `control` use the shared request pacer and hub error mapping.
Keys, statements, proofs, genesis and handovers are `Uint8Array`; the adapter converts wire base64.
`info` preserves nullable controller keys and optional node status queries.
A request interrupted by replacement or disposal can reject with the connection-replaced error, a transport error or an abort error.
The connection check also applies after reply settlement. An interrupted request is never replayed onto another connection.
Denied chain calls reject to their caller without invoking the repair handler.

`audience` follows the connection being opened or in use. Before opening, it reads the configured pin.
After a drop, it retains the last connection's DID until another connection starts.
After approving a DID change, wait for the `connected` event before signing prove bytes. An earlier proof names the old hub, and the new hub refuses it.
Sign prove bytes for that audience. Success means the pinned hub accepted those bytes; a different
hub refuses proofs addressed to an earlier audience. Publish, subscribe and fetch proof factories
run at dispatch and replay, so they can read the current audience and refresh their timestamps.
A proof factory must not await another call on the same adapter while replay opens the connection.

A DID change since the last connection with a verified reply closes the adapter with `HubIdentityChangedError`, unless the host approved recovery.
Returning `true` from `onAccessDenied` approves whatever DID `getHubDID` returns until a connection verifies a reply.
Hosts must check the new DID themselves before returning `true`.
Only a connection with `client.verifiedServerID` moves the identity baseline and consumes an approval granted before that connection.
An approval granted after that connection's denial survives. Failed and unverified candidates preserve the baseline and approval.
Long and short forms of the same did:peer:4 compare as one identity.
Approval accepts a new audience, without asserting continuity of its stored chain state.

Local `ServerAuthenticationError` EK13 is an access denial. EK11, EK12 and EK14 are connection
failures and retained subscriptions retry with backoff. A direct subscribe rejects its original
authentication error even while receive remains open. Its topic is retained and retried on reconnect or `retryNow()`.
Call `unsubscribe` to drop the retained topic, but only when no other subscriber on the adapter holds it.
A rejected subscribe is not counted, so that call would release the other subscription.
These authentication-error rules also apply to hosts supplying their own `createClient` with `verifyReply` enabled.
A remote `RequestError` with an EK13 code
does not count as local authentication evidence.

The receive channel is unverified - MLS and chain transition checks authenticate its content.
An unsigned refusal on that channel can still close the adapter or invoke `onAccessDenied`.
That refusal cannot authenticate a new DID. The host must check the DID before approving recovery.
Requests containing proofs are sent before the first reply authenticates the hub. A wrong endpoint
can learn participation information or relay a request to the pinned hub; reply verification
provides no confidentiality or prevention of that first execution.

Both `HubClient` HTTP parameters and `createHTTPHubClient` accept Enkaku's `verifyReply` selector,
disabled by default. Use `isVerifiableHubProcedure` from `@kumiai/hub-protocol` to select requests
without selecting the receive channel. The server must enable `signReply` separately.

## Delivery and storage limits

Held, unproved rows remain in storage until explicit acknowledgement, unsubscribe cleanup,
trim/depth or retention deletion removes them; later proof releases only surviving rows. They use
no receive credit or buffer while held. Receipts are per DID, so one same-DID device's explicit
mailbox acknowledgement affects the others. Mailboxes guarantee live completion or expiry:
passing the sealing epoch can lose a message even on one device. A future-node frame already
transmitted may return on reconnect; duplicate proof need not resend it on the same channel.
No mailbox drain barrier is supplied.

Default log depth is 1,000 per topic and maximum requested retention is 30 days, configurable.
Depth does not bound mailboxes or recipient bytes. Purge uses max(requested age, store default,
subscriber retention); `createHub` defaults hourly with a seven-day age floor and can disable it.
SQL's default 90-day idle subscription reaper stops new fan-out but leaves queued rows deliverable
under proof without re-subscription until payload expiry; memory has no reaper. A subscribed frame
can create one delivery row per recipient DID; a mailbox payload remains while any row remains.
There is no hard recipient row/byte quota. Without timely purge, finite retention and bounded
inputs there is no finite storage bound. Quotas and proof-age subscription policy are separate work.

Authenticated `hub/v1/info` accepts `{}` and returns `{ storeID: string }`.
`HubClient.info()` validates this response. Hub and mailbox views may expose
`info()` and shared views forward it. This is separate from unauthenticated
HTTP DID/protocol discovery. Info requires an authenticated caller and consumes
the per-DID rate limit. Each server start reads and caches the store ID once.

The SQL `hub_meta` identity survives reopen. A memory store generates a new ID
for each construction. IDs support equality and linkability only: cloning or
restoring an ID does not certify unchanged data. Restart the hub when replacing
or recreating its database so old connections and queued work are dropped.


Checked connections accept an immutable `hubStoreID` expectation. The adapter authenticates
`hub/v1/info` on each new connection before receiving, acknowledging, replaying subscriptions,
or dispatching requests and proof factories. Work prepared for a replaced connection cannot
authorise its replacement. Construction can happen offline. `connectionGate.ready()` opens
and checks the current connection, and `connectionGate.drained()` waits for started identity,
pacing, proof and replay work. A store mismatch raises `HubStoreChangedError` and permanently
closes the adapter. Create a new adapter to use a different store.

Shared and scoped views preserve `info` and the same `connectionGate`, including mailbox-only
views and hubs without lifecycle events. Omitted view expectations inherit the underlying
gate. An explicit `hubStoreID` must match that gate at construction. Conflicting or ungated
expectations reject before topic use. Views never change the underlying expectation.


## Host source ownership and handoff

Start deployments with fresh hub, anchor and cursor stores. There is no legacy reader or
migration service. The host durably associates each group's stores with its log before peer
construction and before the first source-dependent normal or recovery journal write. A
`logSource` is a non-empty string of at most 128 printable ASCII characters, compared only
for equality. For a new hub association, call authenticated `HubClient.info()` directly and
persist the association with `logSource: "hub:<storeID>"` and `hubStoreID: storeID`. Obtain loopback IDs from the
durable log owner and persist `loopback:<id>` for that log. Endpoint URLs, server DIDs and
absence of cursors cannot establish ownership.

On restart, use the saved association, including when either journal exists without a cursor
or the hub was reset while stopped. Fresh `info()` must never overwrite that association.
Resolve uncertain metadata writes by inspecting durable storage before allowing construction
or journal writes. Construct adapters and peers from saved expectations without awaiting
adapter readiness: offline construction is supported. Supply the same `hubStoreID` to the
adapter and its views. The checked connection gates first use and every reconnect. Conflicting
view expectations fail before topic use. Omitting `hubStoreID` leaves change detection to the
host. Keep the live log, source and adapter expectation immutable.

An unanchored source switch requires idempotent settlement and durable clearance of the
normal `CommitJournal` against its original log. Disposal and `drained()` follow. Durable
cleanup then removes the recovery record and abandoned positions while preserving
owed-entry intent. Disposal and
drain alone do not establish journal clearance. An accepted journal's `acceptedAs` and an
unaccepted journal's exact signed commit and `expectedHead` belong only to the original log.
If that log is unavailable, reset or uncleared, retain the journal and original ownership and
block replacement construction. Retain original ownership metadata through uncertain cleanup
or reassignment writes until durable inspection resolves the outcome. Reassign ownership
only after every obligation completes. Then use the new source namespace with empty pending
stores and no copied commit or app coverage, so initial fetches omit `after`. Anchored source
reassignment is unsupported. Own a group with one peer and complete disposal and drain before
handover. Shared hubs remain host-owned.

Restart the hub whenever replacing or recreating its database. Drop existing connections and
invalidate queued work before serving the new log. Continuously connected replacement is
unsupported. Each server start reads and caches `storeID()` once. SQL `hub_meta` identity
survives reopen. Memory identity lasts one store construction. IDs provide equality and
linkability only: cloning or restoring an ID does not certify unchanged data.
