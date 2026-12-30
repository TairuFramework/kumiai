# @kumiai/mls-hub

## 0.14.0

### Breaking changes

- Delete key packages stored by 0.13: they use the old ciphersuite and are not replaced.
- `ensureStocked` and `ensureProvisioned` return results of `@sozai/result` 0.3: check `ok`, or call `orThrow()`.
- `HubRetryableError` and `HubRefusedError` have no `code`. Read the hub error from `cause`.

### Added

- Support for device identities with three keys.

### Fixed

- Large key package uploads are split, so a `target` above 50 works.

## 0.13.3

### Patch Changes

- Adopt the Sozai package split and centralise byte helpers. Move to @kokuin/token 0.8.

## 0.13.2

### Patch Changes

- Require an injected `now: Now` clock (from `@sozai/runtime`) wherever MLS and key-package APIs read the current time; none falls back to `Date.now()` or `createRuntime()`.
  `createGroup`, `joinGroupExternal`, `renewLeaf`, `commitInvite`, `addDevice`, `assertRecoveryBinding`, `createKeyPackageBundle`, `createLastResortKeyPackageBundle`, `mintLeafCapability`, `mintTrustedGrant`, `attestTreeTime` and `recoverySignerEligible` take `now`, and so do the mls-hub key-package pool and last-resort provisioner.
  `recoverySignerEligible` takes a millisecond clock instead of seconds, `attestTreeTime` takes `now` instead of `time`, and `assertBindingAuthorTime` takes a `{ controller, nowSeconds }` object.
  mls-rpc `createRecoveryBindingState` and `createVerdictJudge` take a required clock.
  hub-store, hub-tunnel and hub-server no longer export their own `Now` aliases and use the one from `@sozai/runtime`.

## 0.13.1

### Patch Changes

- Read MLS and hub wall timestamps and local deadlines from injected clocks.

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

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-client@0.13.0
  - @kumiai/hub-protocol@0.13.0
  - @kumiai/mls@0.13.0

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
  - @kumiai/hub-client@0.12.0
  - @kumiai/hub-protocol@0.12.0
  - @kumiai/mls@0.12.0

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
  - @kumiai/hub-client@0.11.0
  - @kumiai/hub-protocol@0.11.0
  - @kumiai/mls@0.11.0

## 0.10.1

### Patch Changes

- The hub refuses a request over its per-DID or per-topic rate limit with `HUB_RATE_LIMITED` instead of enkaku's generic `EK01`, so a client can tell a transient refusal from any other handler error. `hub-protocol` exports `RateLimitedError`, rebuilt by `hubErrorFromCode`. `mls-hub` classifies it as retryable. A client matching `EK01` for rate limits must also accept `HUB_RATE_LIMITED`.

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
  - @kumiai/hub-client@0.10.0
  - @kumiai/hub-protocol@0.10.0
  - @kumiai/mls@0.10.0

## 0.9.0

### Minor Changes

- Version-band alignment. The twelve packages in this repo share one pre-1.0 version band (same minor), so a minor landing in any of them raises the whole group together (see `AGENTS.md`). This cycle's feature intents bump `mls`, `broadcast`, `hub-protocol`, `hub-client`, `rpc`, `mls-rpc`, and `rpc-conformance`; this intent carries the remaining band members to the same minor.

  Of these, `hub-server`, `mls-hub`, and `hub-conformance` migrated internal call sites and the reference `HubStore`/`HubClient` doubles to the new params-object signatures (no exported-surface change of their own); `hub-tunnel` and `hub-wake` carry no source change this cycle and rise solely to keep the band aligned.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-client@0.9.0
  - @kumiai/hub-protocol@0.9.0
  - @kumiai/mls@0.9.0

## 0.8.0

### Minor Changes

- Align the shared pre-1.0 version band to 0.8.0. The twelve packages move as one minor band
  (AGENTS.md); the `topicID` schema narrowing (`@kumiai/hub-protocol`) raises the band, so the
  remaining packages take a no-op minor to keep every package on the same minor. No functional change
  in these packages.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-client@0.8.0
  - @kumiai/hub-protocol@0.8.0
  - @kumiai/mls@0.8.0

## 0.7.0

### Minor Changes

- Align the shared pre-1.0 version band to 0.7.0. The twelve packages move as one minor band (AGENTS.md); the did:kokuin (`@kumiai/mls`) and wake (`hub-*`) features raise the band, so the remaining packages take a no-op minor to keep every package on the same minor. No functional change in these packages.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-client@0.7.0
  - @kumiai/hub-protocol@0.7.0
  - @kumiai/mls@0.7.0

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
  - @kumiai/hub-client@0.6.0
  - @kumiai/hub-protocol@0.6.0
  - @kumiai/mls@0.6.0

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
  - @kumiai/hub-client@0.5.0
  - @kumiai/hub-protocol@0.5.0
  - @kumiai/mls@0.5.0
