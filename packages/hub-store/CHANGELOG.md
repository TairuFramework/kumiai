# @kumiai/hub-store

## 0.14.0

### Breaking changes

- Start with a new database. Databases from 0.13 cannot be used, and there is no migration.
- Stores implement the new required `HubStore` methods.

### Added

- Storage for hub chains, path-scoped reads and key package limits.

### Changed

- Purging opens transactions only for topics that have expired frames.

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

- Move to `@hozon/adapter` 0.3 and the latest hozon packages. `createHubStore` hosts must pass an adapter from the 0.3 line, which rejects a root transaction call inside an active transaction.

- Updated dependencies:
  - @kumiai/hub-protocol@0.13.0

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

## 0.10.1

### Patch Changes

- Add the durable Hozon-backed hub store.
