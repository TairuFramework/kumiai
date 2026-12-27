# @kumiai/hub-server

## 0.14.0

### Breaking changes

- Unbound topics are refused without an `authorize` hook. Pass `authorize: () => true` to keep them open.
- `createHandlers` requires `serverDID`, no longer takes `wake.schedule`, and throws for invalid `keyPackageFetchLimits`.
- `createWakeDispatcher` requires `canWake`: access is checked before every wake ping.
- A refused publish returns `KM04 AUTHORIZATION_DENIED` instead of `EK02`.

### Added

- Hub chains: only members with a valid proof can read and write the topics of an anchored group.
- Signed replies.
- The `discovery` option, which limits a discovery topic to its owner and lets others publish only while the owner is subscribed.
- Key package fetch limits that survive restarts and are shared between hubs on one database.

### Fixed

- A frame is no longer delivered twice when it arrives during the backlog.
- Access is checked again before each delivery that had to wait.

## 0.13.6

### Patch Changes

- Adopt the Sozai package split and centralise byte helpers. Move to @kokuin/token 0.8.

## 0.13.5

### Patch Changes

- Use @enkaku/http-fetch ^0.23.4 for bounded HTTP response decoding. HubClient forwards
  maxResponseBytes and maxEventBytes (each defaults to 16 MiB) and preserves fetch injection.
  Enkaku validates UTF-8, refuses redirects by default, and rejects unreadable responses.

  Export MAX_TOPIC_PAGE_SIZE (500) for topic request and response schemas and server defaults.
  The server applies that limit when omitted and rejects larger limits through request validation,
  so both memory and SQL stores return bounded pages over the wire. Key-package response arrays
  are capped at 10, matching the request maximum.

  Validate every HubClient request result and receive channel result against hub-protocol schemas;
  reject invalid results and error invalid receive streams with the exported HubProtocolError.
  It carries the procedure and validation issues without payload values, allowing hosts to recover
  promptly. Retain call metadata and channel controls.
  Correct the SSE byte-budget witness and remove the redundant upstream redirect-default test.

- Verify subscription reaping failures and recovery with immutable backing stores, and run storage conformance against the reaping decorator.

## 0.13.4

### Patch Changes

- Require an injected `now: Now` clock (from `@sozai/runtime`) wherever MLS and key-package APIs read the current time; none falls back to `Date.now()` or `createRuntime()`.
  `createGroup`, `joinGroupExternal`, `renewLeaf`, `commitInvite`, `addDevice`, `assertRecoveryBinding`, `createKeyPackageBundle`, `createLastResortKeyPackageBundle`, `mintLeafCapability`, `mintTrustedGrant`, `attestTreeTime` and `recoverySignerEligible` take `now`, and so do the mls-hub key-package pool and last-resort provisioner.
  `recoverySignerEligible` takes a millisecond clock instead of seconds, `attestTreeTime` takes `now` instead of `time`, and `assertBindingAuthorTime` takes a `{ controller, nowSeconds }` object.
  mls-rpc `createRecoveryBindingState` and `createVerdictJudge` take a required clock.
  hub-store, hub-tunnel and hub-server no longer export their own `Now` aliases and use the one from `@sozai/runtime`.

## 0.13.3

### Patch Changes

- Read MLS and hub wall timestamps and local deadlines from injected clocks.

## 0.13.2

### Patch Changes

- Fence unsubscribe with durable subscription generations across client connections.
  Every successful subscribe returns a new decimal-string generation, including refreshes of an existing subscription.
  Fenced unsubscribe accepts `expectedGeneration` and returns whether it removed membership.
  A stale fence leaves membership and pending deliveries untouched.
  Omitting the fence preserves unconditional cleanup and the legacy wire success response.
  `HubClient` exposes the returned generation and forwards the optional fence.

  WARNING: update custom `HubStore` implementations for the new return values and atomic fencing contract.
  `subscribe()` now returns `Promise<string>` and `unsubscribe()` returns `Promise<boolean>`.
  The conformance suite covers refresh, re-creation, matching fences and unfenced cleanup.

  Migration `2-subscription-generation` adds generation `"0"` to existing subscription rows and a persistent subscription counter.
  Upgrade all peers together. Clients must retain each accepted generation and pass it when removing that subscription.

## 0.13.1

### Patch Changes

- Add optional publish attribution, invocation hooks and SQL occupancy reporting for relay accounting.
  Attribution uses `{ account, actor, via: 'direct' | 'delegated' | 'group' }`.
  The default is direct attribution to the authenticated sender. Only a verified delegation yields delegated attribution.

  WARNING: return `PublishResult.outcome` and `storedBytes` from custom `HubStore` implementations.
  These fields are now required for storage accounting.
  Outcomes are `inserted`, `deduplicated` and `no-recipients`. Only inserted frames contribute stored bytes.
  The development memory store also returns these outcomes.

  Migration `1-attribution` adds payload sizes, nullable attribution columns and a persistent store ID.
  Legacy and unattributed rows attribute occupancy to `sender_did`.
  `occupancy()` and `storeID()` are optional storage hooks.
  `onInvocation` and `resolveAttribution` are optional server hooks, also accepted by the HTTP host.
  Existing delivery, retention and deduplication semantics remain unchanged.

## 0.13.0

### Minor Changes

- Adopt kokuin 0.7, enkaku 0.23 and teikyo 0.5.

  Controller log folds are asynchronous in kokuin 0.7, which changes these contracts:

  - `GroupHandle` is built with `await GroupHandle.create(params)`, and `deriveGroup` returns a promise.
  - `foldChain`, `foldControllerLog`, the registry and member-root helpers, `treeTime`, `isLapsed` and
    `recoverySignerEligible` return promises.
  - `HandleAccess.replace` takes a guard returning a promise, and implementations must await it.
  - `PendingRecovery.judgeVerdict` returns a promise.
  - `DIDMethodResolver.resolveMember` takes `{ subject, member }`.

  `GroupHandle.registry` and `sendAdmission()` stay synchronous. Control state is computed first and
  published together, so readers never observe a partial update.

  Hosts can pass a kokuin `crypto` provider through `GroupOptions`, `GroupHandleParams` and
  `CreateHubParams`. Verification caches are kept per provider. MLS cryptography is unchanged.

  A crypto provider failure now rejects from `verifyLedgerEntry`, and from the ledger paths that call it, with the provider's own error. It used to read as an invalid token, so `applyLedgerEntries` silently dropped an authentic entry.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.13.0

## 0.12.2

### Patch Changes

- Log receive ack timeouts at warning level with the recipient DID, outstanding frame and byte counts, and timeout duration. Log delivery pauses and streams ending with unacked frames at debug level under `['kumiai', 'hub-server', 'receive']`. Payloads and keys are never logged.

## 0.12.1

### Patch Changes

- `hub/v1/receive` now paces delivery by acks: at most `receiveWindow` frames (default 256) and `receiveWindowBytes` bytes (default 512 KiB) are in flight on a channel, and the ack loop runs from connect instead of after the backlog drain. Before, the drain wrote a whole backlog at once; `@enkaku/http-serve` drops an SSE session whose unread buffer passes `maxSessionBufferBytes`, so a backlog larger than that buffer, read by a slow client, ended the session on every connect before any ack landed, and the next connect redelivered the identical backlog. The channel is ordered, so for the window an ack releases its frame and every frame written before it: frames a client never acks (a topic it reads with `hub/v1/topic/fetch`, or one no consumer claims) cannot hold the window. A full window with no ack at all for `receiveAckTimeout` (default 15 s, restarted by every ack) is released whole and the drain goes on; the channel is not ended. Abort and eviction now also end a channel that is still draining. New exports: `DEFAULT_RECEIVE_WINDOW`, `DEFAULT_RECEIVE_WINDOW_BYTES`, `DEFAULT_RECEIVE_ACK_TIMEOUT`.

## 0.12.0

### Minor Changes

- Hub host seams and a purge race fix. Moves to `@hozon/db` 0.5, `@hozon/provider` 0.3 and `@teikyo` 0.4, whose minors are breaking, so the hub packages take a minor bump with them.

  - `hub-store`: `purge` no longer deletes a log frame published while the sweep runs. Log removal is bounded by the head read under the topic lock, and a topic with no head yet purges mailbox frames only. Previously, on Postgres, the first log publish to a mailbox-only topic could be deleted if it committed mid-sweep.
  - `hub-store`: the SQL store adds `purgeSubscriptions({ olderThan })`, which deletes subscriptions idle for longer than the window and returns exactly the rows it deleted. `createHubStore` and `getHubStore` return `SQLHubStore` (`HubStore & HubSubscriptionReaper`).
  - `hub-server`: the purge timer also reaps idle subscriptions when the store provides `purgeSubscriptions`. `HubPurgeOptions.subscriptionOlderThan` defaults to 90 days and is clamped to at least `olderThan`. Failures report through `onStoreError` with `method: 'purgeSubscriptions'`.
  - `hub-conformance`: new `testHubStorePurgeRaceConformance` export, for stores that run purge concurrently with publishes.
  - `hub-http`: `createHubServer` accepts `plugins`, composed after the hub plugin, so a host can serve its own routes beside the hub.

- Introduce the breaking 0.12 management tier across all fourteen packages. Lifecycle groups require registry-seeding controller logs and support membership and member-rooted capability bindings. ControllerLog proofs carry exact denial, removal and reset effects, with survivor grants and retained removal evidence. Effective-member quorum time, admission-only epoch caps and recovery knowledge retention replace the previous lifecycle contracts. Wire shapes, persisted projections, adapters and conformance doubles follow the new surface.

  Recheck lifecycle knowledge atomically when adopting recovery candidates, including adoption retries.

  Reject log events authored by tombstoned member incarnations after stale root settlements.

  Reject unauthenticated no-op log updates and bound replay and effect-claim verification work.

  Verify lifecycle envelopes in order so renewal and attestation can share a commit.

  Cascade chained leaves when their required holder grant loses member authority.

  Use one effective-member clock predicate and skip attestations beyond the author’s lease.

  `HandleAccess.replace(next, guard)` requires a guard that implementations run on the live handle under the replacement lock. New `retainsKnownEffects` and `guardedReplace`; recovery adoption and revoke replace through them, and hosts adopt authored commits through `guardedReplace`.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.12.0

## 0.11.0

### Minor Changes

- Align the remaining thirteen packages with kumiai's 0.11 version band.
  All fourteen packages share one pre-1.0 minor band, so the MLS dependency migration raises the whole group together.

  `@kumiai/mls-rpc` and `@kumiai/mls-hub` inherit the `@kumiai/mls` behaviour change.

  - `broadcast` and `hub-protocol` adopt `@enkaku/*` 0.22.1.
  - `hub-client`, `hub-server`, `hub-store`, `hub-tunnel`, `mls-hub` and `rpc` adopt `@enkaku/*` 0.22.1 and `@kokuin/token` 0.6.1.
  - `mls-rpc` adopts `@kokuin/token` 0.6.1.
  - `hub-server` also adopts `@kokuin/capability` 0.5.1.
  - `hub-http` adopts `@enkaku/*` 0.22.1, `@kokuin/token` 0.6.1 and `@kokuin/capability` 0.5.1.
  - `hub-http` also adopts `@teikyo/{access,enkaku,hozon}` 0.3.0, `@teikyo/rate-limit` 0.2.0 and `@sozai/http-server` 0.2.0.
  - `hub-http` moves to `@hozon/provider` 0.2.0 and `@hozon/db` 0.4.0 through its HTTP storage dependencies. The provider override is removed.
  - `hub-store` adopts `@hozon/db` 0.4.0 and `@hozon/{adapter,node-sqlite,postgres}` 0.2.0.

  These dependency moves include test dependencies where applicable.
  `hub-conformance`, `hub-wake` and `rpc-conformance` rise solely to keep the band aligned.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.11.0

## 0.10.4

### Patch Changes

- The hub refuses a request over its per-DID or per-topic rate limit with `HUB_RATE_LIMITED` instead of enkaku's generic `EK01`, so a client can tell a transient refusal from any other handler error. `hub-protocol` exports `RateLimitedError`, rebuilt by `hubErrorFromCode`. `mls-hub` classifies it as retryable. A client matching `EK01` for rate limits must also accept `HUB_RATE_LIMITED`.

## 0.10.3

### Patch Changes

- Add a `verifyToken` hook to `createHub` and await hub teardown. `WakeDispatcher.dispose()` now returns `Promise<void>`.

## 0.10.2

### Patch Changes

- Bound-leaf lifecycle and durable epoch-change log delivery.

  These patches break API and wire contracts. Kubun is the only consumer. The anchor version and `HANDSHAKE_VERSION` both stay at 1.

  Release order:
  - Release the kokuin capability child-expiry patch first.
  - Deploy hubs before or with peers.
  - Every lifecycle peer must run this release.

  **Lifecycle (`@kumiai/mls`)**
  - Groups can carry a controller. Its agents hold bound leaves that are verified against tree time, not a wall clock.
    - Genesis adds `controller`, `leafLifetime` and `trustedGrantLifetime`.
    - Creation, key packages and external joins accept a `ControllerBinding`.
    - `Invite.recipientDID` binds an invite to its recipient.
  - New lifecycle operations: `renewLeaf`, `removeLapsedLeaves`, `revokeWithProof` and `revocationOf`.
    - Helpers return speculative handles.
    - `confirmAdopted()` emits their control events once.
    - Ledger revocations are permanent.
  - `HISTORY_HORIZON` is 393,216 bytes. A commit passes only when its size after the commit is within the horizon or no larger than before it.
  - `assertFrameFits` and `FrameTooLargeError` bound every final frame.
  - New typed errors: `LeafBindingError`, `LeafLapsedError`, `RevokeProofError` and `InviteRecipientMismatchError`.
  - `foldEnvelope` takes a single `FoldEnvelopeParams` object.

  **Recovery (`@kumiai/mls-rpc`, `@kumiai/rpc`)**
  - A recovery is adopted only after counted confirmation through signed verdicts. This adds new rendezvous kinds.
  - Binding renewal uses `recoveryBinding` and `prepareRecovery`.
  - `applyRecovery` can return `{ renewalRequired: true }`.
  - `PendingRecovery` adds `epoch`, `confirmationKey`, `judgeVerdict` and `markBindingUnusable()`.

  **Durable log delivery (`@kumiai/rpc`)**
  - `GroupPeerMLSParams` requires an `AppOutbox` and `appOutboxLimit`.
  - Log dispatch resolves at durable acceptance. Delivery is at least once and in per-sender order, across epoch changes and restarts.
  - Hosts persist a commit cursor `{ position, epoch, stranded? }` through `getCommitCursor()` and `putCommitCursor()`.
  - `AnchorStore` holds `{ anchor, pending }`, a one-advance rotation record that is repaired at startup.
  - `HandleAccess.admission()` publishes a lock-free send snapshot.
  - `GroupPeer.commit` adds `holdLogSends`.
  - `publishRevokeProof` takes one `{ peer, mls, input, options }` object, with a host `serializeJournal` in `options`.
  - One live peer per group owns the outbox, the journal and the anchor store. To hand over, call `dispose()`, await `drained()`, then start the replacement.

  **Hub**
  - Every fetch result requires `gap: boolean`.
  - Log purge removes only a prefix of each topic, by position.
  - `AppWindowPruned.oldest` may be `null`.
  - New `retention-gap` strand kind.

  Full contracts: `docs/reference/` (mls-lifecycle, app-lane, lanes-and-retention, group-protocols).

## 0.10.1

### Patch Changes

- `createHub` accepts `replay` (a replay cache plus tuning) and forwards it to enkaku `serve()`, so a host can supply a persistent replay cache that survives a hub restart. The hub cannot be configured to disable replay checks.

## 0.10.0

### Minor Changes

- Ship in the 0.10 release band for acknowledged durable app-frame delivery. `@kumiai/rpc`
  adds opt-in at-least-once delivery of retained events, a pending-record port, handler frame
  identity, and retry and operator-drop behavior. `@kumiai/mls` adds staged decrypt and cleartext
  AAD reading; `@kumiai/mls-rpc` implements the atomic durable-open port. The conformance suite
  covers the new contract, and the remaining packages move together in the shared version band.

  **Breaking:** all app frames now use versioned AAD carrying authenticated log intent. 0.9 and
  0.10 peers cannot exchange app frames; a frame with the older bare-topic AAD is refused. Consumers
  implementing `GroupCrypto` must provide `frameAAD` and support the new `unwrap` options. Hosts opting in to
  durable delivery must atomically persist consumed-key state with each pending record, order
  handle saves, reject stale same-epoch writes, and avoid holding a database transaction while
  awaiting a peer or handle operation.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.10.0

## 0.9.0

### Minor Changes

- Version-band alignment. The twelve packages in this repo share one pre-1.0 version band (same minor), so a minor landing in any of them raises the whole group together (see `AGENTS.md`). This cycle's feature intents bump `mls`, `broadcast`, `hub-protocol`, `hub-client`, `rpc`, `mls-rpc`, and `rpc-conformance`; this intent carries the remaining band members to the same minor.

  Of these, `hub-server`, `mls-hub`, and `hub-conformance` migrated internal call sites and the reference `HubStore`/`HubClient` doubles to the new params-object signatures (no exported-surface change of their own); `hub-tunnel` and `hub-wake` carry no source change this cycle and rise solely to keep the band aligned.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.9.0

## 0.8.0

### Minor Changes

- Authorize `hub/v1/receive` delivery through the `authorize` hook, closing a gap where a group member
  removed from a topic kept draining that topic's backlog and live deliveries (the hook was never
  consulted for receive). Two new `AuthorizeRequest` variants — `receive` (coarse, at channel open)
  and `receive/deliver` (per frame, by topic) — are gated: the coarse check runs before any channel
  state is registered, and the per-frame check runs before every socket write, covering the backlog
  drain, buffered-live flush, and direct live delivery. Per-`(did, topicID)` decisions are cached for
  a configurable window via the new `receiveAuthCacheTTL` option on `CreateHubParams` and
  `CreateHandlersParams` (default 5000ms; `0` disables reuse; non-finite/negative falls back to the
  default). A denied frame is skipped and left pending (never auto-acked), redelivering on the
  recipient's next connect; a hook that throws fails closed and tears the channel down.

  Additive and backward-compatible: hubs created without an `authorize` hook deliver all frames as
  before. Consumers implementing `AuthorizeHook` should handle the two new actions.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.8.0

## 0.7.0

### Minor Changes

- wake notifications: sealed push pings for suspended devices

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.7.0

## 0.6.0

### Minor Changes

- **Breaking (`@kumiai/mls`):** `GroupOptions.cache`, `GroupOptions.resolver`, the matching
  `GroupHandle` params and getters, and the exported `populateCacheFromCredential` are gone. Nothing
  in the package ever read or wrote either one, so a consumer passing a cache was getting a
  passthrough that would report a miss for a document it had been told would be there.

  `GroupMember` now carries `longForm`, the resolvable form of `id` — the leaf's long form for
  did:peer:4, `id` itself for did:key — and `GroupHandle.findMemberLongForm(id)` looks it up by
  either form. That is what a consumer needing a member's DID document should use: it reads the
  signed leaf rather than an unsigned copy beside it.

  The rest of the band takes the minor because all eleven packages share one pre-1.0 version band.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.6.0

## 0.5.0

### Minor Changes

- Exactly-once ordered push delivery, and every store failure either coded on the wire or reported.

  **Breaking.** `HubStoreErrorEvent` is a discriminated union on `method` rather than a flat
  `{ method; did?; error }`. Each variant carries the subject its site has — `did` for `ack` and
  `fetchLastResortKeyPackage`, `topicID` for the new `getSubscribers`, neither for `purge`. A hook
  reading `event.did` unconditionally must narrow on `event.method` first.

  `hub/v1/receive` now buffers live pushes during the backlog drain and flushes them deduped before the
  channel goes live, so a frame published mid-drain is neither delivered twice nor out of order. All
  writes serialize through a bounded queue — over `receiveBufferLimit` (new `CreateHandlersParams`
  field, `DEFAULT_RECEIVE_BUFFER_LIMIT` 256) or on a write rejection the channel tears down and frames
  stay pending for redelivery. A `store.ack` failure no longer closes the channel, and an
  already-aborted receive signal runs cleanup instead of leaking.

  `createHandlers` and `createHub` take `onStoreError`, called at the four sites where the hub
  deliberately does not fail the request: the last-resort top-up read, an ack, the scheduled purge, and
  a failed subscriber read during publish fan-out. Those swallows are correct and unchanged — failing
  the publish would lose the live push permanently — but they are no longer silent. Unwired, they
  report through `@sozai/log` under `['kumiai', 'hub-server']`.

  Store failures on `hub/v1/unsubscribe` and the key-package fetch path now cross the wire with their
  hub code instead of arriving indistinguishable from a transport failure. On the spent-budget fallback
  the store error deliberately does not replace the client's retryable `HUB_KEYPACKAGE_FETCH_LIMIT`; it
  is attached as `cause`. `@kumiai/hub-protocol` gains `HUB_INVALID_PAYLOAD` / `InvalidPayloadError`
  for a malformed base64 publish payload.

- Key-package provisioning: last-resort slot, pool replenishment, and drain defence.

  **Security.** An authorized attacker within quota could drain a victim's key-package pool, after
  which the victim could not be added to any group until they re-uploaded. Closed on four fronts: a
  per-DID last-resort slot that is never consumed and sits outside the storage cap; per-DID caps
  (`maxKeyPackagesPerDID` 100, `maxSubscriptionsPerDID` 1000) that reject rather than evict; a
  per-target consumption quota (`maxPerTargetConsumed`, 60/window) so minting throwaway requester DIDs
  no longer amplifies a drain; and automatic provisioning in the new `@kumiai/mls-hub`, without which
  no DID had a slot at all.

  `@kumiai/hub-conformance` gains a clause that one owner's last-resort package is never served for
  another. **An existing store may now fail it**: every other clause exercises a single DID, so a read
  missing `AND owner = ?` passed them all. A fetch for BOB returning ALICE's package Welcomes ALICE,
  who derives the epoch secrets, while the ledger grants the role to BOB.

  **Breaking.**
  - `HubStore.countKeyPackages(ownerDID)` is a **new required method**. `storeKeyPackage` takes an
    optional `notAfter`; an expired entry must be neither served, counted, nor charged against the cap.
  - `KeyPackagePool.ensureStocked()` and `LastResortProvisioner.ensureProvisioned()` return an
    `AsyncResult` from `@sozai/result`. Read `.value`, or branch on `result.isError()` to carry on
    through an outage. A transient condition returns `HubRetryableError`; a settled refusal throws
    `HubRefusedError` with its wire code.
  - `@kumiai/mls-hub`'s pool and last-resort records carry `kind: 'ordinary'` or `kind: 'last-resort'`.
    `KeyPackagePoolStore` and `LastResortStore` were structurally assignable, so a host wiring one
    store to both got no diagnostic on the wrong half — under which a single-use ordinary package
    could be installed in the hub's reusable last-resort slot. The discriminant makes them mutually
    unassignable, and both callers re-check `kind` on every read since a store adapter rebuilding
    records from its own columns can drop the field where no compiler sees it. **A store MUST persist
    `kind` and return it unchanged.**

  **Added.** `@kumiai/mls`: `createLastResortKeyPackageBundle` (extension `0x000A`, explicit 90-day
  lifetime — ts-mls's ~15-day default made the slot read healthy while every join through it failed),
  `LAST_RESORT_LIFETIME_DAYS`, `encodeKeyPackage`/`decodeKeyPackage` and the private-half equivalents,
  `keyPackageRef`. `@kumiai/mls-hub`: `createLastResortProvisioner`, `createKeyPackagePool`,
  `processWelcomeFromSources`. `@kumiai/hub-protocol`: `hub/v1/keypackage/status` (caller's own depth
  only, takes no `did`), a `lastResort` upload flag, and four coded errors —
  `HUB_AUTHORIZATION_DENIED`, `HUB_KEYPACKAGE_QUOTA`, `HUB_SUBSCRIPTION_QUOTA`,
  `HUB_KEYPACKAGE_FETCH_LIMIT`. `@kumiai/hub-client`: `uploadLastResortKeyPackage`.

  **Host obligations**, silent if missed: retain a last-resort bundle's `privatePackage` across a
  Welcome, and re-upload before its lifetime elapses. The `LastResortStore` port holds secret key
  material and MUST scope every method by owner DID.

- The group moves to the 0.5 band. Every publishable package shares one meaningful version — the minor
  while pre-1.0, the major after. Trailing segments still diverge freely: a package taking a patch
  release on its own does not move anyone else.

  `@kumiai/mls-hub` publishes for the first time in this release, at the band version.

  **Breaking.** Two dead exports removed while the band break makes it cheap, both unreachable in
  practice:
  - `@kumiai/mls` no longer exports the `GroupSyncScope` type — referenced by nothing, here or in any
    consumer.
  - `HubClient` no longer exposes the `rawClient` getter. `HubClient` now has one method per
    `HubProtocol` procedure, and a caller needing the underlying `Client<HubProtocol>` already holds
    it — `HubClientParams` takes it in.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.5.0

## 0.4.0

### Minor Changes

- Every hub procedure moved to `hub/v1/*` in lockstep with `@kumiai/hub-protocol`. A hub on a
  pre-release build cannot talk to a client on this one, and the reverse — deploy them together.

- `AuthorizeHook` takes one discriminated `AuthorizeRequest` instead of positional arguments, and
  returns `AuthorizeDecision` (`boolean | { allow, reason?, code?, retryAfterMs? }`) instead of a
  bare `boolean`. Surface only, no new enforcement: of the six actions (`publish`, `subscribe`,
  `unsubscribe`, `topic/fetch`, `keypackage/upload`, `keypackage/fetch`) only `publish` and
  `subscribe` are dispatched to the hook today, and `code`/`retryAfterMs` are accepted but not yet
  wired to a caller.

  The `AuthorizeAction` type is no longer exported — narrow on `AuthorizeRequest`, or use
  `AuthorizeRequest['action']`.

- `hub/receive` now evicts an older channel for the same DID instead of refusing the newer one. A
  client reconnects because its connection broke, and the server learns that last: refusing on a
  stale receive writer turned away precisely the reconnect that had to happen, and the refusal
  arrived on a channel promise nothing awaited. Both channels belong to one authenticated DID, so
  a client can replace its own stale lane and nothing else. The evicted channel ends rather than
  errors.

- Dropped the unused `@kumiai/mls` and `@sozai/stream` dependencies. The MLS core in a blind hub's
  dependency closure was the wrong architectural signal as well as dead weight.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.4.0

## 0.3.0

### Minor Changes

- BREAKING (lockstep with `@kumiai/hub-protocol`): the store implements the new `HubStore`
  contract — log/mailbox retention classes, stored `head`, `fetchTopic`, `trim`, and class-scoped
  trim and depth eviction (a mailbox flood can no longer evict a group's commit log). A deduped
  publish is no longer re-fanned to subscribers.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.3.0
  - @kumiai/mls@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies:
  - @kumiai/mls@0.2.0
