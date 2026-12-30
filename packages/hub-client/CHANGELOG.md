# @kumiai/hub-client

## 0.14.0

### Breaking changes

- Hub refusals are no longer rebuilt as error classes: use `HubErrors.isDirect` instead of `instanceof`. Local errors are in `HubClientErrors`. `isRateLimited(error)` replaces `rateLimitCode(error)`.
- `ACCESS_DENIED`, `TOKEN_EXPIRED`, `AUTHORIZATION_DENIED` and a hub identity mismatch now end the connection. The new `isAccessDenied` matches them.
- `onAccessDenied` returns `Promise<boolean>`. Update the credentials, then return `true` to reconnect.
- `publishWithin` takes one params object.

### Added

- `authenticatedHub` on `createHubLike` verifies hub replies and gives access to hub chains. It can look up an unknown hub DID with `resolveHubDID`.
- `authenticatedHub` accepts `candidates`: several addresses for one hub.
- `info()` and pinning of the hub's store identity.
- `fetchTopic` accepts `liveHead`, and subscriptions accept `ownerSignal`.
- `checkStream(signal)` reconnects a silent HTTP receive stream.
- `checkHubCall` and `checkHubReceive` check the answers of a hub called through a plain Enkaku client.
- The HTTP client accepts a crypto provider.

### Fixed

- `createHubLike` refuses invalid hub replies with `HubProtocolError`.
- Subscription options survive a reconnect.
- A topic that the hub refuses is dropped instead of being retried forever.
- A subscribe that times out is sent again, and an opening in which every subscribe times out reconnects.

## 0.13.3

### Patch Changes

- Adopt the Sozai package split and centralise byte helpers. Move to @kokuin/token 0.8.

## 0.13.2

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

- Add the reconnecting device hub and its helpers: `createHubLike`, `CreateHubLikeParams`, `DeviceHub`, `DeviceHubReceiveOptions`, `DeviceHubReceiveParams`, `ReconnectingDeviceHub`; `computeBackoff`, `ComputeBackoffParams`, `createRequestPacer`, `RequestPacer`, `RequestPacerParams`, `HUB_REQUEST_PACE`, `rateLimitCode`; `createHTTPHubClient`, `CreateHTTPHubClientParams`, `CreateHubClient`, `CreateHubClientOptions`; `createSenderScopedHubView`, `SenderScopedHubViewParams`, `publishWithin`, `createPeerScopedHubView`, `PeerScopedHubViewParams`, `createBufferedPeerHubView`, `BufferedPeerHubView`, `BufferedPeerHubViewParams`, `BufferedPeerHubViewError`, `BufferedEpochInspection`; and `fetchHubInfo`, `FetchHubInfoParams`, `HubInfo`. All additions; existing exports are unchanged.

  `publishWithin` rejects with `TimeoutInterruption` from `@sozai/async` on timeout.

## 0.13.1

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

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.10.0

## 0.9.0

### Minor Changes

- Convert every remaining positional `HubStore` and `HubClient` method to a single named params object, and make `HubClient.publish` accept raw bytes.

  **Breaking (`@kumiai/hub-protocol`):** `HubStore`'s seven positional methods — `unsubscribe`, `getSubscribers`, `storeKeyPackage`, `fetchKeyPackages`, `countKeyPackages`, `storeLastResortKeyPackage`, `fetchLastResortKeyPackage` — now take a single params object each (`{ subscriberDID, topicID }`, `{ topicID }`, `{ ownerDID, keyPackage, notAfter? }`, `{ ownerDID, count? }`, `{ ownerDID }`, `{ ownerDID, keyPackage }`, `{ ownerDID }` respectively), matching every other `HubStore` method. Every implementor and conformance double must migrate. Pure signature reshape, no behavioral or wire change.

  **Breaking (`@kumiai/hub-client`):** `HubClient`'s five positional methods — `subscribe`, `unsubscribe`, `uploadKeyPackages`, `uploadLastResortKeyPackage`, `fetchKeyPackages` — now take a single params object each; `SubscribeOptions` is folded into `SubscribeParams`. `HubClient.publish` now accepts `payload: Uint8Array` instead of a pre-base64 string, and encodes it internally with standard Base64 (`toB64`) before sending — on-wire bytes are unchanged. Every caller must migrate.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.9.0

## 0.8.0

### Minor Changes

- Align the shared pre-1.0 version band to 0.8.0. The twelve packages move as one minor band
  (AGENTS.md); the `topicID` schema narrowing (`@kumiai/hub-protocol`) raises the band, so the
  remaining packages take a no-op minor to keep every package on the same minor. No functional change
  in these packages.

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

- Every hub procedure moved to `hub/v1/*` in lockstep with `@kumiai/hub-protocol`. A client on a
  pre-release build cannot talk to a hub on this one, and the reverse — deploy them together.

### Patch Changes

- Export `SubscribeOptions`, `FetchTopicParams`, `FetchTopicResult` and `ReceiveOptions`. All four
  appear in `HubClient`'s public method signatures, so a consumer could not name the argument or
  result type of `subscribe`, `fetchTopic` or `receive` without reaching into `lib/`.
- Updated dependencies:
  - @kumiai/hub-protocol@0.4.0

## 0.3.0

### Minor Changes

- Add the log-class publish and fetch surface (additive): optional `retain`, `expectedHead` and
  `publishID` publish fields, a `SubscribeOptions` retention field, and the
  `FetchTopicParams`/`FetchTopicResult` types.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.3.0
