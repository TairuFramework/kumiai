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
- `checkHubCall`, `checkHubReceive` - check the result and the received messages of a call made through a
  plain `Client<HubProtocol>` against `hubProtocol`. A value that does not match rejects with
  `HubProtocolError`. `HubClient` and `createHubLike` already use them.
- `computeBackoff`, `ComputeBackoffParams`, `createRequestPacer`, `RequestPacer`,
  `RequestPacerParams`, `HUB_REQUEST_PACE`, `isRateLimited` - backoff and a token-bucket request
  pacer; `HUB_REQUEST_PACE` stays under the hub's per-DID rate limit.
- `createHTTPHubClient`, `CreateHTTPHubClientParams`, `CreateHubClient`, `CreateHubClientOptions` -
  a factory building a `Client<HubProtocol>` per hub URL over HTTP, with an optional `serverID`.
  Factory parameters accept `crypto?: CryptoProvider` from `@kokuin/crypto` for request signing
  and reply verification. Per-dial options can override `serverID` and `crypto`; omitted options
  use the factory's values.
- `createSenderScopedHubView`, `SenderScopedHubViewParams`, `publishWithin`,
  `createPeerScopedHubView`, `PeerScopedHubViewParams`, `createBufferedPeerHubView`,
  `BufferedPeerHubView`, `BufferedPeerHubViewParams`, `BufferedPeerHubViewError`,
  `BufferedEpochInspection` - views over a device hub that surface one peer's frames; the buffered
  view holds future-epoch frames until the `epochs` port reports that epoch, or they expire.
  `publishWithin` (and the sender-scoped view's `publishTimeoutMs`) rejects with
  `TimeoutInterruption` from `@sozai/async` when no hub accepts the send in time.
- `fetchHubInfo`, `FetchHubInfoParams`, `HubInfo` - reads a hub's `GET /info` (`did`, `protocols`)
  against the URL's origin, with an injected `fetch`, `timeoutMs` (default 5000) and `signal`. A request
  that fails rejects with `KM08 HUB_UNREACHABLE` (`HubClientErrors`) and the original error as `cause`.
  A server error, 408 or 429 rejects with `KM08 HUB_INFO_UNAVAILABLE`, and any other unusable answer with
  `KM02 HUB_INFO_INVALID`.

```ts
import { HubClient } from '@kumiai/hub-client'

const hub = new HubClient({ client })
// `topicID` is opaque to this wrapper, but the hub validates it against the protocol schema: it
// must be a 43-character base64url string - the shape `@kumiai/rpc`'s topic helpers mint over
// `@kumiai/broadcast`'s `deriveTopicID`. A readable literal like 'topic:abc' is rejected at the
// server with EK02 INVALID_MESSAGE ("Invalid protocol message").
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
values or the original validation error. Its reason is `HUB_REPLY_INVALID` with category
`outcomeUnknown`: the hub may have carried out a call whose result is refused. These checks also apply to injected clients.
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
rendezvous or rotation publishes give `INVALID_STATEMENT`.

H is cumulative per audience/chain/DID, including dead/superseded proofs, with no ancestor or
interval grant. Binding accepts any live proved node; member/commit subscriptions need any epoch
proof. Normal fetch still requires subscription: omit node for union H or specify an exact proved
node. Hidden frames are filtered before pagination, head/oldest/gap. An unproved selector gives
`PROOF_REQUIRED`; a selector on unbound, rendezvous or liveHead gives `INVALID_PAYLOAD`.
Fetch and receive expose wire `node`; the adapter maps it to `StoredMessage.nodeID`, preserving
transitions and log positions. Unbound/rendezvous envelopes omit node.

`liveHead: true` requests frame-free bound commit metadata under rendezvous or epoch authority,
without subscription: empty messages, null oldest, false gap. Normal commit heads aggregate only
authorised outgoing parents; a child's acceptance is not its normal head. Rotation CAS comes from
`chain.info({chainID, nodes: [P]})`, or the authenticated delegated-parent head, never a union
fetch head or liveHead. Permanent topic/node removal maxima govern normal gap/head metadata;
mailbox cleanup creates no log gap.

`HubLikeEvent` includes `{ type: 'subscriptionFailed', topicID, error }` on the `status` event stream.
It reports failed subscription restoration, including proof-factory failures, with the original proof error or original hub error.

`TOPIC_DENIED` is permanent for that topic only. The adapter drops the topic, does not retry it and stays connected.
On first subscribe the call rejects and no event is emitted. Subscribe again to try later.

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

A lost compare-and-set rejects with `KM06 HEAD_MISMATCH`. Check it with
`HubErrors.isDirect(error, 'HEAD_MISMATCH')` from `@kumiai/hub-protocol`.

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

Give each device its own DID, and create one adapter per DID and hub URL in each process. The hub
keeps one receive connection per DID, so two adapters evict each other and keep reconnecting.

A host running a group peer and external directed tunnels shares one receive lane per DID.
Adapt this client's channel to a `LogHub` or `MailboxHub`, then wrap that adapter once with
`createSharedHub` from `@kumiai/hub-tunnel`.
Give each peer a separate `shared.createView()` and external tunnels `shared.hub`.
The wrapper handles local fan-out, topic filtering, acknowledgement ownership and consumer teardown.


Each subscribe creates a local retain with its proof options and optional `ownerSignal`.
Subscribe and reconnect use the most recent live retain's proof factory. Aborting an owner signal
releases its retains locally, without a wire unsubscribe; topics with no live owner stop
resubscribing. Unsignalled retains last for the adapter lifetime. `unsubscribe` takes the same
optional `ownerSignal`. Without one it releases an unsignalled retain or decrements the aggregate
count, keeping signalled registrations. Conflicting chain guards are rejected.

A `subscribe` made while the adapter is reconnecting resolves once the topic is queued, before the hub
has the subscription. The hub does not store `mailbox` messages published to a new topic in that
window for this DID. A later `publish` or `fetchTopic` on the same adapter waits for the reconnect,
which sends queued subscriptions first. Await one before telling another peer to publish.

## Requests that time out

Set `requestTimeoutMs` in `authenticatedHub`, or on the client that `createClient` returns, to limit how long a request waits for its answer.
Without it a request waits until the hub answers or the connection ends.

A timeout is not an answer from the hub, so `isHubReply` returns `false` for it.
If no subscribe gets an answer while the adapter opens a connection, and at least one timed out, the opening fails and the adapter reconnects with backoff. An error reply from the hub does count as an answer.

A `subscribe()` that times out while the connection stays open rejects with `REQUEST_TIMEOUT`. What happens next depends on its owner:

- Without an `ownerSignal` the topic stays armed. The adapter sends the subscribe again on the same connection, with backoff. `retryNow()` sends it at once.
  The retries stop when the hub accepts the subscribe or refuses it permanently, when the proof factory fails, when `unsubscribe` drops the topic, or when the connection ends. A temporary refusal does not stop them.
- With an `ownerSignal` the call releases its retain, and the owner decides whether to subscribe again. A group peer from `@kumiai/rpc` does so itself.

A subscription that already had an answer keeps its retain in both cases, so the adapter also retries it when it times out during a reconnect.
The adapter waits for at most one subscribe request per topic at a time. A call for a topic with an open retry waits for that retry first.
This holds on the client only: the hub may still be working on a request that timed out.

## Recognising failures

Remote hub refusals remain Enkaku `RequestError` instances with a `KM` code and a reason in
`data.reason`. Use `getHubErrorReason(error)` from `@kumiai/hub-protocol` to identify a refusal.
`isRateLimited(error)` searches the cause chain for `RATE_LIMITED` and stops at the first coded error.
Paced requests retry only when the failure itself has that reason.
Quota errors and handler limits do not trigger this retry.

## Recovering from access denial

`isAccessDenied` recognises `ACCESS_DENIED`, `AUTHORIZATION_DENIED` and `TOKEN_EXPIRED`, plus
a locally detected reply identity mismatch. Only custom clients that set `exp` on their messages
can trigger `TOKEN_EXPIRED`. Neither the Enkaku client nor the hub client sets it.

If a proxy returns HTTP 401 or 403, a direct `subscribe()` rejects immediately with the original
`RequestError` (`HTTP_UNAUTHENTICATED` or `HTTP_DENIED`). An unowned topic stays armed for
`retryNow()` or the next connection. A call with an `ownerSignal` releases its retain.
If every subscribe gets a proxy 401 or 403 during recovery, the adapter reconnects with
backoff and keeps the topics. With `verifyReply`, these unsigned responses arrive as
`REPLY_UNSIGNED`. None of these failures triggers `onAccessDenied`.

`createHubLike` accepts `onAccessDenied?: (denial: { refusedDID?: string }) => Promise<boolean>`.
With `authenticatedHub`, `refusedDID` is always set: the hub DID that the refused connection was made with. With
`createClient` it is absent.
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
    resolveHubDID: (signal) => discoverHubDID(signal),
    crypto,
    createTransport: (signal) => transportForConnection(signal),
    requestTimeoutMs: 30_000,
  },
  onAccessDenied: repairHubConnection,
})
```

The identity must be a resolved `SigningIdentity`. The adapter builds a client per connection,
embeds the requester's long-form DID and verifies every request reply against the configured pin.
`getHubDID()` returns the currently known DID, or `undefined`.
Optional `resolveHubDID(signal)` runs once per connection attempt, before transport creation.
Its result pins reply verification for that connection. Lookup failures follow reconnect backoff.
Disposal aborts the lookup signal and prevents transport creation.
Without a resolver, an undefined DID fails the connection attempt.
Optional `crypto` supplies the client's `CryptoProvider` for signing and verification. Keep a did:peer:4 long form in the pin so
Enkaku can resolve its signing key; `chain.audience` always exposes the normalised short form.
The capability exists before opening, so a creator can call `register` before subscribing.
Legacy `createClient` adapters have no chain capability.

`register`, `bind`, `prove`, `info` and `control` use the shared request pacer and hub error mapping.
Keys, statements, proofs, genesis and handovers are `Uint8Array`; the adapter converts wire base64.
`info` preserves nullable controller keys and optional node status queries.
A request interrupted by replacement or disposal can reject with the connection-replaced error, a transport error or an abort error.
The connection check also applies after reply settlement. An interrupted request is never replayed onto another connection.
Denied chain calls reject to their caller without invoking the repair handler.

`audience` follows the connection being opened or in use. Before opening, it reads the configured pin, returning an empty string when unknown.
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

Reply authentication failures share `EK09`.
A local `ServerAuthenticationError` with `REPLY_IDENTITY_MISMATCH` counts as
access denial. For `REPLY_UNSIGNED`, `REPLY_INVALID_SIGNATURE` and
`REPLY_UNBOUND`, retained subscriptions retry with backoff. A direct subscribe rejects its original
authentication error even while receive remains open. Its topic is retained and retried on reconnect or `retryNow()`.
Call `unsubscribe` to drop the retained topic, but only when no other subscriber on the adapter holds it.
A rejected subscribe is not counted, so that call would release the other subscription.
These authentication-error rules also apply to hosts supplying their own `createClient` with `verifyReply` enabled.
A remote `RequestError` with the same `REPLY_IDENTITY_MISMATCH` reason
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

See the [hub server README](../hub-server/README.md#delivery-and-storage-limits).

## Store identity

`HubClient.info()` calls authenticated `hub/v1/info` and validates `{ storeID: string }`. It needs
an authenticated caller and consumes the per-DID rate limit. Hub and mailbox views may expose
`info()`; shared views forward it.

Pass an immutable `hubStoreID` expectation to check connections. On each new connection the
adapter verifies `hub/v1/info` before receiving, acknowledging, replaying subscriptions or
dispatching requests and proof factories. Work prepared for a replaced connection never
authorises its replacement. Construction works offline.

- `connectionGate.ready()` opens and checks the current connection. `connectionGate.drained()`
  waits for started identity, pacing, proof and replay work.
- A mismatch raises `HubStoreChangedError` (`KM06 HUB_STORE_CHANGED` in `HubClientErrors`) and closes the adapter permanently. Use a new adapter
  for a different store.
- Shared and scoped views, including mailbox-only views, share the underlying `info` and
  `connectionGate`. An omitted view `hubStoreID` inherits it. An explicit one must match, or the
  view rejects before topic use.

Hosts choose and persist the expectation as described in
[host source ownership](../rpc/README.md#host-source-ownership-and-handoff).

Authenticated adapters can supply `authenticatedHub.candidates(signal)` and `onCandidate(address)` to try several addresses in order.
Before trust, each address receives this device's DID and one signed `hub/v1/info` request.
Only the chosen connection receives subscriptions or group traffic.
Discovery has five seconds. Each candidate initially has three seconds for transport, authenticated information and the pinned store check.
A timed-out round doubles the candidate limit, up to twelve seconds. Success or `reconnect()` resets it to three seconds.

If none succeeds, a verified store change is terminal, followed in precedence by authenticated access denial, identity mismatch and generic failure.
Access denial invokes `onAccessDenied` with that address and becomes terminal unless recovery is approved.
Identity mismatches invoke the handler with the first mismatching address. If every candidate proved another identity, a refusal is terminal.
Otherwise the adapter retries with backoff, and does not ask about that address again until it has connected or `reconnect()` is called.
Unreachable addresses and other verification failures provide no identity evidence.
Generic failures retain all candidate errors in an `AggregateError` cause.

`reconnect()` replaces the connection within the adapter and resolves with the first attempt's result.
Overlapping calls share a replacement. Topics, receive iterators and unsent acknowledgements survive, and subscriptions replay before readiness.
Interrupted calls reject without automatic publication replay. A rejected publish may still have reached the hub.
Calls after disposal or a terminal failure reject.
A reconnect during dialling cancels that attempt and starts again immediately. During backoff it wakes the loop.
Openings started or taken over by `reconnect()` have thirty seconds overall. A pending `onAccessDenied` decision finishes first, without a limit.
Old clients close in the background. Adapter disposal waits at most five seconds for their closes and logs a timeout.
