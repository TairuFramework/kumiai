# @kumiai/hub-tunnel

## 0.14.0

### Minor Changes

- Activate hub-anchored groups through ordinary `createGroupPeer`. `createHubAnchoredGroup` (mls-rpc) creates and registers a controlled hub chain through a host `RegistrationStore`. Anchored peers seal with bound node identity, read only proved epochs, keep controller adoption duties across crashes and recover through delegated commits. `GroupPeer` gains `reconcileAdoptions()`. Unanchored groups keep their behaviour apart from source-qualified cursors.

  Breaking (0.14 band):

  - Every peer requires `logSource`, a stable host-owned log identity of at most 128 printable ASCII characters (`hub:<storeID>` or `loopback:<id>`). App and commit cursors are keyed by source, anchored cursors also by node authority, and a cursor from another source or authority is never reused.
  - Every saved `AnchorSlot` records its proved position.
  - Hub stores must implement `storeID()`, returned by authenticated `hub/v1/info`. Restart the hub when its database is replaced.
  - Hub-client gains `info()` and gates connections on the expected store identity. Subscriptions accept an optional `ownerSignal` that releases a local retain on abort without a wire unsubscribe.
  - Update custom stores, hubs and doubles against the revised hub and RPC conformance suites.

- Expose the authenticated hub-client chain capability with a pinned connection audience, byte conversions and connection replacement checks.
  Forward server reply signing and HTTP client verification, and export the protocol-derived request selector.
  Require host approval for hub identity changes and preserve subscription recovery for local reply authentication failures.
  Document live audience forwarding and the unsigned receive channel.

  `createHubLike` accepts either `CreateHubLikeParams`, which keeps its `createClient` form, or the new `CreateAuthenticatedHubLikeParams`.
  Hosts supplying their own client with `verifyReply` enabled also get the new authentication-error handling.
  Local `EK09 REPLY_IDENTITY_MISMATCH` errors count as access denials. Direct subscribe rejects authentication errors immediately, retaining the topic for reconnect or `retryNow()`.
  Call `unsubscribe` to drop a retained topic when no other subscriber holds it.

  Only a connection with a verified reply establishes the identity baseline and consumes its earlier approval.
  An approval granted after that connection's denial survives. Failed and unverified candidates preserve approval.
  The unsigned receive channel can still close the adapter or invoke `onAccessDenied` through an unverified refusal.
  Returning `true` permits whatever DID `getHubDID` returns until a connection verifies. Hosts must check the new DID themselves.
  Recovery hosts must repair `createClient` credentials or check the DID supplied by `authenticatedHub.getHubDID`.

  After a drop, `chain.audience` retains the last connection's DID until the next connection starts.
  Interrupted chain calls can reject with a connection-replaced error, a transport error or an abort error, without replay.

- Add chain transport fields across hub and group RPC surfaces.

  Carry signed rotation, handover and delegation transitions through storage, delivery and commit journals.
  Add proof factories for adapter publish, subscribe and fetch requests, including retries and subscription restoration.
  Define optional chain capability types in hub-tunnel. The hub-client adapter exposes the capability through its authenticatedHub parameter.
  Expose controller indexes and node status queries.
  Add hub error retry classification, subscription failure events and bound-fetch pacing hints.

- Replace bound member and commit read authority with cumulative exact-node possession. This breaking change to the 0.13.x declared-node and read contracts joins the coordinated 0.14 release: bound member publications must name the node that sealed their bytes, normal fetch supports exact-node or union reads, and fetch/receive envelopes carry stored node tags. Metadata follows the same authority, with permanent per-topic/node removal maxima and revision-checked read snapshots. Binding accepts any live proved node; ordinary publication retries recover their original receipt after node/proof checks and before liveness.

  Retain unproved pending rows without automatic acknowledgement until existing deletion policy removes them. Later proof releases only surviving rows, with no hard recipient storage quota. Mailboxes keep live completion or expiry.

  The hub contracts and caller-node forwarding do not activate bound peers. Peer activation still requires sealing-node capture, log-source-qualified app/commit cursors, anchored node-filtered drains and status-based sibling handling. Unbound traffic, rendezvous authority, explicit-parent rotation CAS, accepted rotation replay, witness eligibility and controller authority retain their existing rules.

  Hub stores must start fresh; there is no migration or old-schema reader. Do not open existing stores with the changed schema. This intent records a minor bump for all 16 public packages without applying versions or publishing.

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

- Require the Enkaku versions that protect running calls from duplicate request IDs.

- Release a write that still waits on the hub when its tunnel is torn down. Before, closing a tunnel while the hub did not answer a publish or a subscription waited for the hub request to end.

- Reject a past-epoch reply or session end for a request the dialer aborted or a session it retired with `RetiredFrameError`, and drop it as `retired-session` instead of reporting a decrypt failure.

- Update the noble packages (curves, hashes and ciphers 2.5, post-quantum 0.8) and the kokuin, sozai, enkaku and hozon packages.

  Breaking for `@kumiai/hub-http`: it now requires Hono 5, declared as a `hono` peer dependency, and moves to `@sozai/http-server` 0.3 and the matching Teikyo packages.

  `ts-mls` 2.0.0 declares exact peer versions of the older noble releases, so package managers can report a peer warning. To silence it with pnpm, allow the newer versions in `peerDependencyRules.allowedVersions`.

- Close tunnels on failed writes and retry a failed session-end once on reconnect. Replace closed directed clients on the next lookup.

- Handle and report failures that were silent or unhandled before.

  An `onEvent` or `onSessionEnd` callback that throws or rejects no longer stops a hub tunnel. The error goes to the logger, or to the console if logging is not set up.

  A peer-scoped hub view handles a hub subscription that fails to close.

  When the group lane rejects or throws before an adoption notice is delivered, the peer now passes that error to `onError`, and the original error is kept.

- Updated dependencies:
  - @kumiai/hub-protocol@0.14.0

## 0.13.4

### Patch Changes

- Adopt the Sozai package split and centralise byte helpers. Move to @kokuin/token 0.8.

## 0.13.3

### Patch Changes

- Add `createSharedHub` so group peers and directed tunnels can share one host receive lane per DID.
  Topic-scoped consumers retain independent acknowledgements and lifetimes, keeping control traffic and directed replies live together.

- Keep shared receive lanes live when traffic arrives for a disposed peer.
  Bound startup copies to live views and release excess copies without acknowledging durable mail or ending other consumers.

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
  - @kumiai/hub-protocol@0.13.0

## 0.12.2

### Patch Changes

- Add `ExpiredFrameError` and `precedesSequenceID`. An `Encryptor` rejects with `ExpiredFrameError` for a ciphertext whose key it no longer holds, and the encrypted transport acks that frame, reports a `frame-expired` event and drops it as `expired` instead of reporting a decrypt failure. A frame the hub sequenced after the session's first publish or delivered frame fails the session at once, with a session-end to the peer, instead of leaving it to its idle timeout.

## 0.12.1

### Patch Changes

- Add `DuplicateFrameError`. An `Encryptor` rejects with it for a ciphertext it has already opened, and the encrypted transport acks that frame and drops it as `dedup` instead of reporting a decrypt failure. A hub redelivers a frame whose ack was lost, and a ratcheting cipher cannot open it twice.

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

## 0.10.3

### Patch Changes

- Report a dropped session-end from another session as `frame-dropped` with the new reason `stale-session-end`. This happens when a peer ends a session and dials again before the other side's session-end arrives. Frames of any other kind from another session still report `session-mismatch`. The frame is still dropped and acknowledged as before.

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

- Acknowledge a hub delivery as soon as decryption spends its receive key. A decrypted frame the tunnel cannot deliver during teardown or inbox overflow is dropped instead of being redelivered undecryptable. Drain in-flight decrypts before closing the receive iterator, with a bounded timeout and observability events for timeout and hub acknowledgment failures.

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

- Align the shared pre-1.0 version band to 0.8.0. The twelve packages move as one minor band
  (AGENTS.md); the `topicID` schema narrowing (`@kumiai/hub-protocol`) raises the band, so the
  remaining packages take a no-op minor to keep every package on the same minor. No functional change
  in these packages.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.8.0

## 0.7.0

### Minor Changes

- Align the shared pre-1.0 version band to 0.7.0. The twelve packages move as one minor band (AGENTS.md); the did:kokuin (`@kumiai/mls`) and wake (`hub-*`) features raise the band, so the remaining packages take a no-op minor to keep every package on the same minor. No functional change in these packages.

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

- Commit-lane replay handling, anycast suppression, the durable-ack relay, and peer disposal.

  **Breaking.**
  - `classifyCommit` takes a single `ClassifyCommitParams` object —
    `{ header, sequenceID, commitDigest, state }`. `CommitClassifierState.appliedByEpoch` is
    `ReadonlyMap<number, AppliedCommit>`. `AppliedCommit`, `ClassifyCommitParams` and
    `digestAppliedCommit` are exported.
  - `ProtocolSurface.to` returns `Promise<Client<Protocol>>`; it is now gated on peer readiness like
    `protocol()`'s other three methods.
  - `@kumiai/rpc`'s hand-copied `createGroupBusServer` is deleted. `@kumiai/broadcast`'s
    `createBroadcastResponder` is the single implementation; it renames `handlers` →
    `requestHandlers` and gains an optional `@sozai/event` `EventEmitter` and a dispose-aborted
    `AbortSignal` in the handler context.
  - `MailboxHubEvents` is `EventEmitter<{ status: MailboxHubEvent }>`. Use
    `hub.events.on('status', …)` in place of `hub.events.subscribe(…)`; the returned unsubscribe is
    unchanged. `HubBase.events` is `readonly`, and `MailboxHubEventListener` is removed.
  - `@kumiai/broadcast`'s `subscribe` callback gains an optional second argument carrying the ack.
    `@kumiai/hub-tunnel` gains `HubReceiveOptions` and an optional `receive` scope parameter
    (additive — a double declaring fewer parameters stays assignable).

  **Security — a replayed commit is no longer a fork.** The commit lane proxied "a different commit"
  with "a different sequenceID". A hub re-publishing a genuine commit frame verbatim and serving the
  copy first made every peer read the original as the losing side of a fork: a heal, a rejoin, an
  external commit, and an app-lane anchor rotation for every member, once per replay, for bytes
  already delivered. `appliedByEpoch` now records a digest of the applied commit's bytes and
  `classifyCommit` answers `history` on a match. Genuinely different commits at one epoch still fork
  and still heal, lower sequenceID winning; the change only ever produces fewer heals than before. Not
  a general defence against a hub that reorders or withholds — it removes the replay route. Both
  conformance suites gain the complementary floor, `a re-published payload under a fresh publishID
  never lands below the original`; a store failing it is not conformant.

  **Anycast suppression fires only on a successful reply.** Any observed reply, errors included,
  previously marked a request replied, so one fast _failing_ responder suppressed every healthy one
  and the client timed out. `adaptBusHandlers` now validates bus-lane input against the protocol's
  declared JSON schemas — an invalid request rejects (which, per the fix, suppresses nobody) and an
  invalid event is dropped and logged. Live push and app-lane drain share the same validation.

  **The durable-acknowledgement relay is reconnected** between a peer's ack and the hub, and
  `@kumiai/hub-tunnel`'s transport now acks every frame its read pump handles, withholding only where
  the transport tears down first. Two visible consequences: mailbox entries that previously aged out
  unread are reclaimed, and a frame matching no listener and no sink is no longer acked, so it is
  redelivered after restart rather than silently dropped. `@kumiai/hub-conformance` gains opt-in
  `testAckConformance`, split into `testMailboxAckConformance` and `testLogAckConformance` so a
  subject with no readable log can take the redelivery clause alone.

  **A disposed `GroupPeer` refuses everything** — `dispatch`, `request`, `gather`, `to`, `commit`,
  `replay`, `recover`, `resync` — with `Peer is disposed`. Each previously failed its own way, `to()`
  handing back a live-looking `Client` over an aborted transport among them. `resync()` also now runs
  under the commit mutex, so a host calling it mid-commit waits rather than running two teardown/build
  cycles over one set of runtimes.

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

- `StoredMessage.logPosition` — the place a log-class frame occupies in its topic's log, carried
  on the push as well as the pull. Absent on mailbox frames, which have no place in any log — read
  the absence, not a falsy value.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.4.0

## 0.3.0

### Minor Changes

- BREAKING: the `HubLike*` types are renamed to `MailboxHub*` (`HubLike` -> `MailboxHub`, and the
  matching event types), and a new `LogHub` type is exported. The tunnel is mailbox-only by
  construction, so its publish params cannot carry the log-class CAS fields
  (`retain`/`expectedHead`/`publishID`) — a conditional publish through the tunnel is a compile
  error, not a silent degradation. `MailboxHub` and `LogHub` share a `HubBase` type for their
  common APIs, each adding its own `publish`, rather than `LogHub` deriving from `MailboxHub`.

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.3.0
