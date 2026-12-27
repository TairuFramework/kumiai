# @kumiai/hub-protocol

## 0.14.0

### Breaking changes

- Errors have a `KM` code and a reason. `HubErrors`, `HubErrorReason` and `getHubErrorReason` replace `HUB_ERROR_CODES`, `HubErrorCode`, `hubErrorCodeOf` and `hubErrorFromCode`. `hubRetryKind` takes a reason.
- `HubStore` has new required methods for hub chains, path reads, discovery topics, key package limits and `storeID()`.
- A refused topic fails with `TOPIC_DENIED`. Other refusals keep `AUTHORIZATION_DENIED`.
- Empty and non-digit cursors are refused.
- `openWakeHint` throws `Malformed wake hint` for anything that is not a hint.

### Added

- Hub chains: `hub/v1/chain/*` procedures, and proofs and signed transitions on publish, subscribe and fetch.
- `discoveryTopic`, moved here from `@kumiai/rpc`.

### Changed

- A published payload can hold 5,471,232 characters and a key package upload 65,536. Upgrade hubs before clients.

## 0.13.4

### Patch Changes

- Publish against `@sozai/codec` 0.5, so consumers on the split get one copy.

## 0.13.3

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

- Exported functions, constructors, methods and contract members with two or more parameters now take one flat params object, with options folded into it. `AppFrameStorageError` keeps the `Error` shape of `(message, options)`, and `precedesSequenceID` stays positional as a comparator.

## 0.12.0

### Minor Changes

- Introduce the breaking 0.12 management tier across all fourteen packages. Lifecycle groups require registry-seeding controller logs and support membership and member-rooted capability bindings. ControllerLog proofs carry exact denial, removal and reset effects, with survivor grants and retained removal evidence. Effective-member quorum time, admission-only epoch caps and recovery knowledge retention replace the previous lifecycle contracts. Wire shapes, persisted projections, adapters and conformance doubles follow the new surface.

  Recheck lifecycle knowledge atomically when adopting recovery candidates, including adoption retries.

  Reject log events authored by tombstoned member incarnations after stale root settlements.

  Reject unauthenticated no-op log updates and bound replay and effect-claim verification work.

  Verify lifecycle envelopes in order so renewal and attestation can share a commit.

  Cascade chained leaves when their required holder grant loses member authority.

  Use one effective-member clock predicate and skip attestations beyond the author’s lease.

  `HandleAccess.replace(next, guard)` requires a guard that implementations run on the live handle under the replacement lock. New `retainsKnownEffects` and `guardedReplace`; recovery adoption and revoke replace through them, and hosts adopt authored commits through `guardedReplace`.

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

## 0.10.2

### Patch Changes

- The hub refuses a request over its per-DID or per-topic rate limit with `HUB_RATE_LIMITED` instead of enkaku's generic `EK01`, so a client can tell a transient refusal from any other handler error. `hub-protocol` exports `RateLimitedError`, rebuilt by `hubErrorFromCode`. `mls-hub` classifies it as retryable. A client matching `EK01` for rate limits must also accept `HUB_RATE_LIMITED`.

## 0.10.1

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

## 0.9.0

### Minor Changes

- Convert every remaining positional `HubStore` and `HubClient` method to a single named params object, and make `HubClient.publish` accept raw bytes.

  **Breaking (`@kumiai/hub-protocol`):** `HubStore`'s seven positional methods — `unsubscribe`, `getSubscribers`, `storeKeyPackage`, `fetchKeyPackages`, `countKeyPackages`, `storeLastResortKeyPackage`, `fetchLastResortKeyPackage` — now take a single params object each (`{ subscriberDID, topicID }`, `{ topicID }`, `{ ownerDID, keyPackage, notAfter? }`, `{ ownerDID, count? }`, `{ ownerDID }`, `{ ownerDID, keyPackage }`, `{ ownerDID }` respectively), matching every other `HubStore` method. Every implementor and conformance double must migrate. Pure signature reshape, no behavioral or wire change.

  **Breaking (`@kumiai/hub-client`):** `HubClient`'s five positional methods — `subscribe`, `unsubscribe`, `uploadKeyPackages`, `uploadLastResortKeyPackage`, `fetchKeyPackages` — now take a single params object each; `SubscribeOptions` is folded into `SubscribeParams`. `HubClient.publish` now accepts `payload: Uint8Array` instead of a pre-base64 string, and encodes it internally with standard Base64 (`toB64`) before sending — on-wire bytes are unchanged. Every caller must migrate.

## 0.8.0

### Minor Changes

- Constrain the `topicID` schema to `^[A-Za-z0-9_-]{43}$` — the 43-character base64url shape every
  topicID already has (`toB64U` of a 32-byte HKDF/SHA-256 output). (A safe syntactic superset: the
  canonical final-char subset is deliberately not pinned.) Applied to all six sites: the publish, subscribe,
  unsubscribe and topic/fetch params, plus the topic/fetch result frame and the receive channel frame. This guarantees
  every schema-legal `topicID` fits the fixed-size RFC 8291 wake-hint seal record; previously a
  JSON-escape-heavy 256-code-point string was `minLength`/`maxLength`-legal but unsealable. Narrowing
  an existing schema is a breaking change for any caller sending a value outside the new pattern, so
  it ships as a minor band move rather than a patch.

## 0.7.0

### Minor Changes

- wake notifications: sealed push pings for suspended devices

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

## 0.4.0

### Minor Changes

- All seven procedures move to `hub/v1/*`: `hub/publish` -> `hub/v1/publish`, and the same for
  `subscribe`, `unsubscribe`, `topic/fetch`, `receive`, `keypackage/upload` and
  `keypackage/fetch`. The first real revision of any of them is then `hub/v1/publish` rather than
  an irregular `hub/publish/v2` with an unmarked predecessor.

  Wire-breaking both ways: deploy the hub and every `@kumiai/hub-client` consumer together.
  `@kumiai/hub-tunnel` names no procedure directly and is unaffected.

- `StoredMessage.logPosition` — the place a log-class frame occupies in its topic's log, carried
  on the push as well as the pull. A delivery position and a log position are different sequences:
  a delivery position runs across all of a recipient's subscribed topics and skips its own frames.
  Without this field a live push could not advance a durable read position at all. Absent on
  mailbox frames, which have no place in any log — read the absence, not a falsy value.

## 0.3.0

### Minor Changes

- BREAKING: the `HubStore` contract gains retention classes and a stored head.
  - `PublishParams` gains `retain: 'log' | 'mailbox'` (default `mailbox`), `expectedHead` and
    `publishID`; `publish` returns `{ sequenceID, deduped }` and MUST NOT re-deliver a deduped
    publish.
  - `subscribe` takes a `SubscribeParams` object; stores must implement `fetchTopic` (serving a
    topic's log-class frames, in order, to a cursor) and `trim`.
  - `head` is stored state supporting compare-and-set, not a projection of the log; `trim` and
    depth bounds are log-class-only. The conformance suite — the contract a host implements — is
    the deliverable, now 24 clauses.
  - The `./conformance` subpath export is **removed** and the `vitest` peer dependency dropped;
    the suite now ships as the standalone `@kumiai/hub-conformance` package.
