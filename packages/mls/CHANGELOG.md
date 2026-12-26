# @kumiai/mls

## 0.14.0

### Minor Changes

- Activate hub-anchored groups through ordinary `createGroupPeer`. `createHubAnchoredGroup` (mls-rpc) creates and registers a controlled hub chain through a host `RegistrationStore`. Anchored peers seal with bound node identity, read only proved epochs, keep controller adoption duties across crashes and recover through delegated commits. `GroupPeer` gains `reconcileAdoptions()`. Unanchored groups keep their behaviour apart from source-qualified cursors.

  Breaking (0.14 band):

  - Every peer requires `logSource`, a stable host-owned log identity of at most 128 printable ASCII characters (`hub:<storeID>` or `loopback:<id>`). App and commit cursors are keyed by source, anchored cursors also by node authority, and a cursor from another source or authority is never reused.
  - Every saved `AnchorSlot` records its proved position.
  - Hub stores must implement `storeID()`, returned by authenticated `hub/v1/info`. Restart the hub when its database is replaced.
  - Hub-client gains `info()` and gates connections on the expected store identity. Subscriptions accept an optional `ownerSignal` that releases a local retain on abort without a wire unsubscribe.
  - Update custom stores, hubs and doubles against the revised hub and RPC conformance suites.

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

- Groups without a controller can be managed by their creator. Pass `creatorManaged: true` to `buildCurrentGroupAnchorExtension` when creating the group. Then only the creator signs role and hub entries, adds members, uses `psk` and `reinit` proposals and hands over the hub controller, and nobody can remove the creator. Groups without the setting behave as before.

  In such a group, another admin removes a member with a signed `kumiai.removal` note in the same commit. That removal is final: nobody can add the DID again. A removal by the creator needs no note and bans nobody. A custom `commitPolicy` cannot skip these rules.

  `GroupHandle.removedDIDs` returns the devices with a note. `processWelcome`, `joinGroupExternal` and `createInvite` throw `RemovedMemberError` for a device with a note. `processWelcome` also refuses a device to which the creator gave no role. `sealGroupInfo` includes the ledger in its reply for these groups, as it does for groups with a controller. Other new exports: `REMOVAL_ENTRY_TYPE`, `RemovalValue`, `isRemovalValue`, `EnactedRemoval`, `isGroupCreator`, `checkCreatorRule` and `checkCreatorManagedChange`.

  `foldEnvelope` now requires `anchor` and `baseRemoved` and returns `removed`, and `foldControl` returns `removed`. `selectRoleEntries` also returns removal notes, and `foldRoster` and `foldAdminRoster` accept them. `CommitPolicyContext` gains `removedDIDs`, `enactedRemovals` and the optional `creatorDID`: code that builds one must supply the first two.

  Members on a release without the note ignore the setting and refuse a commit that carries a note, so update every member before creating such a group.

- Add GroupHandle state accessors and readGroupStateSummary for inspecting persisted group identity, epoch and tree hash.
  mergeReceiveState now refuses states of another member, group, epoch or fork with GroupStateMismatchError.
  It never un-consumes a handshake reservation.

- Add a random `salt` to the genesis anchor of groups created without hub keys, so that the group ID and creator are no longer enough to compute the recovery secret and the commit and rendezvous topics.
  These new groups derive different topics than a group with the same ID and creator would have before. Existing groups and groups with hub keys keep theirs.
  `createGroup`, `buildCurrentGroupAnchorExtension` and `createHubAnchoredGroup` take an optional `runtime` as their source of random bytes.
  Every member of a new salted group needs a release that preserves the salt when decoding the anchor.

  A caller that supplies its own anchor extension without hub keys must put unpredictable bytes in it. `createGroup` does not add a salt to a supplied anchor.

- Add `@kumiai/hub-chain`, the hub chain primitives: chain, node and bound-topic identifiers, rendezvous and controller key derivation, and a strict Ed25519 codec for the seven chain statements. Group anchors may carry `hubGenesis` and `hubInitialController` keys, and the current hub controller key lives in a new `0xf104` GroupContext extension that members change only by appending one verified handover in a commit (`commitHubHandover`, `readHubControllerKey`). `CommitPolicyContext` gains `epoch`. `GroupCrypto` gains `hubEpochKey`, `signHubProof` and `signHubDelegation`, `GroupMLS` gains `hubAnchor`, and every mls-rpc pending commit offers `signRotation`. Both mls-rpc crypto paths refuse the `kumiai/hub-epoch-key/v1` exporter label. Hosts that implement `GroupCrypto` or `GroupMLS` themselves must add the new members. `publishRevokeProof` now takes any peer with `commit`. Groups carrying the hub anchor fields cannot include members on earlier versions, which drop the fields and derive a different recovery secret.

- Replace bound member and commit read authority with cumulative exact-node possession. This breaking change to the 0.13.x declared-node and read contracts joins the coordinated 0.14 release: bound member publications must name the node that sealed their bytes, normal fetch supports exact-node or union reads, and fetch/receive envelopes carry stored node tags. Metadata follows the same authority, with permanent per-topic/node removal maxima and revision-checked read snapshots. Binding accepts any live proved node; ordinary publication retries recover their original receipt after node/proof checks and before liveness.

  Retain unproved pending rows without automatic acknowledgement until existing deletion policy removes them. Later proof releases only surviving rows, with no hard recipient storage quota. Mailboxes keep live completion or expiry.

  The hub contracts and caller-node forwarding do not activate bound peers. Peer activation still requires sealing-node capture, log-source-qualified app/commit cursors, anchored node-filtered drains and status-based sibling handling. Unbound traffic, rendezvous authority, explicit-parent rotation CAS, accepted rotation replay, witness eligibility and controller authority retain their existing rules.

  Hub stores must start fresh; there is no migration or old-schema reader. Do not open existing stores with the changed schema. This intent records a minor bump for all 16 public packages without applying versions or publishing.

- Adopt the published Kokuin 0.9 and compatible Enkaku and Teikyo runtime dependencies.

  Keep MLS controller chains in their current generation after resets, preserving deterministic proof references and history budgets.
  Expose currentChainSegment for hosts constructing controller bindings.
  Canonicalise authenticated hub DIDs and signed requester and committer fields, including identities with X-Wing keys.

- Groups without a controller can record which hub they use in a `kumiai.hub` ledger entry, signed by an admin. `GroupHandle.hub` returns the last valid one. New exports: `HUB_ENTRY_TYPE`, `HubValue`, `isHubValue` and `FoldControlResult`.

  Members on a release without this type refuse a commit that contains it, so update every member of a group before recording its hub.

  `foldEnvelope` now requires `baseHub` and returns `hub`, and `foldControl` returns `hub` next to the roster and registry. `ControlSnapshot` in `@kumiai/mls-rpc`, and `GroupSnapshot` in `@kumiai/device` with it, gain `hub`: code that builds one must supply it, `null` when there is none.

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

- Add keys for private connections between two members of a group. `openTunnel`, `readTunnelOpen` and `readTunnelEpoch` run a signed handshake with a one-time X-Wing key and give both members a session that seals and opens numbered frames. `checkTunnelPeer` tells whether the peer is still a current member. Sending the messages, timers and limits are left to the caller.

  Add `GroupHandle.lastTransition`: the leaves that the last commit removed, added, let rejoin or gave a new signature key.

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

- Carry bounded controller chains in the encrypted commit companion and preserve them during commit replay.
  Validate chains through the operation-local head cache without changing recorded policy.
  Return verified chain cuts after successful application for host ingestion.
  The companion format requires a coordinated upgrade.

- Add callback-driven commit recovery, token reissue, result housekeeping and per-group recovery scheduling to RPC. Export the exact forward ratchet window error predicate from MLS.

- Name an authenticated controller head in leaf credentials instead of carrying the controller chain.
  Resolve exact heads through the recorded log or an injected host resolver, preserving recorded policy.
  Keep unavailable heads distinct from refusals and preserve unprocessed commits.
  Count ledger proofs alone in lifecycle history.
  Bind registry controller-head resolution to the caller's scope and rebind published handles to the base scope without losing events or adoption state.

  Allow group deletion from recorded control state when a live controller head is unavailable or resolves to the wrong chain. Keep the delete hook handle read-only and normal restoration strict.

- Controller histories carry each member document once per generation. Later rotations name the member by short DID, and histories that repeat a document are refused.

- Reuse verified controller folds within MLS operations while rechecking candidate policy and denials.
  Authenticate changed signatures and mutable resolver answers independently, and return copies of folded states.

  Preserve scopes across external join, publication, survivor checks, sending, recovery and KeyPackage creation.
  Reuse a recorded projection's own verified fold across operations only while its complete signed log, controller and provider match.

  Export `createControllerHeadCache` so that callers can share one scope across several checks of one request.

- Resolve bound credential audiences from their carried device documents when checking key denials. Preserve unrelated devices while refusing denied keys and unavailable or invalid documents.

- Support delegated recovery for hub-anchored groups using a short-lived permission from a current member. A rejoiner needs only rendezvous authority to publish its recovery commit. Hosts must prove at the recovered epoch and call `peer.reauthorize()` before resuming bound commit delivery. Delegations tolerate a responder clock up to 300 seconds ahead or 600 seconds behind the hub, less delivery time.

  This patch contains breaking host changes. Every MLS-backed peer now requires a durable `RecoveryJournal`. Replace the former parsed records and intents with opaque byte storage. Persist the envelope's immutable `identity` and `content`, preserve publication markers, and atomically retain abandoned identities when marking a record abandoned. Each write must be durable before it resolves. Positions must sort as plain strings in hub order, and each journal must belong to one hub. An abandoned record remains readable until explicitly cleared or replaced. Hosts may remove a group's rows when leaving that group.

  Custom `GroupMLS` implementations must add `discardRecoveryRequest()`; the existing `hubAnchor()` selects the delegated path. `createRecoveryRequest()` now receives a purpose (`rejoin` or `ledger`) and a key-retention deadline. `PendingRecovery` must expose `delegated` metadata and implement `signRotation()` and `onDiscarded()`; discard and request disposal must erase delegate keys. The supplied MLS adapter implements these changes and uses its injected runtime clock when issuing delegations.

  Custom hub stores must return the node's own `head` in `ChainNodeStatus`. Chain information reveals this head only to callers with a recorded chain or rendezvous proof. Update implementations and doubles against the revised hub and RPC conformance suites.

  Recovery saves the exact signed rotation and delegation before publication, replays accepted operations after restart and expiry, and retains uncertain attempts. Malformed records block recovery without blocking commit catch-up. An accepted but unconfirmed attempt is durably abandoned after its request key expires, allowing a fresh recovery publication while preserving the owed-entry intent.

  Each recovery block reports its error to the host once through `onRecovery`. A requested heal survives
  the block and resumes automatically after an operation reads the repaired row and lifts the last block.

- Raise the limits so that a controller with 10 members and 50 rotations can pair with hybrid signatures.
  The group history horizon is now 2,379,223 bytes and a published payload can hold 5,471,232 characters. The RPC frame guard and the hub HTTP request and session limits follow the payload limit.

- Use composite device authority keys for leaf capabilities, ledger entries and recovery payloads while retaining Ed25519 MLS framing.

  Require an explicit authority-capable identity matching the own member DID for lifecycle and commit operations that can author ledger entries, including preservation clocks and hub handovers. Authority keys remain outside persisted MLS state.

- Reject an MLS credential whose long-form document does not belong to its own peer identity, so an unrelated document cannot hide a denied key.

- Add table-driven MLS ciphersuite, KEM and signature-scheme descriptors and an optional
  `ciphersuites` provider configuration. Export `MLS_LEAF_KEY_ALGORITHM` and use it
  when issuing and validating capability confirmation keys.

  No new algorithm or suite is enabled, and shipped suite and KEM behaviour is unchanged.

- Switch MLS to the X-Wing ciphersuite (ML-KEM-768 + X25519 hybrid KEM, HKDF-SHA512, AES-256-GCM) as the only supported suite.
  Group state, KeyPackages, Welcomes and GroupInfo of any other suite are refused with UnsupportedCiphersuiteError, so peers must upgrade together with wiped group state.
  Export XWING_KEM, MLS_CIPHERSUITE_ID, MLS_CIPHERSUITE_NAME, UnsupportedCiphersuiteError, UnsupportedKEMKeyError and stateCiphersuiteID, and add the 'ciphersuite' group state mismatch field.
  mls-rpc-testing fixtures now depend on the X-Wing libraries.

- Use injected CryptoProvider X-Wing methods for MLS HPKE when available, retaining noble fallback and deterministic encapsulation randomness.

- Overlap independent Welcome credential checks, controller log ingestion, recovery folds and commit companion reads while preserving error and evidence order. Share concurrent identical controller-head lookups within an operation.

- Refuse admission and renewal grants signed by controller keys denied in the group's recorded log.
  Keep unchanged leaves and other Welcome leaves usable after a controller key denial.
  Check the joining leaf as an admission in Welcome and external joins by its ratchet tree index.
  Pass the explicit EdDSA algorithm and public key when signing with an MLS leaf.

  Set the history horizon to 786,432 bytes, publish payloads to 2,097,152 characters and KeyPackage uploads to 65,536 characters each.
  Upgrade hubs to the new limits before clients send larger messages.

- Expose restoreGroupStateForDeletion with the same restore inputs in place of the internal forDeletion mode switch. Keep ordinary restoration strict and deletion handles read only.

- Fold the ledger once per external join, add `sealEntriesForHandle` to seal commit companion entries against a supplied handle, and drop an unreachable catch in recovery.

- Use @sozai/cache for bounded LRU caches.

- Update the noble packages (curves, hashes and ciphers 2.5, post-quantum 0.8) and the kokuin, sozai, enkaku and hozon packages.

  Breaking for `@kumiai/hub-http`: it now requires Hono 5, declared as a `hono` peer dependency, and moves to `@sozai/http-server` 0.3 and the matching Teikyo packages.

  `ts-mls` 2.0.0 declares exact peer versions of the older noble releases, so package managers can report a peer warning. To silence it with pnpm, allow the newer versions in `peerDependencyRules.allowedVersions`.

## 0.13.7

### Patch Changes

- Adopt the Sozai package split and centralise byte helpers. Move to @kokuin/token 0.8.

## 0.13.6

### Patch Changes

- Add the persisted group-state codec, ported from Kubun: `serializeGroupState`, `deserializeGroupState`, `mergeReceiveState` and `restoreGroupState`, with the `SerializedGroupState`, `DeserializedGroupState`, `RestoreGroupStateParams`, `LedgerEntryResolver` and `LedgerEntrySink` types. All additions; existing exports are unchanged.

## 0.13.6

### Patch Changes

- Add `decryptFramed`, which opens an application frame and throws when the authenticated leaf has
  no nameable sender, so `senderDID` is always a string. Add `foldAdminRoster` and
  `selectRoleEntries`: the admin set folded from a handle's ledger, optionally as it stood at a
  ledger position, with positions indexing the whole ledger. Handle operations now serialize through
  `@sozai/async` `createMutex` (^0.4.6); ordering is unchanged.

- Use the public Kokuin identity types when embedding peer:4 long forms in MLS credentials, preserving refusal for identities without a long form.

- `openSealedGroupInfo` and `openRecoveryGroupInfo` now refuse a recovery reply whose GroupInfo was not signed by the key that signed the responder attestation (`SealedGroupInfoError`, reason `unauthenticated`).
  They also refuse a GroupInfo that is not canonically encoded (nonminimal length prefixes, trailing bytes), or that fails to re-encode, as `malformed`.
  Before, a responder that passed the membership check could vouch for a GroupInfo signed by another leaf, so the membership and eligibility checks judged one leaf while the join trusted another.

- Add `MLSEncryptor` to `@kumiai/mls-rpc`, a port of Kubun's hub-tunnel `Encryptor` over MLS. It reads
  groups through the `MLSEncryptorRegistry` port. It rejects a redelivered frame with
  `DuplicateFrameError`, and a frame whose key has expired with `ExpiredFrameError`. A stale or
  nameless frame opens only as the dialer's outstanding reply. A frame from a removed peer closes the
  tunnel. Add `isGenerationExpired` to `@kumiai/mls`.

## 0.13.5

### Patch Changes

- Run the added-leaf author-time check inside `commitWithEntries` again, after the ledger fold and admission gate, so an invitee leaf lapsed at tree time rejects with `LeafLapsedError` instead of the generic authoring-time error. `commitWithEntries` takes the clock as `now`, required when its proposals carry an Add.

## 0.13.4

### Patch Changes

- Require an injected `now: Now` clock (from `@sozai/runtime`) wherever MLS and key-package APIs read the current time; none falls back to `Date.now()` or `createRuntime()`.
  `createGroup`, `joinGroupExternal`, `renewLeaf`, `commitInvite`, `addDevice`, `assertRecoveryBinding`, `createKeyPackageBundle`, `createLastResortKeyPackageBundle`, `mintLeafCapability`, `mintTrustedGrant`, `attestTreeTime` and `recoverySignerEligible` take `now`, and so do the mls-hub key-package pool and last-resort provisioner.
  `recoverySignerEligible` takes a millisecond clock instead of seconds, `attestTreeTime` takes `now` instead of `time`, and `assertBindingAuthorTime` takes a `{ controller, nowSeconds }` object.
  mls-rpc `createRecoveryBindingState` and `createVerdictJudge` take a required clock.
  hub-store, hub-tunnel and hub-server no longer export their own `Now` aliases and use the one from `@sozai/runtime`.

## 0.13.3

### Patch Changes

- `createNobleCryptoProvider`'s `randomBytes` option now supplies every secret key, not only `rng.randomBytes`.
  Ed25519 signature keygen, HPKE `generateKeyPair` and the HPKE seal ephemeral key draw 32 bytes from it.
  Before, these three called noble's own `randomSecretKey()` and ignored the injected source.

- Read MLS and hub wall timestamps and local deadlines from injected clocks.

## 0.13.2

### Patch Changes

- Add an optional per-call `yield` policy to MLS ledger application, bootstrap, restoration, commit reception and builders.
  Pass `yield: false` to skip cooperative timer pauses inside host write transactions.
  The default remains enabled, with validation and persist ordering unchanged.
  Forward the option through `applyCommit` in `@kumiai/mls-rpc`.

## 0.13.1

### Patch Changes

- Route MLS Ed25519 signing and verification through the kokuin provider (GroupOptions.crypto, or NobleCryptoProviderOptions.crypto). Verification is now strict on every backend, so small-order and non-canonical signatures that lenient noble accepted are refused.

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

- `attestedTreeTime` and `leafExpiry` reuse one fold per recorded controller log instead of re-verifying every signature in it on each frame.

## 0.12.4

### Patch Changes

- Every kumiai MLS context now carries `KUMIAI_KEY_RETENTION_CONFIG` (exported): 256 retained skipped keys per sender ratchet, one retained past epoch, and a 512-generation forward window, in place of ts-mls's 10, 4 and 200. One sender ratchet is spent across several lanes a receiver drains independently, so after a reconnect a newer frame on one lane could open first and move the ratchet past a backlog on another; every backlog frame beyond the 10th then failed with "Desired gen in the past" and was lost. A handle built on a context without a client config gets the same retention, and so does the handle a commit derives. In a group of three or more, frames a sender seals for the other peers fill each receiver's window, so steady-state persisted receiver state is about 42 KB for 3 members, 82 KB for 5 and 181 KB for 10.

## 0.12.3

### Patch Changes

- Add `GroupHandle.clone()`, an independent in-process copy of a group handle that skips serialization, ledger replay and signature verification. Use it in place of a serialize-and-restore round trip to get a private copy of a live handle.

## 0.12.1

### Patch Changes

- `revokeWithProof` proves an incarnation removal from the settled chain when the settlement keeps the removed incarnation as a tombstone. This uses kokuin controller 0.2.4 snapshot `u`, the `snapshotOf` default. The proof keeps the existing `{ chainIndex }` reference. An epoch proof or a drop index is still preferred whenever one exists, so 0.12.0 receivers keep accepting every removal they could prove before. A 0.12.0 member refuses a tombstone-only proof, so a host may stop capturing `removalEvidence` only once every member of its lifecycle groups runs 0.12.1 or later. Evidence is still needed when a settlement drops the tombstone. As in 0.12.0, seeding a registry from a log learns no removal from tombstones alone.

  Attest clocks are attributed only to an effective management member. A removed or denied incarnation sharing the issuer's DID no longer counts.

  Note missing from 0.12.0: a `holderGrant` on a direct (non-chained) controller leaf is refused with `holder-evidence-mismatch`. 0.11 accepted one without verifying it. Attach holder grants only to chained leaves.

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

- Adopt `@kokuin/controller` 0.2.1, `@kokuin/capability` 0.5.1 and `@kokuin/token` 0.6.1 for the 0.11 band.
  Wire and persisted formats remain unchanged: `prefix`, `proof` and `recordedLog` still carry signed-event arrays.
  Device revokes now use non-reset rotates whose state snapshots newly deny the device DID. Member-issued grants remain unsupported.

  `@kumiai/mls-rpc` and `@kumiai/mls-hub` inherit the `@kumiai/mls` behaviour change.
  `no-rev` means no revoking rotate for the subject.

## 0.10.9

### Patch Changes

- `GroupMember` gains optional `admission`: the leaf's HPKE key while the leaf still holds the KeyPackage leaf node it was Added with (until its own path or Update replaces it). A value that appears across a commit means the commit Added a leaf, including a stale-leaf replacement of the same DID.

  Upgrade `@kumiai/mls`, `@kumiai/mls-rpc` and `@kumiai/rpc` together. The rotation record is persisted before an advance and resolved after it, possibly after a restart: a record written while the port reported no admissions (rpc 0.10.9 over mls-rpc < 0.10.4 or mls < 0.10.9) holds `admissionsBefore: []`, and if it resolves after the port is upgraded, every leaf still holding its KeyPackage looks newly Added and the peer rotates on an ordinary commit while the rest of the group keeps the anchor.

## 0.10.8

### Patch Changes

- In lifecycle groups, `commitInvite` for a DID that still holds a leaf now replaces that stale leaf: the commit carries a Remove of the old leaf with the Add of the new key package. Every receiver's lifecycle gate accepts such a Remove only when the same commit adds exactly one key package for the removed leaf's DID, that DID holds no other leaf and is not denied, the removed leaf is not the committer's, and the added leaf passes the normal admission checks as a replacement of the old one (same DID and signature key, same controller, a controller binding strictly newer than the old one by capability `iat`, so a key package published under the leaf's current binding cannot replace it). More than one leaf for the admitted DID is refused with the new `DuplicateMemberLeafError`. Non-lifecycle groups and every other Remove authorisation are unchanged.

## 0.10.5

### Patch Changes

- Add `GroupHandle.advanceSenderGeneration(target, { maxSteps? })`: move this member's own application ratchet so the next `encrypt` uses generation `target`, at one KDF step per skipped generation instead of one empty encrypt each. The resulting state is the one the same number of empty encrypts leaves (retired chain secrets zeroed, epoch and other members untouched); a target at or below the current generation is a no-op, it refuses exactly where `encrypt` does, and `maxSteps` optionally bounds the distance. A failed advance leaves the handle unchanged.

## 0.10.4

### Patch Changes

- Restrict tree binding projection to lifecycle groups and skip unparseable leaf identities during reset re-admission projection.

## 0.10.3

### Patch Changes

- Allow reset-removed devices to rejoin with valid post-reset binding evidence while keeping subject and cascade revocations terminal.

## 0.10.2

### Patch Changes

- Require controller-signed holder evidence for chained leaf capabilities and preserve it through credential parsing and renewal. Evidence must be valid when the leaf capability is issued. Refuse empty invite recipient credential IDs.

  Chained leaves without holder evidence are now refused in every group, including lifecycle and non-lifecycle groups. An existing member with such a leaf has its next commit refused, and a Welcome containing such a leaf fails. Members must renew their chained leaves with evidence before upgrading.

- In lifecycle groups, revoking a trusted agent no longer cascades to a child leaf that carries its holder's own valid controller grant. Such a child stays valid for commits and Welcomes with its unchanged credential, while new capabilities from the revoked agent are still refused. A direct controller capability may replace a leaf issued by an agent the group recorded revoked, even when the current leaf's capability is newer.

- Update the `@kokuin/capability` dependency range to `^0.4.0`.

- Export didFromCredential and mergeReceiveSecretTree.

- Add self-removal proposal and commit helpers that preserve authenticated proposal senders and ignore stale proposals.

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

- **Breaking (types only):** `GroupHandle.processMessage` takes `Uint8Array | MlsFramedMessage`, and
  `processWelcome`'s `welcome` and `welcomeKeyPackageRefs` take `Uint8Array | Welcome` (ts-mls types).
  The old `Uint8Array | unknown` parameters collapsed to `unknown` and accepted anything at compile
  time. Runtime behaviour is unchanged. Callers that pass wire bytes need no change; a caller holding
  an untyped value (for example a Welcome decoded from JSON) must check it is a `Uint8Array` first.

### Patch Changes

- `decodeClientState` no longer aliases its input. ts-mls decoded secrets as views into the encoded bytes, and ratcheting zeroes consumed secrets in place, so a host that kept the bytes it restored from (a cache, or a retry after a failed transaction) found them corrupted by the next decrypt. Also exports `readCommitEntryIDs`, which reads the ledger-entry IDs a private Commit names without processing it.

- Expose commit strand observations and recovery lifecycle callbacks. `started` is dispatched asynchronously when the attempt begins, before its terminal event and while a port call may still be pending. Recovery attempts are single-flight, and `recover()` may drain re-enact entries left by an earlier automatic heal. Future-version handshake frames with unknown kinds now trigger healing, failed request publishes throw instead of timing out, and a ledger bootstrap completed later returns the owed re-enact entries. Disposal waits for ledger bootstraps already in progress.

  `@kumiai/mls` persists accepted received commits and proposals, plus ledger bootstrap, before notifications; this option does not persist application-message receive ratchets. Persist must write atomically and must not call back into the same handle while its mutex is held. A rejection restores prior in-memory state and must leave storage unchanged. Host callback errors do not undo a durable advance.

  `@kumiai/mls-rpc` persists recovery handles before adoption; if adoption throws, a restart loads the new stored handle. It uses the MLS handle persistence boundary for commits and ledger bootstrap, reports durable advances even if a host callback throws, and expires and zeroes recovery request keys on timers without requiring another request.

## 0.9.0

### Minor Changes

- Add authenticated-data (AAD) binding to the group application-message cryptographic layer. The `GroupHandle.encrypt()` and `GroupHandle.decrypt()` methods now accept an optional AAD parameter, and the `@kumiai/rpc` `GroupCrypto` port's `wrap()` and `unwrap()` operations now accept AAD and `expectedAAD` respectively. Each application message and directed frame is now cryptographically bound to the topicID on which it is published; a frame sealed for one topic cannot be opened on another. The AAD comparison is performed before the message is decrypted, preventing a wrong-topic frame from consuming a ratchet generation.

  **Breaking change:** Pre-upgrade retained application history is invalidated on upgrade. The upgrade drain now enforces the topic AAD constraint and advances the durable cursor past legacy empty-AAD frames. There is no legacy-acceptance code path for frames without AAD.

  This change does not modify topic-ID derivation logic or the durable commit and recovery-topic infrastructure.

## 0.8.0

### Minor Changes

- Align the shared pre-1.0 version band to 0.8.0. The twelve packages move as one minor band
  (AGENTS.md); the `topicID` schema narrowing (`@kumiai/hub-protocol`) raises the band, so the
  remaining packages take a no-op minor to keep every package on the same minor. No functional change
  in these packages.

## 0.7.0

### Minor Changes

- did:kokuin device verification: an MLS leaf can opt in to being a device of a `did:kokuin:` controller (profile). Adds the bound-leaf verify path (zero-I/O synchronous validation), the group-folded device registry and `kumiai.device` ledger entries (register/add/revoke/label with terminal revocation and `authority = controllerOf ?? id`), and observability surfaces over a `@sozai/event` emitter (`revokedDevices()`, `deviceRevoked`, `controllerBeaconChanged`, `announceControllerBeacon`, the advisory controller-log beacon). New deps `@kokuin/capability` and `@sozai/event` via the workspace catalog. Purely additive; floating `did:key`/`did:peer:4` leaves are unchanged.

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

- Bind MLS membership to the roster on both sides of an invite, and enforce `GroupAnchor.version`.

  **Security.** Membership could disagree with the roster: `commitInvite` handed whatever key package
  it was given to the Add proposal, and `defaultCommitPolicy` accepted an Add from an admin sender
  without looking at the added leaf — so a Welcome could reach an identity the roster granted nothing
  to, and no receiver could see the disagreement.

  `commitInvite` now throws the new `InviteRecipientMismatchError` when the key package's credential
  DID is not the identity the invite's last enacted `kumiai.role` entry grants a role to, and
  `defaultCommitPolicy` rejects an Add whose leaf credential names a DID holding no role in the
  commit's candidate roster.

  **Narrowings** — non-breaking for callers using `createInvite`, which produces exactly the required
  shape:
  - An invite enacting no `kumiai.role` entry for the group is refused. This includes an invite whose
    `ledgerEntries` equal the committer's own log.
  - A key package carrying a non-`basic` credential, or a `basic` credential whose identity bytes do
    not parse, is refused rather than accepted unread.
  - For a hand-assembled invite the invitee's grant must be the **last** `kumiai.role` entry. That
    ordering is now load-bearing.
  - MLS membership implies a roster grant: an Add absorbed by a commit that enacts no grant for the
    added DID is dropped by the committer and rejected by receivers. Commit the grant first, then let
    a later commit absorb the Add.

  Rejection is a plain `'reject'` with no new error type — `defaultCommitPolicy` returns ts-mls's
  `IncomingMessageAction`, which carries no reason; read the Add off `CommitRejectedError.proposals`
  to distinguish.

  `decodeGroupAnchor` now withholds the opaque `app` payload when an anchor's `version` exceeds
  `CURRENT_VERSION`, returning the structural anchor so a member still joins. Non-breaking —
  `CURRENT_VERSION` is the only value ever written. The contract this rests on is now stated: a
  `version` bump means `app` semantics changed and nothing else; any future control-relevant field
  belongs in a new GroupContext extension, never in the anchor.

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

- `GroupHandle.exportSecret(label, context, length)` — the RFC 9420 §8.5 exporter over this
  epoch's exporter secret. Per-epoch by construction, which is the only thing that cuts a removed
  member off from a name derived from it.

- `GroupHandle.decrypt(bytes)` — the counterpart to `encrypt`: opens an application message and
  returns the AEAD-authenticated sender's DID, which ts-mls's own `processMessage` does not
  surface.

- Forward-compatibility surface:
  - A third GroupContext extension type, `0xf102`, is reserved and advertised on every member
    leaf, so a future control extension can be installed into a live group without re-admitting
    every member.
  - `decodeClientState` throws a message-bearing error for an unknown version instead of returning
    `undefined` indistinguishably from a truncated read. Other decode failures are unchanged.
  - `MLSCredentialIdentity` gains `v?: 1`. An absent `v` reads as `1` **permanently** — a
    credential is baked into a leaf and covered by its signature, so identities written before
    this release live in leaves that can never be rewritten.

- Reserved namespaces now name kumiai: ledger entry types move from `group.*` to `kumiai.*`, and
  topic labels from `enkaku/*` to `kumiai/*`. `group.*` is freed for application entry types.

  **The type checker will not tell you.** `ROLE_ENTRY_TYPE`, `COMMIT_LABEL`, `INBOX_LABEL`,
  `RENDEZVOUS_LABEL` and `RECOVERY_REQUEST_TYPE` keep their names while their values move, so
  existing ledgers fold to a different head (recreate groups; no migration) and topics move
  (upgrade every peer together, or they partition silently).

### Patch Changes

- `bootstrapLedger` now fires `onLedgerEntries` for the entries it installs, deduped against what
  the handle already held. The commit path surfaced accepted entries while bootstrap replaced the
  whole ledger silently, so a host consuming that callback as an event stream was permanently
  unaware of everything enacted while it was away.

## 0.3.0

### Minor Changes

- Add the sealed recovery and ledger-gather surface (additive):
  - `createRecoveryRequest`, `sealGroupInfo`/`openSealedGroupInfo`, `sealLedger`/`openSealedLedger`
    and `processWelcomeOnce`.
  - A recovery reply carries a signed responder membership attestation and is authorized against
    the requester's own last-known roster leaf — HPKE base mode authenticates no responder, so the
    seal alone cannot tell a member's reply from an observer's forgery.
  - `sealLedger` seals only the responding handle's own ledger; a corrupt retained ephemeral key
    raises a distinct loud error rather than masquerading as "not for me".

## 0.2.0

### Minor Changes

- Enforce group permissions from a signed control ledger, and retire the capability chain.

  Authority is now a roster folded from a signed, anchor-rooted control ledger and enforced as a
  receiving-side commit policy: every peer independently refuses a commit whose author lacks the
  permission for it, on both the PrivateMessage and external-join (PublicMessage) paths. Breaking
  (pre-1.0):
  - `GroupPermission` narrows to `'admin' | 'member'`; `'read'` is removed. It was unenforceable —
    a group member holds the epoch secrets and derives the same application keys as anyone else.
  - The capability chain is gone. `Invite` becomes `{ groupID, inviterID, ledgerEntries }`;
    `MemberCredential` becomes `{ id, groupID }`; `restoreGroup`, `GroupHandle` and every
    construction site drop `rootCapability`. `createGroupCapability`, `delegateGroupMembership`
    and `validateGroupCapability` are removed. `GroupPermission` now lives in `roster.ts`.
  - An invite carries the full ordered ledger plus the invitee's signed role entry, and the joiner
    verifies the group-context ledger-head before folding, so a truncated or reordered ledger is
    rejected (`LedgerIncompleteError`).
  - A commit that enacts ledger entries advances the group-context ledger-head extension; a
    commit's `authenticatedData` carries a structured `ControlEnvelope { v, entries?, app? }`,
    whose `app` slot is opaque to the library.

- Serialize `GroupHandle` state mutations, zero retired secrets, and consolidate the receive path.

  Every async operation that reads-then-writes a handle's state now runs through one FIFO mutex
  per handle, so concurrent operations can no longer clobber a secret-tree advance or a
  key-schedule deletion. Synchronous getters stay synchronous. Breaking (pre-1.0):
  - `encrypt(plaintext)` returns framed wire `Uint8Array` instead of `{ message, consumed }`.
    Callers no longer need ts-mls encoders to put an application message on the wire, and retired
    secrets never cross the public boundary.
  - `decrypt` is removed. `processMessage` is the single receive path: an application message
    yields its plaintext bytes, an accepted handshake yields `null`, and a rejected commit throws
    `CommitRejectedError` with the state unchanged — erasing `decrypt`'s mutate-then-throw bug.
  - Retired `consumed` secret buffers are zeroed on the state-advancing paths, and deliberately
    not on the commit-producer path, where they alias still-live source key material.
  - `applyLedgerEntries` now runs on the handle mutex like the other state-mutating operations.

  Permission enforcement is also hardened against an authenticated-griefing stall: a received
  standalone proposal is judged by the same commit policy, and the commit producers filter the
  pending-proposal set against that policy before committing. Without both, any single member
  could permanently stall the group, including blocking an admin's attempt to evict them. A
  `group_context_extensions` commit must now also reproduce the group-context extension list
  exactly, with only `ledger_head` moved.
