# @kumiai/rpc

High-level, MLS-aware group RPC for Enkaku. Wraps the pub/sub hub and the
broadcast primitives so a group is a first-class messaging substrate: address
the whole group (events), a subgroup, anycast a request, gather replies, or run
directed 1:1 RPC (request/stream/channel) to a single member — all over
epoch-rotating opaque topics, with an authenticated sender on every surface.

`peer.protocol(name).gather(prc, { param, quorum?, timeoutMs?, onReply?, signal? })` resolves with
the collected replies. `onReply` runs once per accepted reply as it arrives, with its authenticated
`senderDID` and the same object stored in the result array. Treat that object as read-only. A
throwing callback is ignored. Aborting `signal` resolves with replies collected so far. A signal
already aborted resolves `[]` without sending, including while the peer waits for initial readiness.

## Shared peer mailbox

`peer.mailbox` is a read-only `PeerMailbox`, with the same object for the peer's whole lifetime.
Build `createBufferedPeerHubView` from `@kumiai/hub-client` with `hub: peer.mailbox` so directed tunnels share the peer's receive lane.
Registry hosts use `registryPeer.peer()?.mailbox`. This shares one peer's lane, not a device-wide multiplexer across several `GroupPeer`s.

Mailbox requests use the peer's own DID, and `receive` requires `topicID`.
Subscriptions await hub admission. An explicit retention request on a topic held at the hub default resolves without an upgrade request.
Unsubscribe releases only mailbox-owned holds, preserving the peer's subscriptions.
Peer disposal unsubscribes public-only session topics best-effort; later mailbox releases are idempotent.
Disposal starts unsubscribe calls without waiting for the hub, so a dead connection cannot block peer replacement.
For a mux built directly with `createHubMux` and a `networkAllowed` gate: when that gate forbids calls, disposal skips unsubscribe and leaves those subscriptions for the hub's own expiry.
Each public receive sink queues at most 1000 messages. Upstream acknowledgement waits for all delivery holders, including the peer.
Closing a sink abandons its unacknowledged deliveries for possible redelivery.
Overflow abandons the shared delivery claim. On a peer topic, this can cause duplicate redelivery to the peer.
Lane end or peer disposal ends mailbox receives.

A tunnel lives no longer than its peer.
After a switch, incarnation change or hub move, dispose the transport, stop the removal watcher, clear the encryptor, then dispose the view.
Rebuild on the new `registryPeer.peer()` with fresh registry access and source authority.
A stable facade would mix an old tunnel's state with a new incarnation's authority.

## The two consumer ports

group-rpc never imports MLS. It owns transport and orchestration; the consumer supplies the crypto
half through two ports:
- **`GroupCrypto`** — a synchronous epoch hint, `exportSecret(label, length?)` for as many epoch-bound,
  domain-separated exported secrets as there are labels, `wrap`/`unwrap` for app traffic,
  `frameEpoch` and `frameAAD` to read a sealed frame's cleartext metadata, optional `pending`
  storage for durable app delivery, and `sealEntries`/`openEntries` for a commit's ledger-entry blob.
- **`GroupMLS`** — the lifecycle half: read a Commit's own claims before touching it, apply the ones
  this member is in a position to apply, report the roster the apply left behind, and drive the
  recovery/ledger rendezvous.

`@kumiai/mls-rpc` implements both over a live `@kumiai/mls` handle. `@kumiai/rpc-conformance` is the
contract every implementation and every double must pass.

**Taking these ports means running that suite against your implementation.** A host that uses
`@kumiai/mls-rpc` gets both ports right by construction and inherits its conformance run. A host
that writes its own does not, and one method makes that most expensive: `exportSecret` is the member
of either port whose MOST CONSEQUENTIAL failure mode is silent. Derive its bytes from anything a
removed member keeps and nothing breaks — the group works, removals remove, the health monitor is
quiet — while an evicted member can still name and read the app topic, which derives from it.
`sealEntries`/`openEntries` rest on the same per-epoch removal boundary and fail the same way: a
hand-rolled seal keyed off anything but the epoch secret round-trips, throws nothing, and lets a
removed member open the ledger-entry blobs of commits enacted after its removal.

Four constraints a port implementation is most likely to get wrong, all of which the suite pins:
- **`epoch()` is a hint; decisions use the epoch a result reports.** A host's published epoch can
  lag its handle or, after a rolled-back transaction, run ahead of it. So every port result that
  acted on the handle carries the epoch it acted at, read under the host's handle lock:
  `exportSecret` returns `{ secret, epoch }`, `sealEntries` returns `{ sealed, epoch }`, `unwrap`
  returns `{ epoch, frameEpoch }`, `processCommit` returns `{ advanced, epochBefore, epochAfter }`, and
  `GroupMLS.readEpoch()` answers when no operation runs. The suite's epoch clauses set the hint one
  behind and one ahead and expect the same answers.
- **`unwrap` throwing is ordinary control flow**, not an error: a future or no-longer-retained epoch
  throws `FrameEpochError { frameEpoch, handleEpoch }` before decryption. Retained past epochs open
  with the authenticated sender from that epoch. The lane retains a frame only on that error's
  "ahead" answer; any other refusal marks it dead.
- **`readCommitHeader` returning `null` means "these bytes are not a Commit at all"** — never "a
  Commit I could not read". The lane files `null` as poison and steps over it, so a port answering
  `null` for every commit framed away from its own epoch makes a peer that fell behind read the
  group's entire future as garbage, walk to the end of the log, and report itself fully reconciled at
  a dead epoch.
- **`processCommit` returns `advanced: false` for anything it cannot apply, and throws only for a
  Commit it may yet apply**: one whose named ledger entries will not resolve from the Commit's own
  frame (a `MissingLedgerEntriesError`), or a fault that says nothing about the Commit, such as a
  resolver or store failure. A commit at another epoch, including one the handle moved past while
  entries resolved, is `advanced: false` with the handle's epoch. A fault makes the lane re-read
  the frame, so a port that throws on a commit it was never in a position to apply wedges the lane
  there forever — a late joiner would wedge on its own add-commit, the first frame it reads.

`sealEntries`/`openEntries` are deliberately not `wrap`/`unwrap`. The entry blob is opened from
inside the apply of the commit that carries it, and a ratchet-backed open mutates the handle, which
is unsound there however it is scheduled. Derived-key sealing makes opening pure, so the question of
when it is safe to open stops existing rather than being managed.

## The app lane: logged events

### Handler policies and completion

Every peer supplies `completion: HandlerCompletion<TTx>` bound to its exact `{ groupID, incarnation }`.
Recovery uses the separate `recoveryCompletion` callback. It does not acknowledge application records.
`GroupProcedureHandlers<P, TTx>` keeps each procedure's context and result types.
Only events declared `retain: 'log'` accept policy objects:

```ts
const handlers: GroupProcedureHandlers<typeof protocol, HostTransaction> = {
  posted: {
    mode: 'transactional',
    async handle({ data, tx, frame, idempotencyKey, epoch, incarnation }) {
      await messages.put(tx, { data, frame, idempotencyKey, epoch, incarnation })
    },
  },
}
const maps = adaptBusHandlers(protocol, handlers, { completion, suppress })
```

The host supplies `HostTransaction` and `messages.put` over the shared transaction provider and database.
Legacy functions and `{ handle }` use at-least-once delivery outside group ownership.
Transactional handlers receive the supplied transaction in the effects phase.
Their durable effect and saved-record removal commit together. Callback invocation can repeat after rollback.
Handlers stay short and perform no network, timers or root-store calls.
`combineDurableHandlers([...])` composes listeners of one policy. Mixed policies reject before registration.
The retained-event emitter also rejects listeners that bypass this policy boundary.

`complete(ids)` deduplicates IDs and splits oversized calls into bounded transactions.
A later-prefix failure preserves earlier committed prefixes. Retrying the original IDs safely resumes remaining work.
`transact(ids, callback)` keeps its complete set atomic and refuses an oversized count or staging-work budget before effects.
Distinct `transact` calls use separate callback transactions. A failed protocol A callback cannot roll back protocol B's transaction.
Missing or completed IDs produce no callback, hooks or durable mutation.

Authenticated handler metadata includes the original frame `epoch` and originating `incarnation` on every path.
Durable contexts also require the complete `frame` and stable `idempotencyKey`.
Requests, replies, streams, channels and ephemeral events omit these durable fields and initiate no persistence.
Wire/header fields cannot supply or override authenticated metadata.
`GroupUnwrapResult.epoch` is the locked handle epoch. `frameEpoch` is the authenticated sealing epoch used for handler metadata.

### Durable delivery (opt-in)

Peers with `crypto.pending` require an `openedDeliveryContext` that propagates tokens across
awaits. Missing or invalid context throws `TypeError('Durable handlers require openedDeliveryContext')`
at construction. For Node hosts:

```ts
import { AsyncLocalStorage } from 'node:async_hooks'
import { createGroupCrypto, createHandlerCompletion } from '@kumiai/mls-rpc'
import { createGroupPeer } from '@kumiai/rpc'

const deliveryTokens = new AsyncLocalStorage<object>()
const openedDeliveryContext = {
  run: <T>(token: object, fn: () => T): T => deliveryTokens.run(token, fn),
  get: () => deliveryTokens.getStore(),
}
const completion = createHandlerCompletion({ persistence: device.groups, key })
const crypto = createGroupCrypto({ access: await registry.access(key.groupID) })
const sourceWire = await registry.sourceWire(key)
const peer = createGroupPeer({ ...peerParams, sourceWire, crypto, completion, openedDeliveryContext })
```

`key` is the actual key returned by `registry.seed`. `device` supplies the registry's persistence.
`peerParams` supplies the remaining ports, including `appPublication` for a durable outbox.
Other runtimes supply an equivalent async context; reuse the same context for the registry,
its peers and storage-only delivery.

Supplying `GroupCrypto.pending` enables acknowledged delivery for events declared `retain: 'log'`.

These peers require one host-owned `DurableClock` shared by every durable writer, including captured callbacks.
`bindDurableClock(clock, writer)` declares that ownership without wrapping or counting writes.
The synchronous `clock.current()` must advance after every committed group write, including external host writes.
Reads and rolled-back transactions leave it unchanged.
Missing or mixed clocks throw `DurableClockError` during peer construction.
Adapters reject partly branded constructor inputs even without pending storage.

`crypto.durableClock` exposes the same clock. An optional `durableVersion` must identify that clock too.

For a conforming hub that appends and retains the frame until it is durably opened, the peer
delivers these events **at least once**, in log order per protocol, across process restarts and
handler failures. A successful handler return acknowledges the event; a thrown handler or failed
`completion.complete` retries the same record with backoff, holding later events in that protocol.
An event handler that never settles holds its protocol indefinitely. Disposing the peer does not
cancel an active handler; the host must settle its work or restart the peer to retry the record.
The handler context's `frame: AppFrameRef` identifies a logged delivery. Store a deduplication
entry keyed by `idempotencyKey` in the same transaction as the handler's effect before returning.
External effects must be idempotent or reconciled by that key. A record may be delivered again if
the process crashes after the effect but before completion.

`AppFrameRef` includes `groupID`, `incarnation`, `id`, `topicID`, `protocol`, derived `procedure`, anchor `segment`, and log `position`. The id
is derived from the topic and ciphertext, so it stays stable across replay. `pending.list()`
restores records at startup in `(incarnation, segment, position, id)` order; `pending.complete(id)` is idempotent.
The port's `unwrap(bytes, { expectedAAD, frame })` must atomically save the consumed-key handle
state and the pending record before resolving. A failed save must leave the handle openable and
throw an error recognized by `isAppFrameStorageError`; the app lane retries without advancing
past that frame. `onAppDeliveryStalled` reports a persistent storage block, a missing protocol on
restore, or a future-epoch frame once per blocking frame. Durable dispatch and completion
failures report `reason: 'delivery-failed'` with the error and keep retrying. Recovery clears
the current failure and emits `onAppDeliveryResumed`. A missing-protocol record stays
pending and can be delivered after that protocol is registered on a later start. An operator can
call `retryAppDelivery(topicID?)` to reset backoff and schedule an immediate retained pull and
matching delivery workers without replacing the peer. It returns when the attempt is scheduled.
`onAppDeliveryResumed` reports the same group, protocol, topic, position and optional reason when
the block settles. Its optional `settlement` is always set by rpc: `'resumed'` for clearance or
`'expired'` when a departing topic expires. Expiry does not prove delivery.
Disposal does not report a resume. An operator can
accept a frame's loss with `dropAppFrame({ topicID, position })`; it can explicitly discard a
missing-protocol record, but refuses a pending frame under a registered protocol. It also refuses
to drop a sealed frame behind an earlier pending or sealed frame, because the durable cursor cannot
record that drop until the earlier frame is settled.

App pulls, opens and handlers run outside the commit queue. App notices and delivery starts share
one self-draining FIFO. `AppLane.idle()` observes admitted delivery work, including cursor finishing.
It rejects on current scoped failure while retry ownership continues.
After `dispose()`, `GroupPeer.drained()` joins peer effects and protected delivery work before closing peer capabilities.
It does not guarantee delivery of every retained frame.

`peer.drainOpened()` permanently stops new pulls and opens on that peer, then waits for already
persisted opened records and in-flight handler completions. It never opens sealed backlog.
This is a one-way lifecycle operation: start a replacement peer to resume opening.
Self-removal commits terminal state first, then blocks private crypto and network work while saved plaintext and completion drain.
`dispose()` followed by `drained()` waits for admitted callbacks; it does not flush unadmitted records.

With `@kumiai/mls-rpc`, `registry.drainOpened(key)` drains persisted plaintext through the shared
storage worker. Registry `deliverOpened(record)` takes precedence; without it, an attached source
peer's durable handler serves that source's backlog until detachment. Handoff stops the live lane
before storage delivery, retaining exclusive admission through completion. With neither handler,
records remain pending and the join reports the missing handler. `deliverOpened` requires the shared `openedDeliveryContext`.
A delivery fault rejects current drain/idle joins with its error while durable retries continue.
Call the drain again to join recovery; a failed join does not discard saved plaintext.
`createOpenedAppHandler({ localDID, protocols, handlers, completion, openedDeliveryContext, suppress? })` builds a storage dispatcher.
Custom `OpenedDeliveryBinding.attach` sources supply `prepare()`, `handoff()`, `completed(id)` and either a matching `handler` or `deliver(record)`.
Unknown protocols/procedures or handler failures retain records and retry.

`OpenedDeliveryReentryError` refuses a handler joining its own peer drain/disposal or same-group
registry lifecycle. The refusal check runs synchronously before any wait or mutation; Promise-returning
entry points return a rejected Promise. Async context carries this protection across awaits.

`peer.status()` reports `starting`, `running`, `removed`, `disposed` or `pending-app-drain`.
`peer.appDrain()` returns drain detail independently of the displayed status, or `null` when no drain is pending.
The exported `PendingAppDrain` includes the source key, transition, path, from/to epochs and evicted epochs.
Each topic reports its protocol, segment anchor, frontier, target head and reason. Unknown segment anchors are `null`.
Reasons include `fetch-failed`, `fetch-stalled`, `fetch-capacity`, `storage-failed`, `source-unreadable`,
`held`, `prefix-unknown`, `observation-lost` and `fence-retry`.
Attempts, `nextRetryAt` and `lastError` expose retry progress. A fence retry stays pending even after frame coverage settles.
Retries back off from 100 ms to 15 seconds. `retryAppDelivery()` retries immediately.
Drain detail does not hold ordinary sends. Existing source authority and send-admission rules still apply.

Registry resync, readmission, successor retirement and deletion wait until opened work and certified
publication settlement drain. There is no retirement timeout. `RegistryPeer.status()` can report
`{ kind: 'switch-blocked', key, reason: 'opened-records' | 'publication-settlement', pending }`.
A never-settling handler keeps lifecycle blocked; elapsed time never permits erasure.

Durable delivery is off when `GroupCrypto.pending` is absent. Ephemeral events remain best effort;
directed traffic and anycast requests and replies keep their existing live completion or expiry
semantics. Log-intent pushes wake retained fetches. A retention drain also settles locally held relevant bytes through durable staging.
The hub must append the frame to the topic log before pushing it.
Frames pruned before a read, or lost after a failed durable open followed by retention expiry,
cannot be recovered; `onAppWindowPruned` reports a visible gap. A hub that only sends a log frame
by mailbox also gives no durable guarantee. Past-epoch frames open while their epoch remains retained.
A hub can withhold or omit frames. A frame claiming an epoch above this peer's current epoch remains
retained with the cursor behind it even if a commit fetch omits the matching commit. It opens when the
peer reaches that epoch, or an operator can explicitly discard it with `dropAppFrame`. A forged
far-future claim can hold delivery until that drop; `onAppDeliveryStalled` reports the wait once with
`reason: 'future-epoch'`. A past epoch outside retention is refused.
The peer persists a pending rotation before adoption and co-commits its landed mark in the same
transaction as the new MLS state and control changes. At startup, anchor repair uses the target
epoch's exporter before replay or delivery. If a host advances past that target outside the peer,
the exporter is gone and a confirmed forced rejoin is required before app sends resume.

### Explicit app-drain give-up

`await peer.skipAppDrain()` gives up every open obligation. Pass `{ topics: [topicID] }` to select topics.
Unknown or stale topics reject with `TypeError`. With no open obligations, skipping does nothing.
Finite skips cover exactly `(after, targetHead]`. Later relevant frames open another obligation.

An unknown target or lost observation requires `await peer.skipAppDrain({ unknownExtent: true })`.
An unknown-extent skip covering every open obligation writes one atomic source decision and one notice.
A partial multi-topic unknown-extent skip commits each topic separately. If a later topic fails, retry the same selection.
The retry preserves completed topic decisions and writes only the remaining topics.
Actual replacement during a skip rejects with `AppDrainSupersededError` and stops unsubmitted writes.
A scheduling focus change preserves the captured decision and its operation.
Earlier submitted decisions remain bound to their original transition and retain durable notice debt.
Without this explicit authority, the call rejects with `AppDrainUnknownExtentError`.
Unknown-extent exemptions apply only to the selected source and transition.
`abandon()`, manual recovery and successor imply unknown extent and cancel the drain without waiting for readiness.
`abandon()` also works on recovery-only peers. `dropAppFrame({ topicID, position })` waits for readiness and records one occurrence before changing memory.
Without an open obligation for that occurrence, a drop saves only its done marker, cursor coverage and notice.
That notice carries `exemption.transition: null`. It creates no exemption row.
A failed decision write rejects the call and preserves the buffered frame.

`onAppDrainAbandoned(notice)` runs after the durable decision. Listener failures are logged and do not block drainage.
`await peer.listAppDrainNotices()` lists owed notices. `await peer.ackAppDrainNotice(notice.id)` clears only the notice.
Unacknowledged notices replay after restart, including after adoption removed their exemptions.
Consumers deduplicate by notice ID. A give-up never reports delivery or completion.

`PendingAppFrames.abandon` accepts either an exemption, or a notice with `transition: null` and a matching `drop`.
The latter form records a drop without an open obligation. Identical replays write nothing, including after notice acknowledgement.
`PendingAppFrames` provides atomic app-drain `abandon`, source-key `exemptions`,
`listAppDrainNotices` and `ackAppDrainNotice`. Decisions bind a key and transition;
self-contained notices retain the full payload until acknowledged, independently of adoption.
Drop decisions co-write done markers and cursor coverage. Adoption removes matching exemptions
in its state transaction. These persistence operations are available for host give-up orchestration.

App-frame AAD is `[0x01, intent, ...UTF8(topicID)]`, where intent is `0x01` for log and `0x00`
for ephemeral. `frameAAD` reads this cleartext routing hint; only `unwrap` with the full expected
AAD authenticates it. Old bare-topic AAD fails to open, so mixed 0.9/0.10 app peers are
incompatible. Use `encodeAppAAD` and `decodeAppAAD` for the shared format.

New exports include `decodeAppEventPlaintext`, `AppEventPlaintext`, `appFrameIdempotencyKey`,
`frameID`, `isAppLogPosition`, `InvalidAppEntryError`, `RETAINED_EPOCHS_DEFAULT` (4),
`RETAINED_EPOCHS_MAX` (32), `sortPendingAppFrames` and `compareLogPositions`, the shared code-unit comparator.

An `event` procedure in a group protocol may declare `retain: 'log'`, which makes every dispatch of
it retained by the hub and pullable later, whatever the call site:

```ts
const chat = defineGroupProtocol({
  message: { type: 'event', data: { type: 'object' }, retain: 'log' },
})
```

Only `event` procedures may. `defineGroupProtocol` throws for a `retain` on anything else, and the
type rejects it too, so an erased type cannot slip one past. Correlation traffic
(`request`/`stream`/`channel`) is always ephemeral, and retaining it would be unsafe: a re-pulled
request re-fires its responder, and the rid/timeout/quorum machinery has no meaning outside its
original round.

Retention is the _protocol's_ word, never the frame's. A retained frame naming an ephemeral
procedure was published `retain: 'log'` by a member whose dispatch would not do that, and the drain
drops it.

### The anchor

App-lane topics are derived from an **anchor** — a secret and the epoch it was exported at — that
sits at the last commit which changed the roster, not at the live epoch. Both constraints meet only
there: a Remove must move it, because an evicted member keeps every topic ID it derived; an Add must
move it too, because MLS ratchets forward and a member added at epoch E cannot export any earlier
epoch's secret. `max(last add, last remove)` is the only epoch that is both after every removal and
holdable by every current member, and every member reaches it by applying the same commit, so they
agree natively. A rejoin rotates it as well, on the applied commit's own external flag — a rejoining
member's effective join is its rejoin epoch, and nothing a roster diff can see moves. So does a
stale-leaf replacement (a Remove and an Add of the same DID in one commit): the DID set is unchanged,
so the peer reads it from `RosterEntry.admission` — an admission present after the commit and absent
before it is an Add.

`GroupPeer.anchorEpoch()` exposes where it sits.
`AnchorSlot.departing` persists old anchors with their departure epochs. Their topics retain separate
segment identities until the authenticated applied epoch reaches departure plus 32. Pulls have page,
byte and time budgets and bounded outstanding requests. Short pages do not expire departing topics.

### The returning-member drain

A peer that was away pulls each app topic's retained segment and delivers it through the _same_
handlers the live bus server is built from, so a drained frame and a pushed one reach the host by the
same door. Its own frames are not delivered — the live fan-out never echoes a publisher its own
broadcast, and a drain that did would make a returning member the only one to see its own messages
arrive.

The rule that makes the durable cursor safe: **a cursor may only pass a frame that is DELIVERED or
DEAD.** A past-epoch frame outside retention is dead, as is one that claims an available epoch
and will not open, as are bytes that are not a sealed frame at all. A frame sealed _ahead_ of the
walk is neither: it opens once the walk gets there, so the cursor stops behind it and the frame stays buffered. That distinction is what
`GroupCrypto.frameEpoch` exists for — `unwrap` throwing says "not my epoch" and cannot say which.

When the hub's retention floor has passed the position a peer had read to, the frames between them
aged out unread and the optional `onAppWindowPruned` callback says so. It is a notice, not an error:
the frames that survived are delivered either way. It over-reports (a peer whose own cursor frame has
aged out cannot prove nothing was published between it and the floor) and never stays quiet about a
real gap.

### Delivery ownership and the 0.14 migration

Public peer method signatures remain unchanged:

```ts
drainOpened(): Promise<void>
drainSource(report: EvictionReport): Promise<DrainOutcome>
appDrain(): PendingAppDrain | null
skipAppDrain(params?: AppDrainSkipParams): Promise<void>
retryAppDelivery(topicID?: string): Promise<void>
dispose(): Promise<void>
drained(): Promise<void>
```

Each record follows `pending → dispatching → finishing → settled` under one owner for its binding, group and incarnation.
Durable completion proves the handler's saved work committed. Cursor coverage and projection acknowledgements can still remain as finishing debt.
Row removal cannot emit a resume or cause handler reinvocation while that debt remains.
The shared protocol claim lasts through finishing, excluding live and storage dispatch of a same-protocol successor.
Other protocols and groups can progress independently.

A rejected join observes current record or discovery failure. It neither cancels retries nor releases protocol ownership.
Recovery requires a fresh join against current state. Starting a retry, reset, topic expiry or handoff cannot clear delivery failure.
Successful authoritative inventories reconcile every active ID, including vanished records absent from live indexes.
Discovery read failures remain distinct from selected-record failures.
`delivery-failed` notices deduplicate by diagnostic fingerprint, retaining the latest error even for equivalent fresh `Error` objects.
Changed diagnostics update the episode. Final settlement emits one resume. Unknown-protocol and ciphertext blockers keep their separate causes.

`OpenedDeliveryBinding` requires `generation` and `delivery: { owner, executor }`.
Its key, canonical completion, optional `failureSignal`, and `list`, `complete`, `claim` and `attach` delegates belong to that same generation.
Custom adapters must construct these together and preserve the shared `openedDeliveryContext`.
Failed-generation recovery joins protected old work, hydrates durable rows and debt, then publishes complete replacement bindings for every pending facade.
Replacing only the owner or signal is invalid. Old captured facades refuse calls before invoking stale capability delegates.
Existing peers capture their binding, so hosts reconstruct peers and adapters after replacement.

Deferred finishing captures a generation-bound revision before reading proof and waits for a newer revision when coverage is unavailable.
Wait registration rechecks that revision, preventing a lost wake between the read and subscription.
Coverage changes, canonical cursor commits and projection attachment wake finishing automatically without polling or host retry.
Revoked volatile captures supply no authority. Durable finishing is reconstructed through the entry capability.

Terminal `drainOpened()` fences opening producers and registers their outstanding opens before sealing its scope, including dormant saved records.
Only successful producer preparation and the sealed scope are cached. Each call makes a fresh health observation, allowing recovery after rejection.
`dispose()` stops local retry admission. Hosts must then await `drained()` to release completion coverage and protected calls.
Portable teardown joins local completion roots and retains local delivery failure.
Registry-bound teardown transfers durable finishing debt and revokes peer projection captures before closing the peer settlement boundary.
Registry-owned record/discovery failure stays observable through the registry and does not reject a successful peer transfer.
Peer-owned join, detach, release or close faults still reject teardown.
Repeated `drained()` calls share teardown and preserve its first peer-owned failure, including `throw undefined` or `throw null`.
No retry calls a closed peer facade. A protected root that never settles keeps teardown pending despite separately observable health failure.

Drain operation handles identify ownership. Scheduling focus only chooses execution and compatibility detail.
Selecting a different valid operation preserves each operation's frontiers, attempt/backoff state, timers and checkpoint leases.
`appDrain()` falls back to the most recently selected unresolved or failed operation when focus no longer has pending work.
Host skip targets that displayed operation. Control abandonment captures the control operation, while source give-up captures the source-slot operation.
Slot-specific peer paths use captured handles. `retryAppDelivery()` and general retry kicks reset and enqueue every live waiting operation.
Early wakes rearm the remaining delay. Actual same-slot replacement or obsolete source authority retires only the affected operation.
Give-up captures the operation at invocation, including queued calls, and freezes every scope/frontier before the first decision write.
It checks handle identity across awaits and before each write.
Submitted partial decisions retain their notice debt. Notice acknowledgement leaves exemptions intact.

Fair scheduling gives eligible operations bounded turns, but host I/O remains serial across operations, one bounded turn at a time.
A pending host I/O call can therefore delay another operation's turn. Retained ciphertext accounting remains shared across operations.
Capacity-paused intake still permits staging known bytes. Request debt and retained bytes remain independently bounded.
Health recovery rebuilds head/completion proof without resetting monotonic traversed frontiers.

Retention staging permits ordinary commit progress without waiting for handlers.
Reversible preparation calls no terminal helper. Phase-2 revocation synchronously latches `stopOpening()` before backend submission.
Full handoff and teardown follow proven outcome and ownership release.

## Durable application publication

A durable `appOutbox` requires `appPublication: AppPublicationPort` alongside `appOutboxLimit`.
`prepare(entry, floor)` atomically saves the attempt and consumed send state/lease before returning
`{ entry, payload, snapshot }`; ciphertext remains in memory. `snapshot(protocol)` returns the current
incarnation/epoch/authenticator, state version, seal version, segment and topic, or `null` while unavailable.
`assertRoot()` synchronously rejects forbidden ownership reentry. Registry hosts use
`createRegistryAppPublication(access)` from `@kumiai/mls-rpc`.

In addition to `put`, `list`, `remove` and `clear`, every `AppOutbox` must implement:

| Method | Contract |
| --- | --- |
| `recordSettlement(seq, obligation, expected)` | Atomically compare identity, state version and attempt; persist the publication obligation only on a match. |
| `loadSettlement(seq)` | Return that durable obligation or `null`. |
| `events()` | Replay unacknowledged accepted, published and failed status events. |
| `ackEvent(id)` | Acknowledge one event; absent IDs are no-ops. |

Accepted entries persist immutable plaintext, a status and `lastAttempt`; `decodeAppEntry` validates
bounded event plaintext. Retries within a process reuse prepared bytes and publish ID. Restart may
reseal an uncertified entry with a fresh ID, so publication remains at least once.
After certification, a frozen finaliser removes the entry and emits `published` from the persisted
obligation without resealing, crypto access or hub work, including after restart under a safety hold.
The mls-rpc registry resumes these finalisers per group before access and during lifecycle drains.
Status delivery remains at least once until `ackEvent`; acknowledgements never clear safety fields.

## What a host must supply for the commit lane

`mls`, `control`, `anchorStore`, `appCursorStore`, `appOutbox`, `appPublication`, `appOutboxLimit`, `build`, `adopt`
and `deliverWelcome` arrive together — the params type requires the complete commit lane.
The stores preserve different durable state:

|                                                                                                                           | Without it                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `control` — FIFO operations, rejoin, outcomes, Welcome obligations, applied commits, external responses and commit cursor | accepted control work and branch evidence are lost on restart                                                                                                                         |
| `anchorStore` — one slot, overwritten on every rotation, read once at construction                                        | the peer re-seeds the anchor at its live epoch on the next restart and silently partitions from its own group, deriving topics no member that stayed up is on                         |
| `appCursorStore` — a read position per topic, written as each drain finishes                                              | the peer re-reads its app history from the hub's oldest retained frame every restart, re-delivers what it already delivered, and has nowhere to notice the retention floor passing it |

Neither the anchor nor the cursor can be re-derived. The anchor sits at an epoch the live handle then
runs past, and MLS ratchets forward, so a rebooted handle can never re-export it.

The control store, MLS state and anchor slot share one host database. `build(op)` is speculative;
it returns the commit, candidate blob, entry bodies and complete invitation artifact. The peer
stores the exact framed payload before publishing and retries those same bytes after a crash.
For a permanent host build refusal, throw the exported `OperationRejectedError(reason)`.
The operation settles as `rejected`; this releases its revoke hold (other unsettled revokes
still hold sends) and lets subsequent operations run. A plain `Error` is treated as transient
and retried, leaving the intent queued and its revoke hold in place. Use that for temporary
storage or service failures, not an unauthorised operation.

`adopt(journal, expected, write)` is idempotent, compares the source identity and preserves sender
and receiver ratchet progress. It commits `AdoptionWrite.changes`, `mutationID` and any matching
anchor landed mark in the same transaction as the MLS state. Incoming and recovery adoptions use
that same transaction contract. The host resolves ambiguous state saves; the peer resolves an
ambiguous state-free `control.apply` through `lastMutation()`, pausing until read-back succeeds.

`INTERNAL_OPERATION_PREFIX` reserves `kumiai/internal/` operation IDs. Public enqueue refuses them with `TypeError`.
`InternalOperations` supplies the private producer. Host peer factories must forward `internalOperations` for automatic rotation.
Reusing an ID retained by an outcome, Welcome obligation, live build or matching spent marker throws `OperationRejectedError('Operation ID is retained')`.
Retrying an existing intent remains idempotent.

Control adapters use `migrateLegacyControl`, `closeControlBuild`, `consumeOwnOccurrence` and `executableOperations`.
`SavedControlCompatibilityError` identifies incompatible saved control data.
Control-store helpers include `applyChanges`, `applyResolved`, `controlAdoptionAllowed`, `controlSafetyHeld` and `controlSettled`.

`enqueue(request)` resolves once the intent is durable. `commit(request)` also waits for a landed
outcome in the current process. `outcomes()` reads durable results; `ack(id)` removes one after the
host handles it. Operation deadlines start at `enqueuedAt`, so restarting does not extend them.
Any unsettled operation with `revokes: true` holds retained app sends. The peer retains the newest
64 epochs of applied commits and external responses for replay and confirmation.

`deliverWelcome(obligation)` resolves when the delivery transport durably accepts the complete
artifact. Delivery is at least once and independent of local adoption; an obligation survives a
rejoin. Hosts must make repeated delivery safe.

Captured recovery uses `RejoinRecord` (format 2), reply v2 and candidate codec v3.
The durable record saves exact payload, publish ID, request key, candidate, source, target and authenticated capture before publication.
`RecoverySource<TTrust>` and `ResyncProof` are portable contracts. Ordinary `readRecoverySource()` returns identity-only `AdoptionExpected`.
Registry hosts use the concrete adapters in `@kumiai/mls-rpc`.

The responder captures a committed MLS snapshot and complete reconciled log prefix together.
`captureHead` is explicit null for an empty prefix, or an opaque nonempty string of at most 64 JavaScript characters.
The signed reply binds this head and the committed epoch authenticator.
Initial `expectedHead` equals `captureHead`. Capture, target and search origin remain immutable.
Only authenticated recapture can refresh `expectedHead`, including a lower head.
Encrypt the request key and candidate at rest.

Authenticated applied state decides whether saved attempt X was accepted. Log search supplies confirmation hints.
Same capture epoch and authenticator retries identical bytes, ID and candidate at the recaptured head.
A later epoch containing X's exact fresh cryptographic LeafNode proves acceptance. Identity or leaf index alone never suffices.
Adoption still requires bound confirmation at X's saved position and epoch.
Otherwise, one transition clears X and stores compact `accepted-unadoptable` facts with cumulative owed ledger tokens.
A fresh attempt replaces X's sole identity leaf under normal admission policy.
Later leaf absence permits policy-gated replacement of unconfirmed X, preserving obligations as `not-accepted` settlement.
Confirmed X retains accepted facts even after later removal.
Its settlement keeps X's saved `epochAfter` and own leaf digest. The floor advances to the authenticated recaptured epoch.

`recoveryEpochFloor` stores the highest authenticated capture epoch through first save, settlement, discard and restart.
Head ordering never rejects authenticated recapture. Stale epochs preserve X and retry, with backoff capped at 15 seconds.
Settlement omits retired request keys, candidates and payloads. Owned secrets are zeroised after proven commit.
At most one cumulative settlement remains per source incarnation.
Busy groups can repeatedly accept attempts then advance before confirmation. This remains a liveness residual.

Hub drops, delays, replays, tampering, junk and unknown versions mean non-delivery.
They never authorise durable safety holds, adverse settlement or deletion of owed work.
Re-encoded no-entry commits ignore the blob. Named-entry recognition uses the receiver's MLS and reference-validation predicate.
Failed copy recognition preserves the saved slot and unknown acceptance. Ordinary retries reuse exact saved bytes at a fresh head.
Only refusal of the authenticated commit itself authorises a terminal negative verdict. Blob-negative verdicts remain advisory through replay and caches.

The registry coordinator settles source app obligations and reversibly prepares opened work before switching incarnations.
Source teardown runs after proven commit and ownership release.
`RecoveryContinuationPort` retains the adopted record in source storage while the destination bootstraps, even after destination epoch advancement.
`RecoveryCompletion` settles accepted source operations as unknown once, then records missing reenact tokens after destination ledger verification.
Source outcomes, history and owed Welcomes remain serviceable. Destination state receives no source ratchets, applied rows, anchors or app cursors.

Unadopted legacy records retain every byte and retry with `legacy-recovery-record`; successor retirement in `@kumiai/mls-rpc` is the explicit exit.
Installed legacy continuations require independent installation proof. Automatic captured attempts use null-authorisation records.
`@kumiai/mls-rpc` supplies the registry crypto, leases and shared adaptive batching described above.
These tests prove phase-2 memory reconstruction. Child-process SIGKILL evidence belongs to phase 6.

For an authenticated Welcome newer than held state, stop and drain the peer before replacing the
group. The host's `seed({replace: true})` compare-and-sets the stored version and, in one root
transaction, installs the joined state, applies `readmissionChanges(snapshot)` and clears the
anchor slot. Open operations and rejoin become `unknown` outcomes; applied commits, responses and
the commit cursor are cleared. Existing outcomes and Welcome obligations remain. A new peer
captures the anchor at the joined epoch. An equal or older Welcome is `alreadyJoined`.
Hosts derive `judgeWelcomeAdmission`'s `held.forkHalted` from `forkHalt`, never from `recoveryUnavailable`.
Fork-halted tombstones refuse ordinary readmission.
With valid retained trust, a recovery-unavailable field alone permits an otherwise admissible Welcome into the next incarnation.
Missing, unreadable or empty-spent trust refuses seed as unavailable. Welcome and GroupInfo cannot reconstruct the spent set.

`controlSettled(snapshot)` must be true before host deletion. `abandon()` explicitly accepts loss
of open operations, rejoin and undelivered Welcomes; outcomes still need acknowledgement.

The hub is asked to retain both the commit log and the app log for **28 days** by default. Two days
below the reference hub ceiling, deliberately, so an upward override has somewhere to go: a hub
refuses a retention above its ceiling rather than clamping it, and a default sitting exactly on the
ceiling would make every upward override an outright refusal — leaving the peer not a subscriber of
its own commit topic. The two windows are aligned so there is no span in which a returning member can
rebuild its membership but not its messages.

## Durable safety holds

`ControlSnapshot.forkHalt` and `recoveryUnavailable` hold immutable, incarnation-scoped evidence.
Their first write atomically stores a `group:fork` or `group:recovery-unavailable` event.
Retirement and deletion retain old-incarnation evidence. Acknowledgement removes an event without clearing its field.
Identical field reapplication does not recreate an acknowledged event. There is no public field-clearing API.
`ForkHalt`, `GroupForkEvidence`, `GroupSafetyEvent`, `RecoveryUnavailableEvent` and `SafetyHold` are exported here and re-exported by `@kumiai/mls-rpc`.

Under either safety reason, peer sends reject with `SendNotAdmissibleError(reason)`.
Enqueue, direct crypto, registry mutation, resync, reauthorize and consumer `recover()` refuse with `GroupSafetyHeldError(reason)`; automatic recovery stops without error.
`reauthorize()` throws synchronously. Held crypto/resolver refusals latch the reason and retain the unprocessed frame and cursor for retry.
New opens, control publication and automatic recovery stop. Already opened handlers may finish.
Stored outcomes/events, opened-record restoration, committed Welcome delivery and existing live certified settlement remain serviceable.
Persisted certified settlement also finalises after restart under a safety hold, without opening crypto.

Peers latch self-detected evidence and held port refusals immediately.
Registry safety sinks synchronously hold live consumers before durable writes finish. Restart loads committed safety fields before network work.
`GroupSafety.events(key)` in `@kumiai/mls-rpc` supplies the complete durable safety history until acknowledged.
Its `ackEvent(key, id)` leaves safety fields intact. `AppOutbox.ackEvent` rejects stored safety events and ignores absent IDs.

Optional `onSafetyEvent` fires at most once for this peer's matching halt after proven persistence, outside locks.
It contains callback failures and promises no replay or notification for another writer's evidence.
A validated latch holds the current process through failed or ambiguous writes. Only proven commits survive restart.
A crash before writing can lose volatile host evidence, despite in-process storage retries.

`canMoveCurrent(inputs)` decides whether a device may move to another hub without rejoining (see `@kumiai/mls-rpc` Hub migration).
It refuses any hold, condition, active rejoin, known lag, unresolved publication or settlement and pending owner work.
An open fork notice refuses unless `allowOpenFork` is set, which overrides that predicate only.
A current move resets commit, checkpoint and app-topic positions in its transaction (app positions in the `@kumiai/mls-rpc` cursor store),
so the destination drain reads app topics from their oldest retained frame.
After lost spent trust, the exits are a successor group (new groupID) or, after total key and database loss, a fresh invite into the same group.

## Checkpoints and fork notices

Every eligible installation publishes a signed checkpoint on `checkpointTopic(recoverySecret)`.
The hub `authorize` hook must gate the checkpoint topic with the same rule as the commit topic.
Frames are at most 4096 bytes, strict Ed25519, and carry `keyHash`, `leafIndex`, `epoch`, `authHash` and `parentAuthHash`.
They name no DID: verifiers resolve the signer privately in their own retained roster fact.
Anyone who can derive the topic sees those fields, so frames reveal key hashes and epoch progress, not identities.

Publishing uses `retain: 'log'` without `expectedHead`: once per installation, then the exact current frame every 30 minutes (±20% jitter).
Drain is one frame per second, burst eight, retries capped at 15 seconds. Receive takes at most 32 frames, 128 KiB and 64 signature checks per turn.
After a full page the next receive turn starts at least 250 ms after that turn ends, so a hub cannot drive continuous intake.
Each group adds one checkpoint subscription and this publish traffic; no cross-group scheduler is included.
The hub's retained-log policy is the app's and hub operator's; peers request seven days.

A signer counts once per DID when its DID and key hash are in our retained roster fact before the split.
Same-key unequal statements are reported as `equivocations`. Remote input never induces signing.
Local facts cover the newest 256 installations; superseded facts expire seven days after local supersession or outside that set.

Detection limits: a fork is visible only when both branches' checkpoints reach this device within retention.
A hub that also withholds checkpoints, a split across separate hubs, or expired facts hide it. Detection never halts, switches or picks a branch.

A conflict opens or updates a `ForkNotice`: best-known `splitEpoch`, per-branch `authHash` and signers, this device's `deviceAuthHash`,
`atRisk` own messages, and `coverage` (`evidence`, `ownMessages`, `ephemeral`). Times are local clocks; hub timestamps are never used.
`fork-detected` replays until acknowledged. `fork-updated` fires only on material change, at most once per 30000 ms.
A notice closes after 86400000 ms with one branch active, or when the device switches branch.
Evidence stays within the 256-installation / seven-day bounds even while unacknowledged; acknowledgement never extends them.
Closed evidence expires at the earlier of acknowledgement plus seven days and those bounds.

### Branch abandonment

When a switch leaves epochs this device installed, `branch-abandoned` reports `epochs` (`{from, through}` or `'unknown'`),
the open `noticeID`, own message IDs (`ownMessages`), a count of others' messages (`othersSeen`), and `membersAdded`/`membersRemoved` on the abandoned branch.
Plaintext is not retained: the app resends its own messages from its copy, never others'.
Own-send IDs are journalled per epoch; others are counted, never stored. Ephemeral sends are never covered.
`coverage` marks `ancestry`, `ownMessages`, `othersSeen`, `membership` and `ephemeral` each `complete` or `partial`, with reasons `pre-journal-history`, `retention-gap`, `unknown-ancestry` or `ephemeral-uncovered`.
Unknown ancestry reports `'unknown'` without delaying the switch.

### Fork floor exception

With an open notice splitting at E, recovery may adopt the hub's branch below `recoveryEpochFloor`.
It needs an eligible, non-equivocating signer from our pre-E roster whose signed checkpoint at E differs from our fact,
a reply lineage binding that checkpoint to the offered state, and offered GroupInfo epoch F >= E whose `confirmedTranscriptHash` differs from our fact at F.
Retained facts store the installed `confirmedTranscriptHash`; checkpoints never publish it.
The check repeats for every capture, retry and restart. Only that attempt gets effective floor E; the ordinary floor never changes, and settling or abandoning it removes the exception.
F below our oldest fact, or in a retained-range hole (epochs crossed by external commit), stays `target-behind` until that branch reaches a retained epoch or passes our newest.
F >= E uses the notice's best-known split; a notice moving E earlier re-enables authorisation.
Expired evidence (seven days or the 256-installation bound) also leaves healing `target-behind`. Manual resync is the exit in every case.
No distinct-DID threshold applies, so two-member groups heal. A deliberately coherent fake GroupInfo plus checkpoint chain is an accepted insider residual:
the fake state stays the attacker's and honest members never confirm it.

Recovery requests carry `comparisonEpoch`: E for fork recovery, otherwise the newest retained epoch. It is cleartext on the rendezvous topic,
visible to the hub and subscribers with the requester DID and ephemeral key. Responders send only signed lineage from that epoch through F,
at most 256 frames, and the complete reply stays within 786432 bytes. That bound does not hold 256 maximum-size frames; a span that does not fit is not sent.

### Conditions

`GroupCondition` is `not-member` or `spent-set-corrupt`, separate from hard `SafetyHold`.
Precedence: hard holds > `spent-set-corrupt` > `not-member` > recovery-unavailable > pending.

`not-member` is diagnostic and non-terminal: an eligible responder's verified head, tree and ledger lack our DID.
It adds no send-admission refusal; recovery keeps retrying with capped backoff.
Former-member disclosure needs the requester's DID and key hash in a responder's retained earlier roster; replies carry public roster and ledger only.
That discloses history to any DID+key pair the responder once held, and nothing to never-seen or expired pairs.
A changed leaf never proves absence, so a present DID on an obsolete incarnation (old key) can stay pending.
Freshness is lineage-relative: same lineage needs a reply epoch above our newest installed epoch; a different lineage (unequal `authHash` or `confirmedTranscriptHash`) needs none.
Evidence (`NotMemberEvidence`) carries responder `responderKeyHash`, `epoch`, local `observedAt`, distinct `responderDIDs` and `responderCount`.
Any install, head-only reconcile or re-anchor clears it. Failure or a pending proof does not.
`no-reply` (nothing received) and `no-eligible-responder` (replies, none eligible) never prove removal.

`spent-set-corrupt` means a surviving store decrypted a missing or malformed spent set. An unreadable trust envelope stays recovery-unavailable.
Total key and database loss is not corruption: the app re-invites the device into the same group.

Apps should not dispose or delete on first evidence. Wait for another responder DID or for the condition to persist.
Disposal, deletion and re-invitation are app policy; corroboration is advice, not a protocol threshold.
`not-member` has no error class: it is a diagnostic condition, never thrown. `SpentSetCorruptError` (also re-exported by
`@kumiai/mls-rpc`, which throws it) carries the exact `key` when the throw site has one.

## Host notices for commit strands and recovery

`GroupPeerParams.onStrand` reports when the commit walk finds evidence that this peer is stranded.
One observation marks one stranded episode; further frames stay silent unless they provide strictly
stronger evidence. A successful recovery, including a bootstrap completed later, ends the episode.
The next strand starts a new one. A failed attempt leaves the episode open.
Ordinary strands persist in the commit cursor. Fork evidence persists in `forkHalt`, without creating a safety-derived strand or stranded cursor.
Notification deduplication is in memory, so restarting can repeat an observation.

Each `StrandObservation` names the stable commit-topic `groupID`, the frame's log `position`, the
peer's `localEpoch`, a `kind`, and a `confidence`. `claimedEpoch` comes from the cleartext header;
`commitDigest` identifies the commit bytes. Both are `null` for an unreadable future version.

| Kind                    | Confidence      | What the evidence establishes                                                                                                    |
| ----------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `own-unmerged`          | `authenticated` | Sender data identifies this device. Unrecognised copies diagnose and skip, preserving saved work and unknown acceptance.         |
| `past-epoch-divergence` | `claimed`       | Delivered bytes differ from local applied history. Skip without rewriting history or halting.                                    |
| `ahead`                 | `claimed`       | A frame's cleartext epoch is ahead of this peer. A commit-topic publisher can forge that claim.                                  |
| `unknown-version`       | `claimed`       | A frame's handshake or commit-frame version cannot be read by this build. Its epoch and commit bytes are unavailable.            |
| `retention-gap`         | `observed`      | The hub reports a gap beyond the covered commit cursor. The peer cannot prove the missing range contained no membership changes. |

Past divergence, including signed CAS losers, never creates a durable halt or frame-triggered recovery.
Unknown versions emit `upgrade-required` diagnostics and advance as poison.
Caught-up future app frames wait only within two epochs and for less than 30,000 milliseconds.
The age starts after commit-lane catch-up, so honest lag can exceed two epochs.
Host authenticator comparisons and genuine local storage invariants retain durable halt authority.
Historical halts remain immutable. Fork detection uses member-signed checkpoints (above) and never halts.

`GroupPeerParams.onRecovery` reports `started` and exactly one terminal event (`succeeded` or
`failed`) for each attempt. The event's `attemptID`, `groupID` and `trigger` (`automatic` or
`consumer`) stay the same. Failure reasons include `no-responder`, `renewal-required`, `refused`,
`unconfirmed`, `invalidated`, `deadline`, `bootstrap-failed`, `disposed`, `error`, `below-epoch-floor`,
`legacy-recovery-record`, `capture-authenticator-disagreement` and `target-behind`.
`error` includes the thrown value. Success means both the rejoin and ledger
bootstrap completed. If a rejoin landed but bootstrap failed, a later lane operation can finish it
and emit `bootstrapped` with that failed attempt's ID. This closes the stranded episode.

`invalidated` means the source re-check rejected a confirmed rejoin. Retry behaviour is unchanged.
Its `blockingPosition` identifies the blocking source-epoch frame, or is `null` for a gap or source-identity change.
Its `anchorRecovery` records whether anchor recovery held the peer at invalidation.
Repeated `invalidated` failures with `anchorRecovery: true` and the same non-null `blockingPosition` identify an anchor-gated livelock.
Captured recovery can reconcile authenticated applied state despite an unwalked source prefix.
Floor and legacy-record diagnostics preserve saved attempts and retry with backoff capped at 15 seconds.
`target-behind` identifies an authenticated recapture below X or its durable floor.
`capture-authenticator-disagreement` identifies unequal authenticators at X's capture epoch. Neither diagnostic halts the peer.
Failed requests zeroise locally owned keys. Proven attempt saves retain the key until settlement releases its live buffers.

For manual repair of an ordinary strand with valid retained trust and no fork halt, stop the peer and await `drained()`.
An authorised administrator removes the device's leaf and re-invites it with a fresh key package.
The device verifies and installs the newer Welcome through authenticated Welcome re-admission (D4).
That transaction resets control and anchor, settling open operations and the old rejoin as `unknown`.
It preserves existing outcomes and undelivered Welcome obligations. Consume the key package after persistence, then restart the peer.

`started` is dispatched asynchronously as the attempt begins, before any rendezvous reply or
terminal event is required. It can arrive while the attempt is waiting on a port call; an observer
that disposes the peer then ends the attempt with `failed` (`disposed`).

Automatic healing and calls to `recover()` share one in-flight attempt. Joiners get its result or
error; they do not start another attempt. Owed `reenact` entries are kept until the first
`recover()`, `commit()` or `replay()` that drains them. A direct `recover()` can therefore return
entries stashed by an earlier automatic heal. Durable `reenact` outcomes also retain the tokens
until the host acknowledges them.

`onStrand` and terminal `onRecovery` notices run after the producing commit-lane operation settles.
`started` is dispatched earlier. None is awaited; throws and rejections are swallowed. `onAppWindowPruned`
retains its existing behavior.

Peers require `sourceWire`, an immutable `SourceWireGate` for one exact group incarnation and
lifecycle generation. Managed hosts obtain it from `registry.sourceWire(key)`; standalone hosts
provide their own explicit gate. `onSourceRevoked` reports closure to the peer owner. Reconstruct
under fresh admission after proven rollback; old gates never reopen. Transports that defer a
fetch or publish internally must retain the originating gate and call `assertInvocation()`
synchronously immediately before their actual transport invocation. A submitted request may
settle after closure, but its continuation requires admission before initiating another call.
Device cleanup and retired obligation delivery use their separate host authority.

### Source quiesce and wire uses

Registry adapters may provide `GroupMLS.quiesceSource(transition)`. The returned
`QuiesceLease` exposes its source `key`, `transition`, `owner`, and idempotent `release()`.
Quiesce reduces contention. The durable-version submission fence supplies safety.
Portable adapters leave `quiesceSource` absent.

`SourceWireGate.assertInvocation(use?: WireUse)` checks captured source authority.
An omitted use means an ordinary invocation, refused with `GroupQuiescedError` while
quiesced. The allowed kinds are `authority`, `receive`, `fetch`, `checkpoint`, and
`settlement`. Non-transport guards use `authority`. Ordinary sends remain ordinary.
Receive and observation continue during quiesce.

Hosts that defer transport retain the original request object and call
`sourceWire.assertRequest(request)` immediately before invoking transport. The mux
records each request's use. Unknown request objects count as ordinary.

Admission contexts may expose `advanceExpected(token, tx)`. Call it with the actual
transaction under the root scope lock for a selected transition's own preparation write.
The provider derives `tx.isRoot()` and reports `tx.writeOutcome(groupID)`, with its
committed version captured under the commit lock. `tx.onWriteOutcome` notifies observers
when that outcome changes. A mutating root transaction advances the group version exactly
once, regardless of the number of rows written. A late proof retains that transaction's
version even after foreign commits. Failure, ambiguity, rollback, participation, or a
mismatched starting version permanently invalidates the token. Own writes never refresh
cached exemption rows. Call `settled(token)` when the transition settles to release that
token's checkpoint hold.

`GroupQuiescedError` carries the refusing source `key` and a `released` promise tied to
that lease. The peer parks an inbound commit until the matching lease releases, without
consuming the occurrence or reporting a port failure. Detached `assertRequest` calls are
supported.

### Retention-aware app drainage

Before eviction, removal or replacement makes source epochs unreadable, the peer settles relevant retained-log frames or durable explicit exemptions.
Coverage includes retained local ciphertext, fetched frames and pushes observed before the commit write is issued.
Hub gaps settle only missing bytes. Cursorless first fetches report `prefix-unknown`.
An arrival during an already-issued write remains concurrent with eviction, the explicit wire exposure.

The drain stages plaintext atomically without waiting for handler completion.
Delivery keeps its own ordered traversal and completion cursor; staging never invents delivery or completion.
Expired staged-only segments retain traversal across restart, and later segments wait for older eligibility frontiers.
Committed terminal removal or retirement uses ordered plaintext-only delivery for remaining staged records.

Every write validates observation health and durable versions synchronously at submission.
A relevant arrival or changed durable state aborts adoption and retries with `pending-app-drain` detail.
Fetch failure, stall, storage failure and capacity exhaustion never authorise dropping frames.
`appDrain()` remains available under stronger statuses; `retryAppDelivery()` retries immediately.
Retries back off from 100 ms to 15 seconds without an attempt limit. Readiness does not imply drain completion.

`keyRetention` is an authoritative construction-time snapshot, at most 32, and cannot change across replacement.
Retained-log handlers require durable pending storage, including plain function handlers.
Portable write dependencies must share one branded `DurableClock`, including captured writers and external host writes.

Only explicit host give-up waives frame coverage. Unknown extent or lost observation requires `skipAppDrain({ unknownExtent: true })`.
Finite decisions cover only their recorded interval. Durable abandonment notices replay until acknowledged, independently of exemption lifetime.
A suspended source rejects `dropAppFrame` with `GroupQuiescedError`; use `skipAppDrain` for durable give-up.
