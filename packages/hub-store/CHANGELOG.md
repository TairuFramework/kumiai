# @kumiai/hub-store

## 0.14.0

### Minor Changes

- Activate hub-anchored groups through ordinary `createGroupPeer`. `createHubAnchoredGroup` (mls-rpc) creates and registers a controlled hub chain through a host `RegistrationStore`. Anchored peers seal with bound node identity, read only proved epochs, keep controller adoption duties across crashes and recover through delegated commits. `GroupPeer` gains `reconcileAdoptions()`. Unanchored groups keep their behaviour apart from source-qualified cursors.

  Breaking (0.14 band):

  - Every peer requires `logSource`, a stable host-owned log identity of at most 128 printable ASCII characters (`hub:<storeID>` or `loopback:<id>`). App and commit cursors are keyed by source, anchored cursors also by node authority, and a cursor from another source or authority is never reused.
  - Every saved `AnchorSlot` records its proved position.
  - Hub stores must implement `storeID()`, returned by authenticated `hub/v1/info`. Restart the hub when its database is replaced.
  - Hub-client gains `info()` and gates connections on the expected store identity. Subscriptions accept an optional `ownerSignal` that releases a local retain on abort without a wire unsubscribe.
  - Update custom stores, hubs and doubles against the revised hub and RPC conformance suites.

- Add chain transport fields across hub and group RPC surfaces.

  Carry signed rotation, handover and delegation transitions through storage, delivery and commit journals.
  Add proof factories for adapter publish, subscribe and fetch requests, including retries and subscription restoration.
  Define optional chain capability types in hub-tunnel. The hub-client adapter exposes the capability through its authenticatedHub parameter.
  Expose controller indexes and node status queries.
  Add hub error retry classification, subscription failure events and bound-fetch pacing hints.

- Add the `discovery` option to `createHub` and `createHandlers`. When it is set, only a DID may read its own discovery topic, and others may publish to it only while it is subscribed, within quotas and an optional `allowSender` hook. `HubStore.getDiscoveryOwner` is required and `subscribe` accepts `discovery`: custom stores, and wrappers that list store methods, must add both. `discoveryTopic` moves from `@kumiai/rpc` to `@kumiai/hub-protocol`: import it from there.

- Keep key package fetch limits in the hub store, so they survive restarts and hubs sharing a database share them. `HubStore.consumeQuota` is required: custom stores, and wrappers that list store methods, must add it. `createHandlers` now throws a `TypeError` for invalid `keyPackageFetchLimits`, including `Infinity` and a `windowMs` above one hour.

- Add hub chain authority and migration `3-hub-chain` for persistent chain state, bindings, proofs, rotations and controller adoption. `HubStore` gains ten required chain methods, a port change that hosts implementing `HubStore` must support. Add `hub/v1/chain/register`, `hub/v1/chain/bind`, `hub/v1/chain/prove`, `hub/v1/chain/info` and `hub/v1/chain/control`, with corresponding `HubClient` methods. Publish accepts optional `rotation`, `handover`, `delegation` and `proof` fields. Subscribe and topic fetch accept optional `proof`. Add `KM06 CHAIN_EXISTS`, `KM06 TOPIC_IN_USE`, `KM06 STALE_EPOCH`, `KM06 SUPERSEDED`, `KM05 NODE_UNKNOWN`, `KM06 CONTROLLER_STALE`, `KM02 EPOCH_KEY_MISMATCH`, `KM02 PROOF_REQUIRED` and `KM02 INVALID_STATEMENT`, all non-terminal in the hub-client adapter. Bound topics bypass the host `authorize` hook and use chain authority. Unbound topics retain existing authorisation and deduplication behaviour. Add `testHubChainConformance` for implementations and doubles.

  `createHandlers` now requires `serverDID` for proof audience verification. Migration `3-hub-chain` includes `hub_chain_heads` for collation-independent path heads and nullable node delegation bytes. Custom stores must preserve `ChainNodeRecord.delegation` and recheck publish and subscribe bindings atomically. Bound subscriptions pass `SubscribeParams.chain` with the authorised chain and topic kind.

  All five chain procedures consume the shared per-DID rate-limit budget before statement processing. Accepted rotation replays bypass limiters. Bound publishes, subscriptions and topic fetches consume their limits before chain authorisation. Unbound publish and subscribe retain host-first authorisation and existing limiter messages. Unbound topic fetch remains unthrottled.

- Bound chain-authority reads on member publishes and cache chain views in the server.

  Add `ChainRecord.version` and `getChainVersion`. Require `FetchTopicParams` expectations
  for scoped and live-head reads, including the chain version and exact reader proof tuple.
  Add optional `FetchTopicParams.expectedBinding`, including explicit null for unbound reads, validated inside the read snapshot.
  Reject stale expectations with `StaleViewError` and retry authorisation once in the server.
  Return `StoredMessage.binding` from fetch and pending reads in the same snapshot.

  Apply migration `5-hub-hot-path` for chain versions and persistent per-topic fences.
  Member publishes use shared chain locks. Registration and binding fence only their topics.
  The global publish sequence remains the hub-wide throughput ceiling.

- Replace bound member and commit read authority with cumulative exact-node possession. This breaking change to the 0.13.x declared-node and read contracts joins the coordinated 0.14 release: bound member publications must name the node that sealed their bytes, normal fetch supports exact-node or union reads, and fetch/receive envelopes carry stored node tags. Metadata follows the same authority, with permanent per-topic/node removal maxima and revision-checked read snapshots. Binding accepts any live proved node; ordinary publication retries recover their original receipt after node/proof checks and before liveness.

  Retain unproved pending rows without automatic acknowledgement until existing deletion policy removes them. Later proof releases only surviving rows, with no hard recipient storage quota. Mailboxes keep live completion or expiry.

  The hub contracts and caller-node forwarding do not activate bound peers. Peer activation still requires sealing-node capture, log-source-qualified app/commit cursors, anchored node-filtered drains and status-based sibling handling. Unbound traffic, rendezvous authority, explicit-parent rotation CAS, accepted rotation replay, witness eligibility and controller authority retain their existing rules.

  Hub stores must start fresh; there is no migration or old-schema reader. Do not open existing stores with the changed schema. This intent records a minor bump for all 16 public packages without applying versions or publishing.

- Add `KM04 TOPIC_DENIED` and `TopicDeniedError`. A subscribe or topic fetch on an unbound topic refused by the `authorize` hook or the discovery rule now uses it, and so does the stores' discovery refusal in `subscribe`. Other refusals keep `KM04 AUTHORIZATION_DENIED`. hub-client drops only the refused topic, without retry, and no longer ends the adapter. rpc and mls-hub treat the reason as a permanent refusal. `retryNow` now also drops a topic refused with `KM02 RETENTION_EXCEEDED`, as open and automatic retry already did. Unsubscribing from a topic the hub never accepted no longer contacts the hub.

- Add path-scoped reads and held delivery frames for chain-bound topics. `HubStore` requires `getChainView`, `fetchPending` and `listPendingChains`. `PublishResult.nodeID` preserves accepted tags on deduplicated receipts, and delivery reads populate `StoredMessage.nodeID`. `fetchTopic` accepts `scope` and `liveHead`, with durable path heads and exact visible removal gaps within the tombstone horizon. The `hub/v1/topic/fetch` wire request accepts `liveHead: true` for proof-authorised commit-head reads without subscription. `HubClient.fetchTopic` exposes the optional `liveHead: true` request option.

  Receive uses per-chain pumps, durable held rows and channel-wide credit, with no bound-frame resend on ack timeout. Both stores accept `tombstoneRetention` in seconds, defaulting to 30 days from original frame storage. Migration `4-hub-path-reads` adds receipt node tags, `hub_removed_frames` and `hub_topics.tombstone_floor`. Extend chain conformance with pending reads, tags, path visibility, gap horizons and live heads.

  `HubStoreErrorEvent` adds the `receive` member for fail-closed reporting and channel teardown on store failure. Exported `ClientEntry` requires `onProved`. Export `LiveMessage` for registry writers and client entries.

- Adopt ts-mls 2.0.0 and move the shared package band from 0.13 to 0.14.

  Persisted state uses codec v3. A v2 row is refused. Drop affected groups and recover or rejoin them.

  Standalone Add and Update proposals raise `StandaloneProposalRefusedError` with code
  `STANDALONE_PROPOSAL_REFUSED` at receipt, handle construction/restore, commit creation and commit processing.
  `decodeClientState` returns `undefined` for pending Add/Update proposals, treating the saved row as malformed. Drop that row.

  New `DecryptSenderMismatchError` reports disagreement between the authenticated sender leaf and the decrypted message sender.
  `readCommitHeader` accepts yield options.

  External recovery commits rejected by full-tree header validation now fail closed without a responder verdict, ending as `unconfirmed` rather than `refused/invalid`.

  `LeafBindingError` now surfaces raw where rc.13 wrapped it in a ts-mls `ValidationError`.
  Key package lifetime is clamped at the Unix epoch for early clocks.

### Patch Changes

- Upgrade hubs and all peers together with the matching Enkaku and Kokuin releases.

  ### Hub protocol and server

  In `@kumiai/hub-protocol`, local hub error classes now use `KM` category codes in `.code`. The old `HUB_` names lose their prefix and move to `.reason`. Remote refusals arrive as Enkaku `RequestError` instances with the category in `.code` and the exact reason in `data.reason`.

  Replace `HUB_ERROR_CODES`, `HubErrorCode`, `hubErrorCodeOf`, `hubErrorFromCode` and `HubErrorFromCodeParams` with `HubErrors`, `HubErrorReason` and `getHubErrorReason`. Pass a reason to `hubRetryKind`. For example, `HubErrors.isDirect(error, 'HEAD_MISMATCH')` identifies a publish that needs rebuilding.

  When `@kumiai/hub-server` refuses permission to publish, it now returns `KM04 AUTHORIZATION_DENIED` instead of `EK02`. If a host hook or store throws a public hub error, the caller now sees its message. Keep private details in the cause.

  ### Hub client, chain and tunnel

  `@kumiai/hub-client` exports `HubClientErrors` and `isHubReply(error)`, which is true for a request error that is not a connection or HTTP failure. A request timeout also returns true. Failures to open a connection carry `HUB_UNREACHABLE`, `HUB_OPEN_TIMEOUT` or `HUB_CONNECTION_REPLACED`, all `KM08`: the waiting request was not sent. A request that was sent before its connection was replaced fails with `KM09 HUB_REQUEST_INTERRUPTED`. Replace `rateLimitCode(error)` with the boolean `isRateLimited(error)`. It matches `RATE_LIMITED` and returns false for `EK01`.

  `isAccessDenied` no longer matches `FORBIDDEN` or `UNAUTHORIZED`. It matches `ACCESS_DENIED`, `TOKEN_EXPIRED` and `AUTHORIZATION_DENIED`. It also matches `REPLY_IDENTITY_MISMATCH` on a local `ServerAuthenticationError`.

  `@kumiai/hub-chain` exports `HubChainErrors` and `@kumiai/hub-tunnel` exports `TunnelErrors`. `RetiredFrameError` carries `KM02 FRAME_RETIRED`.

  ### RPC

  `@kumiai/rpc` exports `PeerErrors`. Peer retries count a closed connection as unanswered. When a session closes, pending directed client requests now reject with a `ConnectionError` (`EK09 CONNECTION_LOST`) instead of the string `'TransportDisposed'`.

  Both `@kumiai/rpc` and `@kumiai/hub-client` now treat an HTTP failure from a proxy as no answer. With `verifyReply`, the client receives `EK09 HTTP_OUTCOME_UNKNOWN`. Commit replay retries the same publish ID after an HTTP failure or a request timeout without waiting for a reconnect.

  `SendNotAdmissibleError.reason` now identifies the coded error. Read the previous value from `.detail`.

  `LogClosedError` carries `KM06 LOG_CLOSED`. `leaveLog()` rejects with `KM02 LOG_NOT_CLOSED` while the log is open.

  `CommitDeadlineError` carries `KM08 COMMIT_DEADLINE`. `HubActivationError` carries `KM01 HUB_ACTIVATION_FAILED`, or `KM06 HUB_ACTIVATION_INTERRUPTED` when its connection changed. When its cause shows that the registration may have reached the hub, it carries `KM09 HUB_ACTIVATION_OUTCOME_UNKNOWN`. When the cause is unavailable, it carries `KM08 HUB_ACTIVATION_UNAVAILABLE`. It keeps `.phase` and `.cause`, but registries no longer match the code of its cause.

  `peer.commit()` rejects with `KM09 COMMIT_OUTCOME_UNKNOWN` instead of a `KM08` error while its journal entry can still be replayed. `peer.recover()` rejects with `KM09 RECOVERY_INTERRUPTED` once a recovery that can still take effect exists. The original error is in `cause`.

  ### Device

  `@kumiai/device` exports `DeviceErrors`. Every error it throws has a `KM` code and a reason, and existing classes keep their names and messages.

  - `HubUnavailableError` is `KM08 HUB_UNAVAILABLE` when the call was not made and `KM09 COMMIT_OUTCOME_UNKNOWN` when a commit was already sent.
  - A commit that fails with an unavailable error while its journal entry is open now rejects with `KM09 COMMIT_OUTCOME_UNKNOWN`, and an interrupted `group.recover()` with `KM09 RECOVERY_INTERRUPTED`. Both are in `PeerErrors` from `@kumiai/rpc`, with the original error in `cause`.
  - A call made during a rejoin is `KM08 GROUP_REJOINING`. A call that the rejoin cut off is `KM09 GROUP_REJOIN_INTERRUPTED`.
  - A call on a group that the device was removed from is `KM02 GROUP_NOT_ACTIVE`. A call that the removal stopped is `KM10 GROUP_REMOVED`.
  - `HubChangingError` is `KM08 HUB_CHANGING` for a refused call and `KM09 HUB_CHANGE_INTERRUPTED` for a call that a hub change cut off.
  - `GroupForgottenError` is `KM05 GROUP_FORGOTTEN`, or `KM10 GROUP_FORGET_INTERRUPTED` for a call that `forget()` stopped.
  - A failed settlement hook is `KM01 SETTLEMENT_HOOK_FAILED`. Read the code of the hook's own error from `cause`.
  - Shutdown failures are a `ShutdownError` (`KM01 SHUTDOWN_FAILED`) instead of an `AggregateError`. Read every failure from `errors`, which is one flat list.

  Settlement no longer retries an error because its text contains `connection` or `transport`. A storage adapter must throw an `08` error when a lost connection means the operation did not run, and an `09` error when it may have run. Settlement retries both. A plain error is not retried, and neither is a `TypeError` that does not come from a network call: the group fails instead. `fetchHubInfo` now rejects with `KM08 HUB_UNREACHABLE` when its request fails, with the original error in `cause`. A failure of storage or of the hub no longer makes the device report an owed ledger entry as lost, and an owed entry that is replayed after a restart is reported only once while its receipt is stored. An attempt to commit an owed entry again no longer adds a second receipt for it. When three settlement passes in a row end at the commit deadline, `group.health().blocked.error` is `KM08 SETTLEMENT_STALLED` and the device logs an error, while it keeps trying. A `hubChanged` listener can now send and commit at once: the event fires when the group has started again, also when only `retryHubs()` starts it. A command whose rebuild cannot read storage rejects with that `08` error instead of `COMMIT_LOST`. After any error at a transaction commit, the device reads the group state from storage again. This fixes groups that stayed one epoch behind, and commits that were applied twice, when the connection was lost while the database applied the transaction. Custom hub registries must pass on the coded errors of `@kumiai/hub-client`.

  ### MLS

  `@kumiai/mls` exports `MLSErrors`. The following errors now carry a `KM` category in `.code` and the old code in `.reason`.

  - `GroupStateMismatchError` and `StandaloneProposalRefusedError`
  - `UnsupportedStateVersionError` and `UnsupportedCredentialError`
  - `UnsupportedEngineError` and `UnsupportedCiphersuiteError`

  `ControllerHeadUnavailableError.reason` changes from `'controller-head-unavailable'` to `'CONTROLLER_HEAD_UNAVAILABLE'`.

  For `CommitRejectedError`, `LeafBindingError`, `LeafLapsedError` and `RevokeProofError`, read the previous `.reason` value from `.detail`. The new `.reason` identifies the coded error. Use the new `isCommitRejectionReason` export to validate commit rejection details.

  ### MLS RPC and hub

  `@kumiai/mls-rpc` exports `GroupStateErrors`. On `MissingGroupMLSStateError`, `.code` now holds a `KM` category and `.reason` holds the old code. The check `error.code === 'GROUP_MLS_STATE_MISSING'` still compiles but never matches. Use `GroupStateErrors.isDirect(error, 'GROUP_MLS_STATE_MISSING')` instead. A replacement that its precondition refuses now fails with `GROUP_STATE_PRECONDITION_REFUSED` instead of a plain error with the same message.

  `GroupHandleRegistry` has a new `reload(groupID)`. Call it after a transaction that wrote the group state rejects at its commit, because the write may have been applied. It returns `{ dropped }` at once. The promise resolves when reads take the state from storage. It waits for running receives, for an open transaction of the group, and for received frames to be saved. It rejects if those frames cannot be saved with an error that is neither `08` nor `09`. `@kumiai/device` then fails the group with that error.

  The registry now allocates one sender generation per encryption. This changes the API:

  - `GroupHandleRegistry.encrypt({ groupID, plaintext, aad })` replaces `withSenderHandle`. Call it once for each message.
  - `HandleAccess` requires `encrypt(params)`. A custom access over a registry calls `registry.encrypt`.
  - Handles that the registry passes to callbacks, guards, preconditions and hooks cannot encrypt. `encrypt` rejects with `ENCRYPTION_RESTRICTED` of `MLSErrors`. This includes clones, groups built from such a handle by a commit, and handles passed to `seed` or `replaceHandle`.
  - `withHandle`, `withHandleReplacing` and `withHandleReplacingInTransaction` refuse a callback that moves the sender generation, before its state is saved.
  - `GroupHandle.restrictEncryption(permit)` in `@kumiai/mls` lets the owner of a handle reserve encryption for itself. `encrypt` then needs the same `permit`.
  - `withReceiveHandle` passes a `ReceiveHandle`, which cannot encrypt or be cloned. Its callback runs again if the cached state was replaced meanwhile, and can return `{ finish }` for work that must happen once.
  - `MLSEncryptorRegistry` requires `encrypt` instead of `withSenderHandle`.

  A send whose cached epoch is not the stored one now rejects with `GROUP_STATE_STALE` instead of a plain error, or with `GROUP_MLS_STATE_MISSING` if the group is deleted. `reload(groupID)` recovers the first, also when the cached state came from a transaction that rolled back.

  Instances of `GroupHandleConflictError` now have `.name` set to `'GroupHandleConflictError'` instead of `'Error'`.

  In `@kumiai/mls-hub`, `HubRetryableError` and `HubRefusedError` lose their `code` property. Read the original hub error from `cause`.

  ### Conformance suites

  `@kumiai/hub-conformance` now checks the exact reason. For public reasons it also requires the public marker on local errors. `@kumiai/rpc-conformance` now requires the reason `FRAME_EPOCH_MISMATCH` for frame epoch errors.

  `testGroupStateStoreConformance` and `testGroupStateScopesConformance` now test that racing sender reservations grant a range once, that a reservation stays when an open transaction rolls back, and that a save keeps a reservation made after its read. `@kumiai/device-conformance` runs these tests too. An adapter that passed before can fail them. The `@kumiai/mls-rpc` README lists the rules for a `GroupStateStore`.

- Support delegated recovery for hub-anchored groups using a short-lived permission from a current member. A rejoiner needs only rendezvous authority to publish its recovery commit. Hosts must prove at the recovered epoch and call `peer.reauthorize()` before resuming bound commit delivery. Delegations tolerate a responder clock up to 300 seconds ahead or 600 seconds behind the hub, less delivery time.

  This patch contains breaking host changes. Every MLS-backed peer now requires a durable `RecoveryJournal`. Replace the former parsed records and intents with opaque byte storage. Persist the envelope's immutable `identity` and `content`, preserve publication markers, and atomically retain abandoned identities when marking a record abandoned. Each write must be durable before it resolves. Positions must sort as plain strings in hub order, and each journal must belong to one hub. An abandoned record remains readable until explicitly cleared or replaced. Hosts may remove a group's rows when leaving that group.

  Custom `GroupMLS` implementations must add `discardRecoveryRequest()`; the existing `hubAnchor()` selects the delegated path. `createRecoveryRequest()` now receives a purpose (`rejoin` or `ledger`) and a key-retention deadline. `PendingRecovery` must expose `delegated` metadata and implement `signRotation()` and `onDiscarded()`; discard and request disposal must erase delegate keys. The supplied MLS adapter implements these changes and uses its injected runtime clock when issuing delegations.

  Custom hub stores must return the node's own `head` in `ChainNodeStatus`. Chain information reveals this head only to callers with a recorded chain or rendezvous proof. Update implementations and doubles against the revised hub and RPC conformance suites.

  Recovery saves the exact signed rotation and delegation before publication, replays accepted operations after restart and expiry, and retains uncertain attempts. Malformed records block recovery without blocking commit catch-up. An accepted but unconfirmed attempt is durably abandoned after its request key expires, allowing a fresh recovery publication while preserving the owed-entry intent.

  Each recovery block reports its error to the host once through `onRecovery`. A requested heal survives
  the block and resumes automatically after an operation reads the repaired row and lifts the last block.

- Answer `chain/info` node lookups from the versioned chain view cache, and open purge transactions only for topics that have expired frames. The conformance suites now pin node statuses to the chain version and cover purge selection.

- Update the noble packages (curves, hashes and ciphers 2.5, post-quantum 0.8) and the kokuin, sozai, enkaku and hozon packages.

  Breaking for `@kumiai/hub-http`: it now requires Hono 5, declared as a `hono` peer dependency, and moves to `@sozai/http-server` 0.3 and the matching Teikyo packages.

  `ts-mls` 2.0.0 declares exact peer versions of the older noble releases, so package managers can report a peer warning. To silence it with pnpm, allow the newer versions in `peerDependencyRules.allowedVersions`.

- Updated dependencies:
  - @kumiai/hub-protocol@0.14.0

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
