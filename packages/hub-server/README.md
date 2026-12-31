# @kumiai/hub-server

The hub server: `@kumiai/hub-protocol`'s procedure handlers wired to an `@enkaku` server, a live
client registry for push fan-out, and an in-memory `HubStore` for development and tests.

## Exports

- `createHub({ transport, store, identity, ... })` -- handlers, registry, access rules, rate limits and an optional scheduled purge.
  Returns `{ registry, server, dispose }`.
- `createHandlers({ registry, store, serverDID, ... })` - the handlers alone, for a host assembling its own
  server.
- `createMemoryStore({ runtime?, maxDepth?, retention? })` - an in-memory `HubStore`. For testing and
  development. It also runs the `@kumiai/hub-conformance` suites in this repo.
- `HubClientRegistry` - the live-connection table.
- `createRateLimiter`, `DEFAULT_RATE_LIMITS`, `DEFAULT_KEYPACKAGE_FETCH_LIMITS`,
  `DEFAULT_RECEIVE_WINDOW`, `DEFAULT_RECEIVE_WINDOW_BYTES`, `DEFAULT_RECEIVE_ACK_TIMEOUT`,
  `DEFAULT_HUB_ACCESS_RULES`.
- `HubStoreErrorEvent`, `HubStoreErrorHook` - the `onStoreError` event and hook types.
- `DiscoveryOptions`, `DiscoverySenderParams`, `DiscoveryLimits`, `DEFAULT_DISCOVERY_LIMITS` - the `discovery` option.

`createHub` accepts `replay` with a cache and tuning (`maxAge`, `leeway`, `maxEntries`).
The hub always enables replay checks and rejects stale tokens. Supply a persistent `replay.cache`
to keep replay protection across restarts; omitted, it uses a per-process memory cache.

```ts
import { createHub, createMemoryStore } from '@kumiai/hub-server'

const { server } = createHub({ transport, identity, store: createMemoryStore() })
```

## The hub is blind, and identity comes only from the signature

Topic IDs are opaque and payloads are ciphertext the hub never opens. Every handler takes the caller
DID from the **verified issuer** of the signed message, never from a wire field - so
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
one durable per-device identifier the hub stores. Without a hook, unbound topics refuse `publish`, `subscribe`, `topic/fetch` and `receive/deliver`.
Every other action is allowed. A hook should refuse those four actions on topics it does not recognise, and allow any action it does not recognise.

A refused subscribe or topic fetch on an unbound topic, by the hook or by the discovery rule, fails with
`KM04`, reason `TOPIC_DENIED`. Other authorization refusals, including refused publishes, use `KM04`, reason `AUTHORIZATION_DENIED`.
When a hook or store throws a public hub error class, the caller receives a `RequestError` with the same code and message and the reason in `data.reason`.
Any other error, including a rethrown peer reply, becomes `EK01`, reason `HANDLER_FAILED`, with the message "Handler execution failed".

`receive/deliver` is asked before a frame is delivered, with a short cache, and before each wake, without one.
Hooks must settle: disposing the hub waits for running checks.
A host that calls `createWakeDispatcher` itself must supply `canWake`, which decides whether a device may be
woken for a frame.

## Chain authority

`createHub` serves `hub/v1/chain/register`, `hub/v1/chain/bind`, `hub/v1/chain/prove`,
`hub/v1/chain/info` and `hub/v1/chain/control` through the supplied store.
The `@kumiai/hub-protocol` reference lists their inputs, results and errors.
`createMemoryStore` supports the required chain methods, including rotation replay and adoption.
Custom stores must implement the extended `HubStore` contract.

Direct `createHandlers` callers must supply `serverDID` for proof audience verification.
`createHub` supplies `identity.id` automatically.
Both accept optional `now: () => number` in Unix seconds for proof and delegation checks.
The default uses the current time of the optional `runtime`, or the platform clock without one.
`createHub`, `createHandlers` and `createMemoryStore` accept that `runtime` from `@sozai/runtime`.

Bound topics bypass `authorize` for publish, subscribe, topic fetch, receive delivery and wake.
Chain proofs, signatures, liveness and controller authority determine access instead. Procedure access rules still apply.
Unbound topics use the host hook, or the default refusals when omitted.
A binding lookup failure or missing bound chain row produces an internal error and never falls back to the hook.

Bound member publishing requires explicit sealing `node`, exact recorded proof at it and liveness.
After node/proof checks, a topic/publish-ID retry returns its original receipt before checking
liveness. New IDs at superseded/dead nodes give `StaleEpochError`/`SupersededError`; unknown or
unproved nodes give `NodeUnknownError`/`ProofRequiredError`. Missing member nodes or nodes on
unbound, rendezvous or rotation publishes give `InvalidStatementError`. Inline proof cannot
choose a sealing node. Bind accepts any live node in H, not the most recent proof.
Commit publishing requires a rotation with matching `publishID` and `expectedHead`, and omitted or log retention.
Rendezvous publishing accepts a recorded rendezvous proof or epoch proof.
Publish accepts optional `rotation`, `handover`, `delegation` and `proof`. Subscribe and topic fetch accept optional `proof`.
Accepted rotation replay returns its original sequence without another frame or fan-out, including after trim or purge.

H is cumulative per audience, chain and DID, including dead/superseded proofs; no proof revokes
another node or implies ancestors, intervals or acceptance cutoffs. Member/commit subscriptions
need any epoch proof. Normal fetch requires subscription and `node?: string`: omitted means union
H, supplied means that exact proved node. Filter before pagination and metadata. A selector on
unbound, rendezvous or liveHead fetch gives `InvalidPayloadError`. Fetch/receive wire envelopes
carry `node`, decoded to `StoredMessage.nodeID`, plus existing transition and log-position metadata.

`head`, `oldest` and `gap` use the same authority. Bound log removals retain permanent topic/node
maxima, never ageing tombstones; mailbox cleanup cannot create a log gap. A child acceptance is
not its ordinary commit head. `chain.info({chainID, nodes: [P]})` supplies P's rotation CAS;
neither union fetch nor `liveHead` replaces it. `liveHead: true` remains commit-only,
rendezvous-or-epoch authorised and subscription-free, with no frames, null oldest and false gap.

The memory store implements `getChainView`, `fetchPending` and `listPendingChains`, plus scoped and live-head topic fetch.
`PublishResult.nodeID` preserves the accepted tag on retries. Store delivery reads populate `StoredMessage.nodeID`.
The `@kumiai/hub-protocol` store contract defines these methods for custom implementations.

## Discovery topics

A DID's discovery topic, `discoveryTopic(did)` from `@kumiai/hub-protocol`, lets others reach it before they share a group.
A hub treats these topics specially only when `discovery` is set. Otherwise they are ordinary unbound topics.

```ts
createHub({
  transport,
  identity,
  store,
  discovery: { allowSender: ({ senderDID, ownerDID }) => isKnown(senderDID, ownerDID) },
})
```

The owner claims the topic by subscribing to it. The claim is permanent, and removes any other subscriber and its queued frames.
From then on only the owner may subscribe, fetch, receive or be woken. The `authorize` hook is not asked about a claimed topic.
Before the claim, the hub cannot recognise the topic for other DIDs, so the hook decides.
Hubs that share a database must all set `discovery`: one without it ignores claims. When it is turned on later, a DID that is already subscribed claims its topic at its next subscribe.

Another DID may publish when all of these hold:

- `allowSender` returns true. Without it, every sender passes. An error refuses, and is reported through `onStoreError`. It runs before the rate limits, so keep it cheap.
- The rate limits and the discovery quotas have room. `discovery.limits` overrides `DEFAULT_DISCOVERY_LIMITS`: per 60 seconds, 30 publishes per sender, and 60 publishes and 16 MiB per owner.
- The owner is subscribed, so the hub stores nothing that nobody will read.
- The frame is `mailbox`, not `log`.

Refusals by `allowSender`, for an absent owner and for `log` are identical, and match a refusal by an `authorize` hook that gives no reason.
On a hub that allows unknown topics, a refusal still shows that the DID has claimed its topic. So does a spent discovery quota, on any hub. A successful publish shows that it is subscribed.
Many DIDs together can use up an owner's quota. `allowSender` runs first, so senders that it refuses cannot.

## Durable subscription, ephemeral connection

Subscription state lives in the store. `HubClientRegistry` holds only currently-connected clients and
their live `hub/v1/receive` writers, so it routes push fan-out and nothing else - a restart loses no
subscription.

Binding a receive channel **evicts** whatever held the lane for that DID. A reconnect happens because
the old connection broke and the server learns that last, so the stale writer must give way to the
live one, not the other way round. The evicted channel is resolved rather than thrown: being replaced
is not its error, and the client that replaced it is the same client.

`hub/v1/receive` is always added to the server's `longLivedProcedures`, so open mailbox channels are
exempt from `controllerTimeoutMs` and from the `maxConcurrentHandlers` cap. A host passing its own
`limits` does not need to remember this.

## What live fan-out does and does not push

A **deduped** publish fans out to nobody. It appended nothing - the frame was already accepted and
already delivered to whoever was subscribed then, and its sequenceID may since have been acked and
its delivery row removed - so re-running the loop would push a frame every current subscriber has
already applied, named by a dead sequenceID. Fan-out is for a genuine append only.

The sender is excluded from its own fan-out. `hub/v1/topic/fetch` makes no such exclusion - a topic's
log holds every log-class frame including the caller's own - so a reader that must not see its own
messages twice filters them itself, as `@kumiai/rpc`'s drain does.

A pushed frame carries `logPosition` **only** when it is log-class, and the key is spread in rather
than assigned, because `logPosition: undefined` becomes a present key with a falsy value once it is
off the wire - and the entire point of the field is that a reader can tell "no place in any log" from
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
deliveries actually acked. A client can leave frames unacked for good - a topic it subscribed to but
reads with `hub/v1/topic/fetch`, or one no consumer on the device claims - and those frames must not
hold the window, or they would come back first on every connect and stall it.

A full window that sees no ack at all for `receiveAckTimeout` ms (`DEFAULT_RECEIVE_ACK_TIMEOUT`,
15 s; each ack restarts it) is released whole and the drain goes on; the channel is not ended,
because a window made only of never-acked frames would come back first on the next connect too. A
client that has stopped reading cannot grow a buffer without bound: the HTTP bridge drops its
session, and a transport with real backpressure stalls the write until `receiveBufferLimit` tears
the channel down.

## Held frames and chain delivery

Each chain has one receive pump per channel, reading unacked deliveries in sequence order.
Only exact tags in H are written; all other valid rows remain unacknowledged in the store.
Held frames occupy no receive credit or buffer. `ReadAction` and `ReadAuthorization` distinguish
unbound, denied, bound and live-head access. `onProved({did, chainID})` wakes the DID's pump after
every successful proof, including duplicates. Runs use version/revision expectations and indexed
H, without loading the full chain view. Missing or unknown tags never match H; malformed returned
rows are reported and skipped without ack so they cannot stall valid rows. Rendezvous keeps its
epoch-or-R exemption. Proof on another hub instance releases held rows on the next scan/reconnect.

All chain pumps and unbound delivery share channel-wide credit with FIFO waiters.
Each pump scan writes frames in sequence order within a chain. A held frame released by a later proof can follow later-sequence frames of that chain already written. No ordering is promised across chains or against unbound topics.
A bound frame is written at most once per channel until acknowledged. Ack timeout releases credit without resending it on that channel.
Reconnect replays unacked deliveries, including held frames behind the receive `after` cursor.
Delivery remains at least once across channels.

## Retention: the store refuses, the hub schedules

Two different knobs, easily confused. `createHub`'s `purge.olderThan` (default 7 days) is the **age
bound** the scheduled sweep applies to a topic no subscriber asked to keep longer; the sweep runs on
`purge.interval` (default 1 hour) and stops with the server. The **ceiling** on what a subscriber may
request belongs to the store, because the store is what refuses the subscribe  -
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

Bound log trim, depth and purge retain permanent monotone topic/node removal maxima.
Mailbox cleanup creates no log loss. Unbound topic-level removal metadata remains separate.

Rate limits share a per-DID budget (20/s, burst 50), with a per-topic publish budget (100/s, burst 200), merged over `DEFAULT_RATE_LIMITS`.
All five chain procedures (`register`, `bind`, `prove`, `info` and `control`) consume the DID budget before statement processing.
On bound topics, publish consumes both budgets, and subscribe and `topic/fetch` consume the DID budget, before chain authorisation.
Accepted rotation replays bypass the limiters.
On unbound topics, publish and subscribe consume their budgets after the host authorisation hook allows the request.
Unbound `topic/fetch` remains unthrottled.
`unsubscribe`, `keypackage/upload`, `keypackage/status`, `wake/register` and `wake/unregister` also consume the DID budget.
`hub/v1/keypackage/fetch` has its own request quota per requester DID and package quota per target DID, set by `keyPackageFetchLimits`.
The store keeps both, so they survive a restart and hubs on one database share them. The memory store still forgets them on restart.
Windows follow the wall clock and last at most one hour. Hubs whose clocks differ by a full window or more can exceed the limits.
When the store cannot count a fetch, the fetch fails.
A request over a limit is refused with `KM07`, reason `RATE_LIMITED`, before it takes effect, so the caller waits and retries it.

## A store failure that is not a request failure

Four store operations are deliberately not allowed to fail the request they happen in:
- the **last-resort key-package top-up**, read after `fetchKeyPackages` has already consumed
  destructively - surfacing it would destroy packages nobody received, and the client's retry
  would burn the next batch
- an **ack**, where the frame simply stays pending and the client re-acks next round
- a scheduled **purge**, retried on the next interval
- the **subscriber read for live fan-out**, which runs after the publish committed its append and
  delivery rows - every subscriber still receives the frame by pulling, and failing the request
  would instead lose the live push for good, since the caller's `publishID` retry dedups and skips
  fan-out

All four are correct, and all four were silent. `createHandlers` and `createHub` take
`onStoreError`, called with an event discriminated on `method` - the `HubStore` method that threw  -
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

Fire-and-forget - a throw from the hook is swallowed rather than allowed to fail the request.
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

Mutation, info and liveHead retain chain views cached by chain ID and `ChainRecord.version`.
Registration, accepted rotations and effective adoptions advance version; proofs do not.
Normal fetch and receive use lightweight version/proof summaries and indexed H in the store,
without loading the whole tree or copying proof history. `ChainProofRecord` contains
`epochProven`, `rendezvous` and `revision` with chain/DID identity. Only distinct proof additions
or first rendezvous authority advance revision; duplicates select nothing.

Fetch passes `read: {chainID, node?, expect: {version, proof: {did, revision}}}` and its binding
expectation to the store snapshot. A mismatch gives `StaleViewError`; bounded reauthorisation
retains the selector across every batching/byte-limit branch. Changed bindings fail closed.
Proof additions preserve authorised prefixes. Subscription loss before a first batch fails;
after accumulated batches only the safe prefix remains. Unbound host-hook caching stays separate.

The pump requires both chain version and proof summary before scanning. Each pending scan checks
the recipient's expectation and filters before limit/hasMore without requiring current
subscription. Proof notifications, including duplicates, restart scans independently of receive
`after`. A credit wait rechecks generation/version/revision and releases untransferred credit on
restart. Malformed returned bound tags are reported and skipped without acknowledgement.
Unproved, sibling and dead-branch rows stay pending. Already transmitted IDs need not repeat on
the same channel; later proof can release an older position, so cross-proof delivery is not
monotone. No-chain stores return an empty pending page and leave ordinary unbound fetch unchanged.

SQL stores use persistent per-topic fences for publish, subscribe, register and bind, preserving repeatable-read write-conflict safety.
Member publishes take shared chain locks. Rotation and adoption retain exclusive locks.
Sequence allocation happens late, but the global publish sequence remains a hub-wide throughput ceiling.
The `@kumiai/hub-store` benchmark records the workload and paired measurements.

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
Exact-node and union reads compute metadata from authorised nodes before pagination.
Without authorised removals, a complete non-empty page ends at `head`.
Normal commit heads aggregate only authorised outgoing-parent records.
A newly proved child with no outgoing commit has a null normal commit head.
Its acceptance position is a fallback only for explicit-parent info and frame-free `liveHead`.
Authorised removals can leave a page below `head`. Permanent topic/node removal maxima determine `gap`.
Hidden epochs and mailbox cleanup create no log gap. Trust explicit `gap` for bound-topic retention decisions.
The current unbound RPC peer retains its existing empty-page retention inference until bound-topic integration.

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

## Store identity

Each server start reads and caches `storeID()` once and serves it on authenticated `hub/v1/info`.
Restart the hub whenever its database is replaced or recreated, so old connections and queued
work are dropped. Continuously connected replacement is unsupported. Hosts persist the
expectation per [host source ownership](../rpc/README.md#host-source-ownership-and-handoff).
