# @kumiai/hub-server

The hub server: `@kumiai/hub-protocol`'s procedure handlers wired to an `@enkaku` server, a live
client registry for push fan-out, and an in-memory `HubStore` for development and tests.

## Exports

- `createHub({ transport, store, identity, ... })` -- handlers, registry, access rules, rate limits and an optional scheduled purge.
  Returns `{ registry, server, dispose }`.
- `createHandlers({ registry, store, serverDID, ... })` - the handlers alone, for a host assembling its own
  server.
- `createMemoryStore({ maxDepth?, retention?, tombstoneRetention? })` - an in-memory `HubStore`. For testing and
  development. It also runs the `@kumiai/hub-conformance` suites in this repo.
- `HubClientRegistry` — the live-connection table.
- `createRateLimiter`, `DEFAULT_RATE_LIMITS`, `DEFAULT_KEYPACKAGE_FETCH_LIMITS`,
  `DEFAULT_RECEIVE_WINDOW`, `DEFAULT_RECEIVE_WINDOW_BYTES`, `DEFAULT_RECEIVE_ACK_TIMEOUT`,
  `DEFAULT_HUB_ACCESS_RULES`.
- `HubStoreErrorEvent`, `HubStoreErrorHook` — the `onStoreError` event and hook types.

`createHub` accepts `replay` with a cache and tuning (`maxAge`, `leeway`, `maxEntries`).
The hub always enables replay checks and rejects stale tokens. Supply a persistent `replay.cache`
to keep replay protection across restarts; omitted, it uses a per-process memory cache.

```ts
import { createHub, createMemoryStore } from '@kumiai/hub-server'

const { server } = createHub({ transport, identity, store: createMemoryStore() })
```

## The hub is blind, and identity comes only from the signature

Topic IDs are opaque and payloads are ciphertext the hub never opens. Every handler takes the caller
DID from the **verified issuer** of the signed message, never from a wire field — so
`hub/v1/topic/fetch` cannot be pointed at someone else's subscription, and a publish cannot claim
another sender. The `identity` param is required for that reason.

Topic fetch pages are capped at `MAX_TOPIC_PAGE_SIZE` (500), exported by `@kumiai/hub-protocol`.
An omitted `limit` defaults to that cap before calling either the memory or SQL store; the request
schema rejects limits above the cap. Use the last returned sequence ID as `after` to continue.

Authorisation has two layers. `accessRules` gate procedures and allow any authenticated DID by default.
The optional `authorize(request)` hook decides access to unbound topics and other host actions.
It takes one discriminated `AuthorizeRequest` - narrow on `request.action` - and returns `AuthorizeDecision`, either a boolean or
`{ allow, reason?, code?, retryAfterMs? }`. `AuthorizeRequest` names nine actions, of which only
`unsubscribe` is not dispatched today; the two `wake/*` actions gate push registration, which is the
one durable per-device identifier the hub stores. The default allows any authenticated DID, and a
hook should allow any action it does not recognise, so that a hook written before a variant shipped
does not start refusing a procedure that used to be ungated.

## Chain authority

`createHub` serves `hub/v1/chain/register`, `hub/v1/chain/bind`, `hub/v1/chain/prove`,
`hub/v1/chain/info` and `hub/v1/chain/control` through the supplied store.
The [protocol reference](../hub-protocol/README.md#chain-calls) lists their inputs, results and errors.
`createMemoryStore` supports the required chain methods, including rotation replay and adoption.
Custom stores must implement the extended `HubStore` contract.

Direct `createHandlers` callers must supply `serverDID` for proof audience verification.
`createHub` supplies `identity.id` automatically.
Both accept optional `now: () => number` in Unix seconds for proof and delegation checks.
The default uses the current Unix time.

Bound topics bypass `authorize` for publish, subscribe, topic fetch and receive delivery.
Chain proofs, signatures, liveness and controller authority determine access instead. Procedure access rules still apply.
Unbound topics retain the host hook and the allow-all default when omitted.
A binding lookup failure or missing bound chain row produces an internal error and never falls back to the hook.

Member publishing needs the latest proven node to be live.
Commit publishing requires a rotation with matching `publishID` and `expectedHead`, and omitted or log retention.
Rendezvous publishing accepts a recorded rendezvous proof or epoch proof.
Publish accepts optional `rotation`, `handover`, `delegation` and `proof`. Subscribe and topic fetch accept optional `proof`.
Accepted rotation replay returns its original sequence without another frame or fan-out, including after trim or purge.

Subscribe and normal topic fetch require an epoch proof on bound member and commit topics.
Topic fetch requires subscription and returns only frames visible along the latest proven path, starting at the first proof's epoch.
Ancestor visibility ends at the next child's accepted sequence. Sibling frames are invisible.
Rendezvous reads accept a rendezvous proof or epoch proof and bypass node visibility rules.

The wire `hub/v1/topic/fetch` option `liveHead: true` is restricted to the bound commit topic.
It accepts a rendezvous proof or epoch proof, including stale proofs, without subscription.
It returns only the adopted live-path head, with empty messages, null oldest and no gap.
`HubClient.fetchTopic({ topicID, liveHead: true })` exposes this wire option.

The memory store implements `getChainView`, `fetchPending` and `listPendingChains`, plus scoped and live-head topic fetch.
`PublishResult.nodeID` preserves the accepted tag on retries. Store delivery reads populate `StoredMessage.nodeID`.
The [store contract](../hub-protocol/README.md#chain-store-contract) defines these methods for custom implementations.

## Durable subscription, ephemeral connection

Subscription state lives in the store. `HubClientRegistry` holds only currently-connected clients and
their live `hub/v1/receive` writers, so it routes push fan-out and nothing else — a restart loses no
subscription.

Binding a receive channel **evicts** whatever held the lane for that DID. A reconnect happens because
the old connection broke and the server learns that last, so the stale writer must give way to the
live one, not the other way round. The evicted channel is resolved rather than thrown: being replaced
is not its error, and the client that replaced it is the same client.

`hub/v1/receive` is always added to the server's `longLivedProcedures`, so open mailbox channels are
exempt from `controllerTimeoutMs` and from the `maxConcurrentHandlers` cap. A host passing its own
`limits` does not need to remember this.

## What live fan-out does and does not push

A **deduped** publish fans out to nobody. It appended nothing — the frame was already accepted and
already delivered to whoever was subscribed then, and its sequenceID may since have been acked and
its delivery row removed — so re-running the loop would push a frame every current subscriber has
already applied, named by a dead sequenceID. Fan-out is for a genuine append only.

The sender is excluded from its own fan-out. `hub/v1/topic/fetch` makes no such exclusion — a topic's
log holds every log-class frame including the caller's own — so a reader that must not see its own
messages twice filters them itself, as `@kumiai/rpc`'s drain does.

A pushed frame carries `logPosition` **only** when it is log-class, and the key is spread in rather
than assigned, because `logPosition: undefined` becomes a present key with a falsy value once it is
off the wire — and the entire point of the field is that a reader can tell "no place in any log" from
a place.

## The receive channel is paced by acks

`hub/v1/receive` writes a frame only while the frames in flight on that channel stay under a window:
`receiveWindow` frames (`DEFAULT_RECEIVE_WINDOW`, 256) and `receiveWindowBytes` bytes
(`DEFAULT_RECEIVE_WINDOW_BYTES`, 512 KiB, counting the base64 payload plus an envelope estimate; one
frame always goes through when nothing else is in flight). The backlog drain and live pushes share
the window, and acks are read from the moment the channel opens, so the drain advances as the client
acks it.

The transport cannot do this pacing: `writer.ready` on a channel says nothing about the HTTP
bridge's per-session buffer, which `@enkaku/http-serve` drops whole once it passes
`maxSessionBufferBytes`. Unpaced, a backlog larger than that buffer, read by a slow client, ended
the session on every connect before any ack reached the hub, and the next connect redelivered the
same backlog. Keep the byte window well below the transport's session buffer.

The channel is ordered, so an ack for a frame proves the client has read every frame written before
it: for the window, an ack releases that frame and all earlier ones. The store still frees only the
deliveries actually acked. A client can leave frames unacked for good — a topic it subscribed to but
reads with `hub/v1/topic/fetch`, or one no consumer on the device claims — and those frames must not
hold the window, or they would come back first on every connect and stall it.

A full window that sees no ack at all for `receiveAckTimeout` ms (`DEFAULT_RECEIVE_ACK_TIMEOUT`,
15 s; each ack restarts it) is released whole and the drain goes on; the channel is not ended,
because a window made only of never-acked frames would come back first on the next connect too. A
client that has stopped reading cannot grow a buffer without bound: the HTTP bridge drops its
session, and a transport with real backpressure stalls the write until `receiveBufferLimit` tears
the channel down.

## Held frames and chain delivery

Each chain has one receive pump per channel, reading unacked deliveries in sequence order.
Visible frames are written. Descendant frames at or above the read floor remain unacked in the store until a proof makes them visible.
Sibling and pre-floor frames are dropped and acknowledged. Held frames do not occupy the live buffer or count towards `receiveBufferLimit`.

The chain layer's `ReadAction` selects subscribe, topic fetch, live head or receive delivery checks.
`ReadAuthorization` distinguishes unbound, denied, rendezvous, live-head and scoped access.
After recording an explicit or inline proof, the layer calls `onProved({ did, chainID })`.
`HubClientRegistry.onProved(did, chainID)` wakes that DID's receive pump, including after proofs that move backwards.
Each pump run checks the stored chain version and reader proof, reusing the cached view when its version matches.
Held frames released by another instance's proof arrive on the receiving instance's next pump run or on reconnect.

Classification uses the latest proof before writing. Missing or persistently unknown member or commit node tags fail closed and report store errors.
Rendezvous frames require a rendezvous proof or epoch proof and bypass node classification.

All chain pumps and unbound delivery share channel-wide credit with FIFO waiters.
Each pump scan writes frames in sequence order within a chain. A held frame released by a later proof can follow later-sequence frames of that chain already written. No ordering is promised across chains or against unbound topics.
A bound frame is written at most once per channel until acknowledged. Ack timeout releases credit without resending it on that channel.
Reconnect replays unacked deliveries, including held frames behind the receive `after` cursor.
Delivery remains at least once across channels.

## Retention: the store refuses, the hub schedules

Two different knobs, easily confused. `createHub`'s `purge.olderThan` (default 7 days) is the **age
bound** the scheduled sweep applies to a topic no subscriber asked to keep longer; the sweep runs on
`purge.interval` (default 1 hour) and stops with the server. The **ceiling** on what a subscriber may
request belongs to the store, because the store is what refuses the subscribe —
`createMemoryStore`'s is 30 days, finite by design, since an unbounded ceiling lets any subscriber
pin a topic's frames forever with `subscribe({ retention: 2 ** 31 })`. A subscribe above the ceiling
is refused with `RetentionExceededError`, never clamped.

When the store supports subscription reaping, each tick also removes inactive subscriptions after message purge settles.
`purge.subscriptionOlderThan` sets the inactivity window in seconds, defaulting to `7776000` (90 days).
The effective window is `Math.max(subscriptionOlderThan, olderThan)`, so subscriptions outlive the message retention window.
Both operations report failures through `onStoreError` independently. Disposal waits for both operations.

`createMemoryStore`'s `maxDepth` (default 1000) evicts the oldest **log** frames beyond that count.
Mailbox frames on the same topic are not counted, so a member cannot evict the log with a mailbox
flood.

`createMemoryStore` accepts `tombstoneRetention` in seconds, defaulting to 2,592,000 (30 days).
Trim, depth eviction and purge retain tagged log removal tombstones for exact scoped gaps within that horizon.
The horizon starts at each removed frame's original storage time. Purge prunes expired tombstones and advances the topic floor.
Reads before that floor use conservative topic-level gap detection.

Rate limits share a per-DID budget (20/s, burst 50), with a per-topic publish budget (100/s, burst 200), merged over `DEFAULT_RATE_LIMITS`.
All five chain procedures (`register`, `bind`, `prove`, `info` and `control`) consume the DID budget before statement processing.
On bound topics, publish consumes both budgets, and subscribe and `topic/fetch` consume the DID budget, before chain authorisation.
Accepted rotation replays bypass the limiters.
On unbound topics, publish and subscribe consume their budgets after the host authorisation hook allows the request.
Unbound `topic/fetch` remains unthrottled.
`unsubscribe`, `keypackage/upload`, `keypackage/status`, `wake/register` and `wake/unregister` also consume the DID budget.
`hub/v1/keypackage/fetch` has its own request quota per requester DID.
A request over a limit is refused with `HUB_RATE_LIMITED` (`RateLimitedError`) before it takes effect, so the caller waits and retries it.

## A store failure that is not a request failure

Four store operations are deliberately not allowed to fail the request they happen in:
- the **last-resort key-package top-up**, read after `fetchKeyPackages` has already consumed
  destructively — surfacing it would destroy packages nobody received, and the client's retry
  would burn the next batch
- an **ack**, where the frame simply stays pending and the client re-acks next round
- a scheduled **purge**, retried on the next interval
- the **subscriber read for live fan-out**, which runs after the publish committed its append and
  delivery rows — every subscriber still receives the frame by pulling, and failing the request
  would instead lose the live push for good, since the caller's `publishID` retry dedups and skips
  fan-out

All four are correct, and all four were silent. `createHandlers` and `createHub` take
`onStoreError`, called with an event discriminated on `method` — the `HubStore` method that threw —
carrying the subject that method has: `did` for `ack` and `fetchLastResortKeyPackage`, `topicID` for
`getSubscribers`, neither for `purge`. Wire it to whatever an operator watches:

```ts
const { server } = createHub({
  transport,
  store,
  identity,
  onStoreError: (event) => metrics.storeFailure(event),
})
```

Fire-and-forget — a throw from the hook is swallowed rather than allowed to fail the request.
Unwired, the failure is reported through `@sozai/log` under `['kumiai', 'hub-server']` at `error`
rather than passing silently. Pass an empty handler to silence it deliberately.

There is no throttling: a permanently broken store reports per request. logtape ships
`getThrottlingFilter`, so rate control belongs in the app's sink configuration where an operator
can tune it.

## Invocation hooks and attribution

`createHub` accepts optional `onInvocation`, forwarded to the Enkaku server for authenticated invocation context and delegation verification.
`createHub` and `createHandlers` accept optional `resolveAttribution({ message, senderDID })`.
The resolver can return `HubAttribution`, `undefined`, or a promise of either.

Without a resolver result, publishes use `{ account: senderDID, actor: senderDID, via: 'direct' }`.
The sender DID still comes from the verified signature.
A resolver supplies host accounting metadata rather than changing the authenticated sender or authorisation rules.
Only a verified delegation yields `via: 'delegated'`. A claimed subject alone does not prove delegation.
Hosts can use `onInvocation` to verify delegation before resolving attribution.

The store receives the resolved attribution with the publish.
The SQL stores persist it. The development memory store reports publish outcomes but does not implement occupancy sampling.
Unconfigured hooks preserve existing routing, retention and delivery behaviour.

## Chain hot-path caches and stale reads

The server caches positive topic bindings for the process lifetime because bindings are immutable.
It never caches unbound results. A later binding must take effect before the host authorisation hook can allow access.
Handlers pass their resolved binding into chain authorisation to avoid duplicate lookups.
Fetch and pending rows carry `StoredMessage.binding` from the store snapshot, including explicit rendezvous bindings for null-node frames.

Chain views are cached by chain ID and `ChainRecord.version`.
`createChainCache({ store, maxViews })` retains at most 256 chain views by default, evicting the least recently used chain.
Concurrent loads for the same chain and version share one in-flight request.
Every hot-path view read checks `getChainVersion` and reloads the full view when the version changes.
Registration, accepted rotations and effective adoptions advance the version. Proof changes do not.
The server therefore reads the current reader proof separately on every scoped action and pump run.
Caches need no cross-instance notifications because version and proof reads observe stored authority.


Fetch passes its assumed topic binding, including an explicit unbound expectation, into the store snapshot.
A changed binding triggers the same bounded reauthorisation as a changed view.

Scoped fetch and live-head fetch pass their computed scope or live node with the version and exact reader proof tuple.
The store validates these expectations inside its snapshot and returns no data on `StaleViewError`.
The handler recomputes authorisation and retries once. A second stale result fails closed with authorisation denied.

The receive pump reloads when a frame references an unknown node and never writes or acknowledges that frame using stale state.
Before writing after a credit wait, or dropping and acknowledging a frame, it rechecks the reader proof tuple.
A moved proof triggers another authorisation pass. Frames outside the reader's path remain filtered.

SQL stores use persistent per-topic fences for publish, subscribe, register and bind, preserving repeatable-read write-conflict safety.
Member publishes take shared chain locks. Rotation and adoption retain exclusive locks.
Sequence allocation happens late, but the global publish sequence remains a hub-wide throughput ceiling.
The [store benchmark](../hub-store/README.md#hot-path-benchmark) records the workload and paired measurements.

## Signed request replies

`createHub` forwards Enkaku's `signReply: boolean | ((procedure: string) => boolean)`, disabled
by default. Use `signReply: isVerifiableHubProcedure` from `@kumiai/hub-protocol` or `true` to
sign every request result and refusal. Signing requires a signing identity and authenticated
requests. Receive channels remain unsigned. Clients must independently enable `verifyReply`
and pin the hub DID; signing alone does not require clients to verify replies.

## Topic page exhaustion

Topic pages obey both the requested count limit and a response byte budget.
The handler budgets encoded payloads, transitions and JSON envelopes for signed replies below the HTTP client's default 16 MiB limit.
The JSON page allowance is `floor((16 MiB - 64 KiB) * 3 / 7)` bytes, reserving signing expansion and metadata.
One available frame always fits at the current and planned protocol caps.
Unusually large signing identities or delegation chains may require caller transport limits.

The handler reads at most 16 frames per store batch, through exclusive cursors.
At the planned payload cap, a batch loads at most 24 MiB of raw payloads, plus transition and message metadata.
Five hundred small frames require 32 store calls. A live-head read uses one call.
The first batch supplies `gap`. The last batch contributing messages supplies `head` and `oldest`.
Later pruning or subscription loss returns the accumulated page with its previous metadata.
A stale view returns accumulated frames only after fresh authorisation confirms that each remains visible under the same binding.
Otherwise the handler refuses the response. The next request observes the updated condition.

After a non-empty page, stop only when the final sequence equals `head`.
Otherwise fetch again after that sequence. An empty page always ends the walk.
Page length and the requested count limit do not establish exhaustion.
A complete scoped commit page can end below `head` without retention loss, particularly with a first proof at a child.
Bound-topic readers must trust explicit `gap` for retention decisions.
The current unbound RPC peer retains its existing empty-page retention inference until bound-topic integration.
