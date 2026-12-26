# @kumiai/rpc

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

- `CommitJournal.clear` takes `{ publishID, outcome }` instead of a publish ID. `outcome` is `installed`, `rebuilding`, `lost` or `recovered`, so a journal can tell a lost commit from one that is being rebuilt. Every journal implementation must accept the new parameter.

- Close commit lifecycle gaps for hub chain peers.

  Add required `PendingCommit.onDiscarded`, called when this in-memory pending commit will never see `onAccepted`.
  This is not a hub refusal: a hub-accepted commit may still be discarded and later adopted via journal replay.
  Never attach durable cleanup to `onDiscarded`.
  Add required `PendingCommit.hubWitness`, which says whether the commit needs a controller adoption.
  Add `GroupMLS.hubController()`, returning the verified controller key, index and history.
  Export `readHubControllerHistory` from `@kumiai/mls`.

  Member removal, lapse removal and proof revocation accept an optional `hubHandover`.
  A removal that carries a handover still requires an admin committer.
  `SignedRotation.handover` carries the handover statement.

  `processCommit` accepts an optional `CommitTransition` with rotation, handover and delegation.
  It verifies the transition before persisting the commit and refuses a mismatch with `refusal: 'transition'`.

- Add the `discovery` option to `createHub` and `createHandlers`. When it is set, only a DID may read its own discovery topic, and others may publish to it only while it is subscribed, within quotas and an optional `allowSender` hook. `HubStore.getDiscoveryOwner` is required and `subscribe` accepts `discovery`: custom stores, and wrappers that list store methods, must add both. `discoveryTopic` moves from `@kumiai/rpc` to `@kumiai/hub-protocol`: import it from there.

- Add `@kumiai/hub-chain`, the hub chain primitives: chain, node and bound-topic identifiers, rendezvous and controller key derivation, and a strict Ed25519 codec for the seven chain statements. Group anchors may carry `hubGenesis` and `hubInitialController` keys, and the current hub controller key lives in a new `0xf104` GroupContext extension that members change only by appending one verified handover in a commit (`commitHubHandover`, `readHubControllerKey`). `CommitPolicyContext` gains `epoch`. `GroupCrypto` gains `hubEpochKey`, `signHubProof` and `signHubDelegation`, `GroupMLS` gains `hubAnchor`, and every mls-rpc pending commit offers `signRotation`. Both mls-rpc crypto paths refuse the `kumiai/hub-epoch-key/v1` exporter label. Hosts that implement `GroupCrypto` or `GroupMLS` themselves must add the new members. `publishRevokeProof` now takes any peer with `commit`. Groups carrying the hub anchor fields cannot include members on earlier versions, which drop the fields and derive a different recovery secret.

- Replace bound member and commit read authority with cumulative exact-node possession. This breaking change to the 0.13.x declared-node and read contracts joins the coordinated 0.14 release: bound member publications must name the node that sealed their bytes, normal fetch supports exact-node or union reads, and fetch/receive envelopes carry stored node tags. Metadata follows the same authority, with permanent per-topic/node removal maxima and revision-checked read snapshots. Binding accepts any live proved node; ordinary publication retries recover their original receipt after node/proof checks and before liveness.

  Retain unproved pending rows without automatic acknowledgement until existing deletion policy removes them. Later proof releases only surviving rows, with no hard recipient storage quota. Mailboxes keep live completion or expiry.

  The hub contracts and caller-node forwarding do not activate bound peers. Peer activation still requires sealing-node capture, log-source-qualified app/commit cursors, anchored node-filtered drains and status-based sibling handling. Unbound traffic, rendezvous authority, explicit-parent rotation CAS, accepted rotation replay, witness eligibility and controller authority retain their existing rules.

  Hub stores must start fresh; there is no migration or old-schema reader. Do not open existing stores with the changed schema. This intent records a minor bump for all 16 public packages without applying versions or publishing.

- Adopt the published Kokuin 0.9 and compatible Enkaku and Teikyo runtime dependencies.

  Keep MLS controller chains in their current generation after resets, preserving deterministic proof references and history budgets.
  Expose currentChainSegment for hosts constructing controller bindings.
  Canonicalise authenticated hub DIDs and signed requester and committer fields, including identities with X-Wing keys.

- Let a host close the log of a peer at one commit with the new optional `isLogClosed()`.
  A closed peer applies no later commit, starts no recovery and keeps logged messages in the outbox. `commit()` and `recover()` reject with `LogClosedError`.
  `peer.leaveLog({ read })` settles the journals locally and returns lost commits and owed entries.
  Recovery failures can have the new reason `log-closed`.
  Typed `GroupPeer` doubles must add `leaveLog()`.

- Add `releaseReenact(tokens)` to `GroupPeer`. A host calls it once it has durably taken over entries from `reenact`. They are then not handed out again, also after a restart. Reads and writes of the stored intent now run one at a time.

- For the upcoming coordinated 0.14 release, move the MLS implementation behind packages/mls/src/engine and replace public ts-mls types with kumiai-owned APIs. This intent supplements the existing 0.14 band intent; no release is published by this change.

  WIRE BREAK: kumiai's DHKEM ExtractAndExpand used extract label 'shared_secret' instead of RFC 9180 'eae_prk' since the 2026-06-21 setup. This is now fixed, and X25519 private keys are clamped at serialisation. Peers on old and new builds cannot open each other's Welcomes or HPKE-sealed recovery replies. All peers must upgrade together. Kumiai now interoperates with stock ts-mls.

  Persisted state uses the v4 engine envelope (engine ID 1, format 1). A v3 row raises UnsupportedStateVersionError. Old persisted groups do not restore: drop affected state and recover or rejoin. There is no legacy reader, compatibility path, rewrap or dual-read, per the no-legacy-data rule. This supersedes the earlier pending 0.14 intent's v3 codec description. GroupStateStore columns remain unchanged.

  Remove GroupHandle.state/context/create, raw-state restoreGroup, ClientState, encodeClientState/decodeClientState, sanitizeRatchetTree and mergeReceiveSecretTree. Use serializeGroupState, restoreGroupState, readGroupStateSummary, mergeReceiveState, clone and the public state accessors. processMessage accepts bytes only; DeserializedGroupState no longer exposes engine state.

  Use members(): TreeView for roster snapshots and recovery sourceTree values, GroupExtension { type, data } and numeric LeafCapabilities in place of vendor tree, extension and capability types. CommitPolicy receives IncomingChange with kind-discriminated proposals; CommitRejectedError.proposals uses IncomingProposal. Remove the vendor Proposal, ProposalWithSender, IncomingMessageCallback, defaultProposalTypes, defaultCapabilities and makeCustomExtension exports. GroupOptions.cryptoProvider, the ciphersuites provider option and the noble provider exports are removed; use the kokuin crypto option. Ciphersuite descriptor exports remain available.

  KeyPackageBundle contains branded publicPackage/privatePackage bytes and ownerDID. Replace the four key-package string codecs with keyPackageBytes/privateKeyPackageBytes, application base64 encoding where needed, and readKeyPackageInfo for identity, leaf signature public key, ciphersuite and lifetime; a non-basic credential throws UnsupportedCredentialError with its credentialType. Welcome inputs and welcomeKeyPackageRefs take bytes. Remove invite side-channel ratchet trees: Welcomes embed the tree, and Add commits require ratchetTreeExtension. GroupInfo retains its tree extension.

  makeMLSCredential returns identity bytes; didFromCredential accepts them. Replace createDIDAuthenticationService and its dependency types with validateMemberCredential. KUMIAI_KEY_RETENTION_CONFIG renames retainKeysForGenerations to retainGenerations (256), retainKeysForEpochs to retainEpochs (1), and maximumForwardRatchetSteps to maxForwardSteps (512).

  Biome restricts ts-mls imports in packages/*/src/** to packages/mls/src/engine/**, with four exact-file exemptions for independent peer fixtures in private testing packages; tests outside mls may use ts-mls only for independent peers, never kumiai engine state.

  Internal test infrastructure: add private unpublished @kumiai/mls-testing and @kumiai/rpc-testing packages, the published @kumiai/mls-rpc-testing package, plus a repo-wide test forbidding cross-package relative test imports.

  RPC conformance hosts must provide createBoundAdmission separately from createBoundRecovery. ConformanceBoundAdmission owns buildAdmission; ConformanceBoundRecovery no longer includes it, preserving independent admission authors and real recovery receivers.

  Self-removal proposal authoring requires a persist callback. It durably reserves and consumes its handshake generation before returning the frame.

  Rename the ciphersuite descriptor types to the stack abbreviation casing: KemDescriptor, KemKeyPair, KemEncapParams, KemEncapResult and KemDecapParams become KEMDescriptor, KEMKeyPair, KEMEncapParams, KEMEncapResult and KEMDecapParams.

  Functions with three or more parameters take one named parameters object. Changed public signatures:

  - `@kumiai/hub-client` publishWithin: `(sent, timeoutMs, peerDID, operation?)` -> `({ sent, timeoutMs, peerDID, operation? }: PublishWithinParams<T>)`, with PublishWithinParams exported.

  Export named type DecodedHandshakeFrame from @kumiai/rpc.

  ## Atomic opened-frame persistence

  Add `GroupStateStore.saveOpened` to atomically save the expected group state and an opened application frame.
  Extend storage conformance coverage for successful saves, stale versions and duplicate frame IDs.
  Move `createMemoryGroupStateStore` and `MemoryGroupStateStore` from `@kumiai/rpc-conformance` to the `@kumiai/mls-rpc-testing` package.
  The memory store supports listing and completing opened frames, with copied payloads.

  ## Group state transaction scopes

  Add the `GroupStateScopes` port and its reusable conformance suite.
  The private memory world shares the memory store's cells and supports transaction overlays, group write locks and lock timeouts.

  ## Group handle registry

  Add `GroupHandleRegistry` to `@kumiai/mls-rpc` over `GroupStateScopes` and `GroupStateStore`.
  Expose save, seed and delete hooks, a replacement precondition, and explicit `settled` and `refresh` operations.
  Preserve sender reservations, receive batching, staged opens and commit-time publication.

  ## Registry handle access and group crypto

  Add `createRegistryHandleAccess` and `createRegistryGroupCrypto` to `@kumiai/mls-rpc`.
  Support replacement preconditions, custom handle adoption, generic access refusals and a `beforeWrap` hook.
  Run the crypto, pending-frame and GroupMLS conformance suites over the registry and memory world.

  ## Registry ports and scoped persistence

  `@kumiai/mls-rpc` exports `GroupHandleRegistry<TScope>`, `createRegistryHandleAccess` and `createRegistryGroupCrypto`.
  The registry errors are `MissingGroupMLSStateError`, `GroupHandleConflictError`, `GroupStateUncertainError` and `NoPublishedAdmissionError`.
  `DisplacedGroupHandleError` reports crypto access after a handle's lineage changes.
  The host ports are `GroupStateScopes<TScope>`, `GroupStateHooks<TScope>` and `GroupStatePrecondition<TScope>`.
  Hook arguments use `GroupStateSaveInfo`, `GroupStateSeedInfo`, `GroupStateSeededInfo` and `GroupStateDeleteInfo`.

  BREAKING: `GroupStateStore` requires `saveOpened`, which atomically saves state and its opened pending record.
  A known frame ID keeps its first record.
  BREAKING: `GroupStateStoreConformanceParams<TStore>` is generic over the store and requires `listOpened`.
  `ConformanceGroupStateStore` requires `saveOpened`.
  BREAKING: `createMemoryGroupStateStore` and `MemoryGroupStateStore` are available from the `@kumiai/mls-rpc-testing` package instead of `@kumiai/rpc-conformance`.
  The memory store exposes `listOpened` and `completeOpened`.

  `GroupHandleRegistryParams<TScope>` accepts a `logger` with host context already bound and has no `deviceID` parameter.
  Registry methods take params objects: `readHandle({ groupID, fn, scope? })`, `withHandle({ groupID, fn, scope? })`,
  `withHandleReplacing({ groupID, fn, scope? })`, `withHandleReplacingInTransaction({ groupID, scope, fn, options? })`,
  `replaceHandle({ groupID, handle, scope?, requireNewerEpoch?, precondition?, guard? })`,
  `deleteHandle({ groupID, scope, expected?, authoritativeHandle? })`, `isPersistedEpoch({ groupID, epoch, scope })`
  and `seed({ groupID, handle, scope, replace? })`.
  The access factory's optional `adoptHandle({ handle, guard, precondition? })` callback also takes a params object.

  `@kumiai/rpc-conformance` exports `testGroupStateScopesConformance` with `concurrentBaseReads` and `concurrentTransactions` switches.
  `@kumiai/mls-rpc` depends on `@kokuin/crypto`, `@sozai/event` and `@sozai/log`.

  Registry final-review fixes:

  - `seed` refuses a handle at the same or an older epoch than the group's tombstone.
  - Delete preserves the store method receiver and publishes a tombstone only after a successful delete.
  - A `withReceiveHandle` callback that finishes after disposal starts rejects with the exported `GroupHandleRegistryDisposedError` and does not deliver its decrypt result. Its message is `Group handle registry is disposed`.
  - The scopes conformance suite requires read-your-writes. A transaction sees its just-written value, and the base scope sees it after commit. Base isolation during the transaction is checked only for stores with concurrent base reads.

  Classify malformed commit companions with MalformedCommitCompanionError and propagate local handle failures without advancing the commit cursor. Export sealCommitCompanion for every commit publisher. External joins always prune the replaced leaf closure, and restored historical token sets reject uncited extras.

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

- Send fewer hub requests when an anchored group starts and when it sends on a confirmed topic; a binding the hub loses while connected is now noticed at the next refused read or send, or at the next reconnect. A commit no longer rebuilds the peer twice, which could end a request early.

- Add `peer.catchUpCommits()`, which reads the commit log to its head and says whether every commit the hub held is applied: `current`, `stranded` or `closed`.
  The log counts as read to its head only when the peer has reached the highest head that the hub named during that read.
  The commit cursor has a new optional `unproven` field. App outbox stores must keep it.
  Typed `GroupPeer` doubles must add `catchUpCommits()`.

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

- Carry bounded controller chains in the encrypted commit companion and preserve them during commit replay.
  Validate chains through the operation-local head cache without changing recorded policy.
  Return verified chain cuts after successful application for host ingestion.
  The companion format requires a coordinated upgrade.

- Add callback-driven commit recovery, token reissue, result housekeeping and per-group recovery scheduling to RPC. Export the exact forward ratchet window error predicate from MLS.

- Keep the commit cursor correct in two rare cases.

  A commit whose companion data cannot be decoded is now treated like a commit with missing ledger entries: the peer moves on, remembers that it skipped a change, and `catchUpCommits` reports `stranded` until a recovery. Before, it could report `current`.

  After a crash between installing a commit and saving its cursor, the peer can now finish saving the cursor when the anchor store or the commit journal identifies the installed step. The pending record in the anchor store gains an optional `cursor` field. Hosts that validate stored records must accept it.

- Deliver logged events that another member sends right after a commit, before the peer that made or replayed the commit has subscribed to the new topics. The peer reads each new topic once in the background after its subscription is in place, and retries a failed read with backoff. `commit()` does not wait for this read and does not fail because of it. A read that is waiting for its subscription no longer reaches the hub after the log closes or the peer is disposed.

- Export `CONTROLLER_KEY_ALGORITHM` and `ControllerKeyAlgorithm` for hub controller keys. The wire value stays `Ed25519`.

- Support delegated recovery for hub-anchored groups using a short-lived permission from a current member. A rejoiner needs only rendezvous authority to publish its recovery commit. Hosts must prove at the recovered epoch and call `peer.reauthorize()` before resuming bound commit delivery. Delegations tolerate a responder clock up to 300 seconds ahead or 600 seconds behind the hub, less delivery time.

  This patch contains breaking host changes. Every MLS-backed peer now requires a durable `RecoveryJournal`. Replace the former parsed records and intents with opaque byte storage. Persist the envelope's immutable `identity` and `content`, preserve publication markers, and atomically retain abandoned identities when marking a record abandoned. Each write must be durable before it resolves. Positions must sort as plain strings in hub order, and each journal must belong to one hub. An abandoned record remains readable until explicitly cleared or replaced. Hosts may remove a group's rows when leaving that group.

  Custom `GroupMLS` implementations must add `discardRecoveryRequest()`; the existing `hubAnchor()` selects the delegated path. `createRecoveryRequest()` now receives a purpose (`rejoin` or `ledger`) and a key-retention deadline. `PendingRecovery` must expose `delegated` metadata and implement `signRotation()` and `onDiscarded()`; discard and request disposal must erase delegate keys. The supplied MLS adapter implements these changes and uses its injected runtime clock when issuing delegations.

  Custom hub stores must return the node's own `head` in `ChainNodeStatus`. Chain information reveals this head only to callers with a recorded chain or rendezvous proof. Update implementations and doubles against the revised hub and RPC conformance suites.

  Recovery saves the exact signed rotation and delegation before publication, replays accepted operations after restart and expiry, and retains uncertain attempts. Malformed records block recovery without blocking commit catch-up. An accepted but unconfirmed attempt is durably abandoned after its request key expires, allowing a fresh recovery publication while preserving the owed-entry intent.

  Each recovery block reports its error to the host once through `onRecovery`. A requested heal survives
  the block and resumes automatically after an operation reads the repaired row and lifts the last block.

- Recover groups automatically after lost decrypt state and expose recovery and activation health.
  Peers report an accepted hub proof through the new optional `onActivated({ epoch })` callback, and `peer.isActivated()` tells whether they may publish now.
  Typed `GroupPeer` doubles must add `isActivated()`.
  Keep owed ledger entries and unsent messages across recovery, and cancel recovery when the group stops.

- Use `@sozai/*` packages for timeouts, queues, retry delays, address parsing and byte comparison. The controller signer suite now refuses a key that is only the start of the expected one.

- Add durable controller adoption ports, security notices and a standalone coordinator.
  Reconcile journal, MLS history and hub evidence before requesting signatures or clearing duties.
  Keep signing outside the peer lane, revalidate before submission and retry pending work with bounded backoff.
  Scope obligations to their hub audience and drain started operations safely during disposal.
  Add reusable adoption store and durable controller signer contract suites.

- Require the Enkaku versions that protect running calls from duplicate request IDs.

- Export shared payload and KeyPackage upload caps. Derive HTTP request and session defaults from those caps, signed token expansion and a five-frame burst allowance. Bound topic-fetch responses with batched store reads and preserve authorisation across changing views. Continue RPC commit and app catch-up through byte-shortened pages without certifying coverage early. Extend store and log-hub paging conformance and signed HTTP boundary regressions. Require @sozai/codec 0.5.1, which decodes long base64 input without exhausting the stack.

- Update group port conformance fixtures to strict three-key device documents.

- Retry a commit that failed to apply in a group without a hub anchor and without `GroupCrypto.pending`. Before, nothing retried until the next commit or host call. An anchored peer without `GroupCrypto.pending` now also reads retained app events at startup and after a recovery rebuilds its runtime, so it receives events published while it was closed. A host without an `appCursorStore` reads the whole retained window on each start, as it already did for groups without an anchor.

- Report a recovery or ledger reply that is too large for one hub message. The member that made it logs the error instead of dropping the reply without a trace.

- `peer.reauthorize()` also covers topics whose subscribe request is still open. If the hub refuses that older request afterwards, the peer asks once more. Before, such a topic stayed refused until the next reconnect or `reauthorize()`.

- Require a per-group `RecoveryJournal` peer port. A recovery commit is recorded before it is published. Its confirmation is retried instead of publishing another. A restart abandons or finishes its own recovery commit. An unconfirmed publication is replaced after its request key expires. Owed re-enact entries survive restarts. Add the `RecoveryJournal` contract suite and a lineage check to the `GroupMLS` suite. The journal keeps the identities of abandoned recovery commits until the durable commit cursor passes them, so a cleared or replaced record never makes the commit walk report them as unmerged own work.

- Recovery no longer brings back a removed device in groups managed by their creator. `GroupMLS` has a new optional method, `trustedResponders()`. When it returns a list, a peer keeps waiting after a refused recovery reply, and it answers or confirms a recovery only when it has applied the whole commit log.
  Ports without the method behave as before. A host that wraps the port of `@kumiai/mls-rpc` must pass the method through.

- Send a group `request` or `gather` only after the hub acknowledges the caller's own subscription, so replies are no longer dropped right after an epoch change. The wait counts towards the call's timeout, and a call that ends while waiting is never sent. `BroadcastClient` accepts an optional `waitForReplies` hook for this.

- `timeoutMs` on a protocol's `gather` and `request` now counts from the call. Before, the call first waited for the peer to be ready without a limit, so it stayed pending while the hub was unreachable. A `gather` that runs out of time then resolves with `[]`, a `request` rejects with its usual timeout error. A call that ends while it still waits, for the peer or for its own subscription, is not sent. `BroadcastClient.request` accepts a `signal`. Calls without `timeoutMs` wait for readiness as before.

- Retry ahead-of-epoch inbox and ephemeral broadcast frames when the peer applies a commit.
  On unchanged topics, successful retries free receive credit without a reconnect.
  Frames still ahead no longer delay current traffic, and the retry limits apply only to unopened frames.

- Keep frames that land while the epoch runtime rebuilds on an unchanged topic.
  The inbound paths are reused across the rebuild, and frames opened during it are held and delivered to the rebuilt listeners.
  Before this, such a frame was acked and dropped, so a broadcast event sent right after a commit could be lost.

- Let a group peer recover by itself from a storage read that fails once.

  A failed pass over the commit log is now tried again after a wait that doubles up to one minute, until it works or the peer is disposed. A pass is the whole sequence from the journal replay to the delivery of app messages, and only a pass that completes all of it ends the retry. A missing ledger is asked for by the same retry. Before, a commit that arrived while a journal read failed was left until the next delivery or `replay()`. The same applies to unread messages when the app cursor store fails, and to the end of a rejoin that still waits for its ledger.
  An unanchored peer whose start fails with an `unavailable` or `outcomeUnknown` error before it opens its commit log starts again after the same kind of wait. Calls made in between still reject with the error of that start.
  `bootstrapped` is now sent once when the write that ends a rejoin was stored but its reply was lost. That case no longer starts a second rejoin.
  A peer that does not yet listen on the topics of its installed epoch does so in the next pass.
  A recovery that ends without the full ledger asks for it again by itself, also when the group is idle. A commit that arrives while a retry is due no longer causes a second ledger request.
  One failed load of the anchor store no longer blocks later anchor changes of a peer that holds no saved proof.
  An anchored peer whose `GroupMLS.readEpoch()` rejects with an `unavailable` or `outcomeUnknown` error during genesis verification verifies again after the usual wait of the lifecycle. The group stays blocked until then. Such a `HubActivationError` has `isTemporary` set. Every other genesis failure still stops the group.
  While a rejoin only misses its ledger, a commit delivery, a refused commit, a queued app message, a dropped app frame or a repaired recovery record starts no second rejoin.
  A pass no longer waits for a subscription that itself waits for the installed proof. It fails and is tried again, so the lifecycle can verify the group and install the proof.
  These failures are reported through the `kumiai.rpc` logger. An anchored peer still reports its lifecycle failures through its error handler.

- Update the noble packages (curves, hashes and ciphers 2.5, post-quantum 0.8) and the kokuin, sozai, enkaku and hozon packages.

  Breaking for `@kumiai/hub-http`: it now requires Hono 5, declared as a `hono` peer dependency, and moves to `@sozai/http-server` 0.3 and the matching Teikyo packages.

  `ts-mls` 2.0.0 declares exact peer versions of the older noble releases, so package managers can report a peer warning. To silence it with pnpm, allow the newer versions in `peerDependencyRules.allowedVersions`.

- Add `KM04 TOPIC_DENIED` and `TopicDeniedError`. A subscribe or topic fetch on an unbound topic refused by the `authorize` hook or the discovery rule now uses it, and so does the stores' discovery refusal in `subscribe`. Other refusals keep `KM04 AUTHORIZATION_DENIED`. hub-client drops only the refused topic, without retry, and no longer ends the adapter. rpc and mls-hub treat the reason as a permanent refusal. `retryNow` now also drops a topic refused with `KM02 RETENTION_EXCEEDED`, as open and automatic retry already did. Unsubscribing from a topic the hub never accepted no longer contacts the hub.

- Finish a pending recovery whose place in the commit log the hub has already deleted. Before, the recovery record stayed open forever and the device could neither commit nor recover. The device now completes the recovery if it had already adopted it, and otherwise drops it and can recover again. Anchored groups were not affected.

- Close tunnels on failed writes and retry a failed session-end once on reconnect. Replace closed directed clients on the next lookup.

- Handle and report failures that were silent or unhandled before.

  An `onEvent` or `onSessionEnd` callback that throws or rejects no longer stops a hub tunnel. The error goes to the logger, or to the console if logging is not set up.

  A peer-scoped hub view handles a hub subscription that fails to close.

  When the group lane rejects or throws before an adoption notice is delivered, the peer now passes that error to `onError`, and the original error is kept.

- Updated dependencies:
  - @kumiai/broadcast@0.14.0
  - @kumiai/hub-protocol@0.14.0
  - @kumiai/hub-tunnel@0.14.0

## 0.13.4

### Patch Changes

- Adopt the Sozai package split and centralise byte helpers. Move to @kokuin/token 0.8.

## 0.13.3

### Patch Changes

- Strengthen receive-lane, disposal, and own-frame regression coverage with typed fixture controllers and crypto delegates that support frozen dependencies.

- Schedule the automatic recovery retry when a recovery attempt throws (`onRecovery` reason `error`), as `no-responder`, `deadline` and `unconfirmed` already do. A peer stranded by an `ahead` or `fork-losing` frame has already stepped past that frame, so before this fix a quiet group never asked again and the peer stayed stranded. A `recover()` call that throws now also schedules the retry.

## 0.13.2

### Patch Changes

- Read MLS and hub wall timestamps and local deadlines from injected clocks.

## 0.13.1

### Patch Changes

- Filter directed inbox frames by Enkaku payload direction and client session so calls and replies reach only their intended consumer.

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
  - @kumiai/broadcast@0.13.0
  - @kumiai/hub-protocol@0.13.0
  - @kumiai/hub-tunnel@0.13.0

## 0.12.4

### Patch Changes

- A pushed retained-log frame is now opened before any later frame of the same group, on any topic. The live push used to only wake a retained pull, so a later live frame from the same sender could open first and advance the receive ratchet past the retained frame's generation; once its skipped key was evicted the retained frame failed with "Desired gen in the past" and was lost. Opens for a group now share one ingress queue across topics and epoch rebuilds, and a log push holds it until the pull has opened the frame. A pull that cannot reach the ledger now retries instead of completing.

## 0.12.3

### Patch Changes

- The app-log drain no longer opens frames the hub attributes to this member. A member reads its own retained frames back on a history pull, and MLS cannot open a message its own sender ratchet sealed, so each one was reported to the host as an open failure. They are now marked done at fetch, and the cursor passes them.

## 0.12.2

### Patch Changes

- Release anchor-rotation seal waiters with PeerDisposedError before draining transports during peer disposal.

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
  - @kumiai/broadcast@0.12.0
  - @kumiai/hub-protocol@0.12.0
  - @kumiai/hub-tunnel@0.12.0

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
  - @kumiai/broadcast@0.11.0
  - @kumiai/hub-protocol@0.11.0
  - @kumiai/hub-tunnel@0.11.0

## 0.10.9

### Patch Changes

- The app-lane anchor now rotates on a commit that Adds a leaf for a DID the roster already held — a stale-leaf replacement (Remove + Add of the same DID in one commit, `@kumiai/mls` 0.10.8). The DID diff could not see it, so the committer and every applying member kept the old anchor while the re-added member seeded at the post-commit epoch, and app frames went nowhere both ways. `RosterEntry` gains optional `admission` (the KeyPackage a leaf still holds from its Add); the peer rotates when an admission appears that the pre-advance roster did not hold. The rotation record persists it as `pending.admissionsBefore`, so a restart resolves it too; a record without it resolves as before. New export `detectLeafAdmission`. An ordinary path or Update commit only drops admissions and does not rotate.

  Upgrade `@kumiai/mls`, `@kumiai/mls-rpc` and `@kumiai/rpc` together. The rotation record is persisted before an advance and resolved after it, possibly after a restart: a record written while the port reported no admissions (rpc 0.10.9 over mls-rpc < 0.10.4 or mls < 0.10.9) holds `admissionsBefore: []`, and if it resolves after the port is upgraded, every leaf still holding its KeyPackage looks newly Added and the peer rotates on an ordinary commit while the rest of the group keeps the anchor.

## 0.10.7

### Patch Changes

- Update the `@enkaku/server` dependency range to `^0.21.4`.

## 0.10.5

### Patch Changes

- A fresh member whose first commit-log read holds the whole log (no hub gap) keeps its epoch floor covered, so its first log publication no longer triggers an automatic recovery and an extra epoch.

## 0.10.4

### Patch Changes

- Wait for an in-flight epoch rebuild before serving `dispatch`, `request`, `gather` and `to()`. A call that lands between teardown and the next epoch's build is now served on the new epoch instead of throwing `Unknown protocol`. A peer disposed during the wait rejects the call with `PeerDisposedError`, and an aborted `gather` resolves empty.

## 0.10.3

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

## 0.10.2

### Patch Changes

- Prevent commit deliveries from blocking peer initialization. Let disposal bypass stalled readiness while waiting for in-flight host ledger bootstraps, and stop seed work after disposal.

## 0.10.1

### Patch Changes

- Add in-place app delivery retry and resumed notifications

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

- Host handle access, in the same 0.10 band as durable delivery.

  **`@kumiai/mls-rpc` (breaking):** both factories take one shared `access: HandleAccess` in place of `handle` / `adopt` / `persist`; `simpleHandleAccess({ handle, adopt, persist })` builds it from the old parameters. A host with its own store implements `HandleAccess` (`epoch`, `read`, `mutate`, `replace`, `open`) and owns the lock, the transaction and the persist order. New exports: `applyCommit` for applying a received Commit inside a host transaction (it returns both rosters, the surfaced ledger entries, the committer, and `applied` / `advanced`), `deriveEntryKey`, `sealEntries`, `openEntries`, `createRecoveryPending` and `deriveRecoverySecret`. `createGroupMLS` takes an optional `recoverySecret(handle)` override; the default is unchanged, so existing groups keep their topics. Without `pending`, the simple adapter now saves the ratchet state after `wrap` and `unwrap`: a crash after `unwrap` and before the handler finishes loses that frame, and `pending` is the at-least-once path. `applyCommit` propagates resolver faults instead of reporting a refusal. A durable open reports a fault from the adapter's staging callback as `AppFrameStorageError`, so the frame is retried. `processCommit` answers `advanced: false` with the handle's epoch when the handle moved while entries resolved, and `bootstrapLedger` keeps a stored bootstrap when a host callback throws after the write.

  **`@kumiai/rpc` (breaking port change):** `GroupCrypto.epoch()` is a hint, and decisions use the epoch a locked port result reports. `exportSecret` returns `{ secret, epoch }`, `sealEntries` returns `{ sealed, epoch }`, `unwrap` results carry `epoch`, `processCommit` returns `{ advanced, epochBefore, epochAfter }`, and `GroupMLS` gains `readEpoch()`. `unwrap` throws `FrameEpochError { frameEpoch, handleEpoch }` for a readable frame at another epoch, before decrypting. App-frame retention, the drain, anchor capture, the commit walk and journal replay read the epoch under the handle lock instead of the hint. `isFrameAhead` and `isAppFrameStorageError` check by error name, so errors from a second installed copy of the package classify correctly.

  **`@kumiai/rpc-conformance`:** harnesses provide `setEpochHintOffset(offset)`, and clauses run with a lying hint in both directions. The `GroupMLS` shape gains `readEpoch`.

- `GroupMLS.rosterDIDs` → `rosterEntries` with per-leaf identity (breaking). `rosterDIDs(): Promise<Array<string>>` is replaced by `rosterEntries(): Promise<Array<RosterEntry>>`, where `RosterEntry` is `{ did, leafIndex, longForm }`. Entries are returned in ascending `leafIndex` order; `leafIndex` is stable while a leaf remains present and is reassigned by a remove/rejoin of that member; `longForm` is the leaf credential's long form when it carries one, else its `id` (never absent, not a resolvability guarantee).

  **Breaking:** the port rename and shape change hit the `@kumiai/rpc` `GroupMLS` port, the `@kumiai/mls-rpc` real implementation, and the `@kumiai/rpc-conformance` contract suite every implementation and every double must pass. `detectRosterChange` is unchanged — it keeps its `Array<string>` DID-set signature.

  Known coverage gap (documented, not implemented): the in-repo test double addresses removal by DID and cannot model removing one of two leaves the same DID holds, so the duplicate-DID-leaf-removal case is not covered by conformance. No filed consumer needs it today; the real `@kumiai/mls-rpc` implementation is already faithful via ts-mls.

### Patch Changes

- `gather` gains `onReply` (called once per accepted, attributed reply as it arrives) and `signal`
  (per-call `AbortSignal`; abort resolves with the replies collected so far, a pre-aborted signal
  resolves `[]` without sending). The rpc protocol surface forwards both and aborts its wait on the
  peer's initial readiness. Additive; existing callers are unaffected.

- Expose commit strand observations and recovery lifecycle callbacks. `started` is dispatched asynchronously when the attempt begins, before its terminal event and while a port call may still be pending. Recovery attempts are single-flight, and `recover()` may drain re-enact entries left by an earlier automatic heal. Future-version handshake frames with unknown kinds now trigger healing, failed request publishes throw instead of timing out, and a ledger bootstrap completed later returns the owed re-enact entries. Disposal waits for ledger bootstraps already in progress.

  `@kumiai/mls` persists accepted received commits and proposals, plus ledger bootstrap, before notifications; this option does not persist application-message receive ratchets. Persist must write atomically and must not call back into the same handle while its mutex is held. A rejection restores prior in-memory state and must leave storage unchanged. Host callback errors do not undo a durable advance.

  `@kumiai/mls-rpc` persists recovery handles before adoption; if adoption throws, a restart loads the new stored handle. It uses the MLS handle persistence boundary for commits and ledger bootstrap, reports durable advances even if a host callback throws, and expires and zeroes recovery request keys on timers without requiring another request.

- Updated dependencies:
  - @kumiai/broadcast@0.10.0
  - @kumiai/hub-protocol@0.10.0
  - @kumiai/hub-tunnel@0.10.0

## 0.9.0

### Minor Changes

- Add authenticated-data (AAD) binding to the group application-message cryptographic layer. The `GroupHandle.encrypt()` and `GroupHandle.decrypt()` methods now accept an optional AAD parameter, and the `@kumiai/rpc` `GroupCrypto` port's `wrap()` and `unwrap()` operations now accept AAD and `expectedAAD` respectively. Each application message and directed frame is now cryptographically bound to the topicID on which it is published; a frame sealed for one topic cannot be opened on another. The AAD comparison is performed before the message is decrypted, preventing a wrong-topic frame from consuming a ratchet generation.

  **Breaking change:** Pre-upgrade retained application history is invalidated on upgrade. The upgrade drain now enforces the topic AAD constraint and advances the durable cursor past legacy empty-AAD frames. There is no legacy-acceptance code path for frames without AAD.

  This change does not modify topic-ID derivation logic or the durable commit and recovery-topic infrastructure.

- Broadcast control frames now ride a dedicated `typ:'ctrl'` wire discriminator (`BROADCAST_VERSION` 2), freeing `data.kind` for application use. Previously, control replies/requests shared `typ:'event'` with app data and were distinguished only by an app-controlled `data.kind` field, so an application event whose own data happened to carry a colliding `kind` (e.g. `kind:'req'`) could be misclassified as protocol control traffic. Responder and client classifiers now key on `payload.typ`; `data.kind` is read only under `typ==='ctrl'` and is never inspected for app events.

  **Breaking:** frames encoded under `BROADCAST_VERSION` 1 are no longer decodable — `decodeFrame` refuses a stale wire version. The RPC app-lane drain's interim control-shape fallback (dropping replayed frames that merely looked like a control reply/request) is removed; drained frames are classified the same way live frames are, by `typ`, not by shape-sniffing `data`.

- Type `@kumiai/rpc`'s `ProtocolSurface` against the protocol's procedure map, closing its phantom type parameter. `dispatch`/`request`/`gather` are now keyed off the concrete protocol — `dispatch` accepts event procedure names with typed `data`, `request`/`gather` accept request procedure names with typed `param` and typed `result`, and `gather` returns `Array<GatheredReply<Result>>`.

  **Breaking:** the three methods now take a single enkaku-style config object instead of positional arguments — `dispatch(prc, { data })`, `request(prc, { param, ...options })`, `gather(prc, { param, ...options })`. Every call site must migrate. The `GroupPeer` and `GroupPeerParams` `Protocols` bound also tightens from `Record<string, ProtocolDefinition>` to `Record<string, GroupProtocolDefinition>`.

  `@kumiai/broadcast`'s `GatheredReply` is now generic over its value type (`GatheredReply<T = unknown>`); the default keeps every existing use valid (additive, non-breaking).

### Patch Changes

- Updated dependencies:
  - @kumiai/broadcast@0.9.0
  - @kumiai/hub-protocol@0.9.0
  - @kumiai/hub-tunnel@0.9.0

## 0.8.0

### Minor Changes

- Align the shared pre-1.0 version band to 0.8.0. The twelve packages move as one minor band
  (AGENTS.md); the `topicID` schema narrowing (`@kumiai/hub-protocol`) raises the band, so the
  remaining packages take a no-op minor to keep every package on the same minor. No functional change
  in these packages.

### Patch Changes

- Updated dependencies:
  - @kumiai/broadcast@0.8.0
  - @kumiai/hub-protocol@0.8.0
  - @kumiai/hub-tunnel@0.8.0

## 0.7.0

### Minor Changes

- Align the shared pre-1.0 version band to 0.7.0. The twelve packages move as one minor band (AGENTS.md); the did:kokuin (`@kumiai/mls`) and wake (`hub-*`) features raise the band, so the remaining packages take a no-op minor to keep every package on the same minor. No functional change in these packages.

### Patch Changes

- Updated dependencies:
  - @kumiai/broadcast@0.7.0
  - @kumiai/hub-protocol@0.7.0
  - @kumiai/hub-tunnel@0.7.0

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

- A commit delivery queued behind the commit mutex when `dispose()` ran is now refused. `dispose()`
  awaits `settled`, never the mutex, so such a delivery used to resume against a torn-down peer and
  rebuild its epoch — fetching the commit topic from a peer its host had already disposed. Refused
  silently, unlike every host-facing entry point: an inbound delivery has no caller to tell.

- A rendezvous reply whose timer fired before `dispose()` no longer publishes after it. Both
  responders — `handleRecoveryRequest` and `handleLedgerRequest` — schedule a `setTimeout` whose
  callback removes itself from its pending set before awaiting the MLS seal, so `dispose()`'s
  `clearTimeout` sweep could not reach one already in flight, and a sealed GroupInfo or the group's
  whole sealed ledger could go out from a torn-down peer.

- Updated dependencies:
  - @kumiai/broadcast@0.6.0
  - @kumiai/hub-protocol@0.6.0
  - @kumiai/hub-tunnel@0.6.0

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
  - @kumiai/broadcast@0.5.0
  - @kumiai/hub-protocol@0.5.0
  - @kumiai/hub-tunnel@0.5.0

## 0.4.1

### Patch Changes

- `LostCommit` now carries the lost entry's `journal` — the host's own blob, the same one
  `adoptJournalled` receives when a commit lands.

  Both obligations a lost commit creates are about a specific operation the host started: re-issue
  the right tokens, or tell the user which action did not happen. The peer held nothing that named
  it — the `build()` closure died with its process, and a `ledger` commit's tokens are the work, not
  the request — so a host could learn only that _something_ was lost. For a `remove` that is the
  security-relevant case, and it was exactly the one with no tokens to identify it by.

  Hosts consuming `lost` see one new field; nothing constructs `LostCommit` outside the peer.

## 0.4.0

### Minor Changes

- App messages now reach a member that was offline when they were sent. A procedure declaring
  `retain: 'log'` publishes to a retained, pullable log; ephemeral events and all RPC stay on the
  live lane. `defineGroupProtocol` carries the declaration.
  - App topics derive from the epoch of the last roster change rather than the live epoch, so a
    topic holds constant while the group talks and rotates only on membership change. The anchor
    is persisted through the new `AnchorStore`, never re-derived.
  - On reconnect a peer drains each segment from its durable read position (`AppCursorStore`),
    interleaved with the commit walk. `onAppWindowPruned` reports a retention floor that passed
    the read position.
  - New `onReceiveEnded` reports a push lane that ended and will not restart. Unhandled, it — and
    `onSubscribeFailed` — report through `@sozai/log` at error rather than being swallowed.
  - Directed RPC now opens each inbox frame once, through a shared per-topic open path, instead
    of racing one per-message ratchet key between the acceptor and each directed client.

  `GroupCrypto` gains `sealEntries`/`openEntries`, and `GroupMLS.readCommitHeader` also reports
  `external`. A host supplying the `mls` port must now also supply `AnchorStore`, `AppCursorStore`
  and `CommitJournal`; the type enforces it.

- `GroupCrypto.exportSecret(label, length?)` — `label` is no longer optional, and an
  implementation must derive different bytes for different labels. An optional label type-checked
  against every existing implementation while each ignored it, giving silent cross-domain key
  reuse.

- `GroupCrypto.unwrap` returns rpc's own `GroupUnwrapResult` (`{ payload, senderDID: string }`,
  exported from this package) rather than broadcast's `UnwrapResult` — `senderDID` is required,
  and an implementation with no sender to give must throw.

- Version bytes on the commit lane, and an unknown version now HEALS instead of filing as poison.
  - `decodeHandshakeFrame` returns `version` and no longer throws on an unknown one; every caller
    must compare it against `HANDSHAKE_VERSION` before trusting `payload`. It still throws on a
    short frame, a bad magic and an unknown kind.
  - `classifyCommit` accepts `UNKNOWN_FRAME_VERSION` in the header's place and files it `ahead`;
    its parameter type widened to `CommitFrameEvidence`.
  - `encodeCommitFrame` is now `[ VERSION(1) | commitLength(4, LE) | commit | sealed blob ]` and
    `encodeLedgerEntries` is `[ VERSION(1) | count(2, LE) | … ]`. `decodeCommitFrame` throws
    `UnsupportedCommitFrameVersionError`, and `isUnsupportedCommitFrameVersion` is the boundary
    predicate the lane branches on.
  - Scoped to the commit topic: an unreadable frame on the rendezvous lane is still dropped.

  Previously the version throw was caught before `classifyCommit` saw the frame, so after a bump a
  peer would step over the group's entire future and report itself reconciled at a dead epoch.

- Reserved namespaces now name kumiai: ledger entry types move from `group.*` to `kumiai.*`, and
  topic labels from `enkaku/*` to `kumiai/*`. `group.*` is freed for application entry types.

  **The type checker will not tell you.** `ROLE_ENTRY_TYPE`, `COMMIT_LABEL`, `INBOX_LABEL`,
  `RENDEZVOUS_LABEL` and `RECOVERY_REQUEST_TYPE` keep their names while their values move, so
  existing ledgers fold to a different head (recreate groups; no migration) and topics move
  (upgrade every peer together, or they partition silently). Code hardcoding `'group.role'`
  instead of importing the constant breaks with no diagnostic.

- `GatheredReply.from` is now `GatheredReply.senderDID` and carries the authenticated sender, not
  a self-asserted wire field. See `@kumiai/broadcast`.

**Deploy together, not gradually.** The commit-frame, ledger-entries and handshake-frame version
bytes, the broadcast wire version and the `hub/v1/*` rename are each wire changes: a peer, hub or
client on a pre-release build cannot talk to one on this release.

### Patch Changes

- Updated dependencies:
  - @kumiai/broadcast@0.4.0
  - @kumiai/hub-protocol@0.4.0
  - @kumiai/hub-tunnel@0.4.0

## 0.3.0

### Minor Changes

- BREAKING: the control-ledger lane. Commits publish to a compare-and-set commit log and converge
  by pull; a peer with positive evidence it is off the group's line heals by external-commit
  rejoin; entry bodies ride in the commit frame and a rejoined peer gathers the whole ordered
  ledger over a sealed rendezvous.
  - `GroupMLS` gains `readCommitHeader`, `createRecoveryRequest`, `sealGroupInfo`,
    `isLedgerComplete`, `getLedger`, `sealLedger`, `openSealedLedger` and `bootstrapLedger`;
    `applyRecovery` is retyped to `(sealed, requestID) => PendingRecovery | null`, and
    `exportGroupInfo` is removed from the port.
  - `GroupPeer` replaces `localCommitted` with `commit`/`replay`, and `recover()` returns
    `{ advanced, reenact }`. `GroupPeerParams.hub` is now a `LogHub`, and supplying `mls` also
    requires `journal` and `adoptJournalled`.
  - The handshake topic splits into `commitTopic` + `rendezvousTopic`; the recovery-request codecs
    are retyped; the in-memory `createMemoryGroupMLS` is removed (moved to test fixtures).

### Patch Changes

- Updated dependencies:
  - @kumiai/hub-protocol@0.3.0
  - @kumiai/hub-tunnel@0.3.0
