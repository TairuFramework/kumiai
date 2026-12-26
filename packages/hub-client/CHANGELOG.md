# @kumiai/hub-client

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

- Add authenticated address candidates and coalesced connection replacement while preserving subscriptions, receive iterators and pending acknowledgements.
  Forward reconnect through shared device hub leases.
  For every adapter, a hanging close no longer blocks a new connection, `dispose()` waits for it at most five seconds, and `retryNow()` during the first opening keeps a connection that succeeds and skips the backoff after one that fails.
  Bound discovery and host-triggered openings, cancel superseded dials, and close replaced clients without blocking recovery.
  Preserve authenticated store and access failures across candidate rounds, report mixed identity failures accurately, and adapt candidate timeouts.

- Add hub chain authority and migration `3-hub-chain` for persistent chain state, bindings, proofs, rotations and controller adoption. `HubStore` gains ten required chain methods, a port change that hosts implementing `HubStore` must support. Add `hub/v1/chain/register`, `hub/v1/chain/bind`, `hub/v1/chain/prove`, `hub/v1/chain/info` and `hub/v1/chain/control`, with corresponding `HubClient` methods. Publish accepts optional `rotation`, `handover`, `delegation` and `proof` fields. Subscribe and topic fetch accept optional `proof`. Add `KM06 CHAIN_EXISTS`, `KM06 TOPIC_IN_USE`, `KM06 STALE_EPOCH`, `KM06 SUPERSEDED`, `KM05 NODE_UNKNOWN`, `KM06 CONTROLLER_STALE`, `KM02 EPOCH_KEY_MISMATCH`, `KM02 PROOF_REQUIRED` and `KM02 INVALID_STATEMENT`, all non-terminal in the hub-client adapter. Bound topics bypass the host `authorize` hook and use chain authority. Unbound topics retain existing authorisation and deduplication behaviour. Add `testHubChainConformance` for implementations and doubles.

  `createHandlers` now requires `serverDID` for proof audience verification. Migration `3-hub-chain` includes `hub_chain_heads` for collation-independent path heads and nullable node delegation bytes. Custom stores must preserve `ChainNodeRecord.delegation` and recheck publish and subscribe bindings atomically. Bound subscriptions pass `SubscribeParams.chain` with the authorised chain and topic kind.

  All five chain procedures consume the shared per-DID rate-limit budget before statement processing. Accepted rotation replays bypass limiters. Bound publishes, subscriptions and topic fetches consume their limits before chain authorisation. Unbound publish and subscribe retain host-first authorisation and existing limiter messages. Unbound topic fetch remains unthrottled.

- Change onAccessDenied to return Promise<boolean>. A true decision reconnects after the host updates credentials or the hub audience. Preserve topics, proof factories, receive subscriptions and reconnect backoff. Quiesce the refused connection during the decision, ignore stale denials, and allow disposal without waiting for the host. False, runtime undefined, handler errors and absent handlers remain terminal.

- `authenticatedHub` accepts `resolveHubDID(signal)`, called before each connection, for a hub whose DID is not known yet, and `crypto` for the client it builds. `getHubDID` may return `undefined`. The hub registry passes the lookup through the newest live lease.

- Replace bound member and commit read authority with cumulative exact-node possession. This breaking change to the 0.13.x declared-node and read contracts joins the coordinated 0.14 release: bound member publications must name the node that sealed their bytes, normal fetch supports exact-node or union reads, and fetch/receive envelopes carry stored node tags. Metadata follows the same authority, with permanent per-topic/node removal maxima and revision-checked read snapshots. Binding accepts any live proved node; ordinary publication retries recover their original receipt after node/proof checks and before liveness.

  Retain unproved pending rows without automatic acknowledgement until existing deletion policy removes them. Later proof releases only surviving rows, with no hard recipient storage quota. Mailboxes keep live completion or expiry.

  The hub contracts and caller-node forwarding do not activate bound peers. Peer activation still requires sealing-node capture, log-source-qualified app/commit cursors, anchored node-filtered drains and status-based sibling handling. Unbound traffic, rendezvous authority, explicit-parent rotation CAS, accepted rotation replay, witness eligibility and controller authority retain their existing rules.

  Hub stores must start fresh; there is no migration or old-schema reader. Do not open existing stores with the changed schema. This intent records a minor bump for all 16 public packages without applying versions or publishing.

- Adopt the published Kokuin 0.9 and compatible Enkaku and Teikyo runtime dependencies.

  Keep MLS controller chains in their current generation after resets, preserving deterministic proof references and history budgets.
  Expose currentChainSegment for hosts constructing controller bindings.
  Canonicalise authenticated hub DIDs and signed requester and committer fields, including identities with X-Wing keys.

- `onAccessDenied` receives `{ refusedDID }`, the hub DID the refused connection was made with, when the adapter uses `authenticatedHub`. The hub registry passes it on, so a lease can handle a denial of a connection that another lease opened.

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

- The hub registry accepts `authenticatedHub`, which anchored groups need. Leases on one hub must use the same form. A connection that does not close holds up the next one for at most five seconds. `fetchHubInfo` refuses an HTTPS lookup that ends on another scheme.

- Accept an optional crypto provider in the HTTP hub client factory, allow a per-dial override alongside serverID, and forward it to the Enkaku client for signing and reply verification.

- Preserve the latest topic subscription options when resubscribing after reconnect or recovery.

- Export shared payload and KeyPackage upload caps. Derive HTTP request and session defaults from those caps, signed token expansion and a five-frame burst allowance. Bound topic-fetch responses with batched store reads and preserve authorisation across changing views. Continue RPC commit and app catch-up through byte-shortened pages without certifying coverage early. Extend store and log-hub paging conformance and signed HTTP boundary regressions. Require @sozai/codec 0.5.1, which decodes long base64 input without exhausting the stack.

- Reject null protocols in hub info responses.

- Verify authenticated hub flows with three-key device identities while retaining write-only fixtures for RPC-only callers.

- Allow an existing hub adapter to pin its store identity without replacing subscriptions or receivers. Check the current connection and every reconnect before dispatching pinned work. Preserve offline subscription retention and prompt request rejection for pinned adapters. Expose current connection state consistently with lifecycle events.

- Let Enkaku send short identity IDs once the hub knows the client's document.

- Update the noble packages (curves, hashes and ciphers 2.5, post-quantum 0.8) and the kokuin, sozai, enkaku and hozon packages.

  Breaking for `@kumiai/hub-http`: it now requires Hono 5, declared as a `hono` peer dependency, and moves to `@sozai/http-server` 0.3 and the matching Teikyo packages.

  `ts-mls` 2.0.0 declares exact peer versions of the older noble releases, so package managers can report a peer warning. To silence it with pnpm, allow the newer versions in `peerDependencyRules.allowedVersions`.

- During connection and subscription recovery, treat `KM04 AUTHORIZATION_DENIED`, `EK04 ACCESS_DENIED`, `EK03 TOKEN_EXPIRED` and a local `EK09 REPLY_IDENTITY_MISMATCH` as terminal. Cancel reconnect timers, close receive subscriptions and surface the original denial on the disconnected status event. Export the shared isAccessDenied predicate and preserve backoff retries for transient failures.

- Close tunnels on failed writes and retry a failed session-end once on reconnect. Replace closed directed clients on the next lookup.

- Handle and report failures that were silent or unhandled before.

  An `onEvent` or `onSessionEnd` callback that throws or rejects no longer stops a hub tunnel. The error goes to the logger, or to the console if logging is not set up.

  A peer-scoped hub view handles a hub subscription that fails to close.

  When the group lane rejects or throws before an adoption notice is delivered, the peer now passes that error to `onError`, and the original error is kept.

- Updated dependencies:
  - @kumiai/hub-protocol@0.14.0
  - @kumiai/hub-tunnel@0.14.0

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
