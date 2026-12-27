# @kumiai/mls-rpc

The two consumer ports of `@kumiai/rpc` - `GroupCrypto` and `GroupMLS` - implemented over a live
`@kumiai/mls` `GroupHandle`. This is what a host wires when it wants group RPC over real MLS.

## Why it is its own package

`@kumiai/rpc` does not depend on `@kumiai/mls` and must not: it owns transport and orchestration,
and the two ports exist precisely so the consumer supplies the crypto half. `@kumiai/mls` does not
depend on `@kumiai/rpc` either - a crypto core that imported an RPC package's types would invert
the stack. So the implementation of one package's ports over the other's handle belongs above both.

It is a real implementation, not a fixture. Until it existed, both ports had exactly one
implementation apiece - a test double - and nothing had ever run them against MLS. This is also the
only place a compiler checks the two contracts against each other, and the only package that may
depend on both.

## Exports

- `GroupHandleRegistry<TScope>` and `GroupHandleRegistryParams<TScope>` - scoped handle storage and serialised operations.
- `GroupStateScopes<TScope>`, `GroupStateHooks<TScope>` and `GroupStatePrecondition<TScope>` - storage scopes and host callbacks.
- `GroupStateSaveInfo`, `GroupStateSeedInfo`, `GroupStateSeededInfo` and `GroupStateDeleteInfo` - hook arguments.
- `GroupStateStore` and `SaveOpenedGroupStateParams` - versioned persistence with atomic durable opens.
- `createRegistryHandleAccess` and `RegistryHandleAccessParams<TScope>` - `HandleAccess` over a registry.
- `AdoptHandleParams<TScope>` - arguments for the access factory's optional `adoptHandle` callback.
- `createRegistryGroupCrypto`, `RegistryGroupCryptoParams<TScope>` and `RegistryPendingAppFrames<TScope>` - registry crypto with sender leases and receive batching.
- `MissingGroupMLSStateError`, `GroupHandleConflictError`, `GroupStateUncertainError` and `NoPublishedAdmissionError` - registry failures.
- `DisplacedGroupHandleError` - crypto access after a handle's lineage changes.
- `simpleHandleAccess({ handle, adopt, persist? })` - serialised access to a live handle, plus the
  `HandleAccess` type for a host that brings its own. `TransactionalHandleAccess<TScope>` is an access that has
  `withPrecondition`.
- `retainsKnownEffects(next)` - replacement guard refusing a handle that drops lifecycle effects the
  live handle knows. `guardedReplace({ access, next })` replaces through it, and throws afterwards if
  `access` never invoked the guard (a broken adapter has then already adopted `next`).
- `createGroupCrypto({ access, entryLabel?, runtime?, pending? })` - `GroupCrypto` over that access.
- `createGroupMLS({ access, identity, entrySlot, recoverySecret?, recoveryBinding?, recoveryPolicy? })` - `GroupMLS` over the same
  access. See [Recovery policy](#recovery-policy) for `recoveryPolicy` and
  [Renewing a binding for recovery](#renewing-a-binding-for-recovery) for `recoveryBinding`.
- `recoverySnapshotOf(handle)` - an independent `RecoverySnapshot` of a group: its control values, `groupID`, `epoch`,
  `members` and device `registry`.
- `applyCommit({ handle, commit, entrySlot, ownDID, persist?, ... })` - apply a received Commit inside the host's own
  transaction (see below).
- `createLedgerEntrySlot()` - the per-commit ledger-entry resolver seam (see below).
- `deriveEntryKey`, `sealEntries`, `openEntries`, `ENTRY_SEAL_LABEL` - the ledger-entry seal.
- `createRecoveryPending`, `deriveRecoverySecret`, `RECOVERY_LABEL` - recovery request keys and the
  default recovery secret.
- `MLSEncryptor({ registry, groupID, peerDID, role })` - the `@kumiai/hub-tunnel` `Encryptor` for
  one peer of a group, over an `MLSEncryptorRegistry` (see below).

## Hub-anchored creation

The package root exports `createHubAnchoredGroup` and `CreateHubAnchoredGroupParams`.

```ts
type CreateHubAnchoredGroupParams = Omit<CreateGroupParams, 'hub'> & {
  controllerSigner: ControllerSigner
  registrationStore: RegistrationStore
  prepare?: (created: CreateGroupResult) => Promise<CreateGroupResult>
  persist(result: CreateGroupResult): Promise<void>
}

function createHubAnchoredGroup(
  params: CreateHubAnchoredGroupParams,
): Promise<CreateGroupResult>
```

`CreateGroupParams` and `CreateGroupResult` come from `@kumiai/mls`; `ControllerSigner` and
`RegistrationStore` from `@kumiai/rpc`. The creator durably stores the signed public genesis and
erases temporary signing secrets before calling `persist(result)`.

- `prepare` runs after MLS creation, before epoch-key derivation, genesis signing and registration storage.
  It can install initial ledger entries. It must preserve the group ID and encoded anchor.
  A rejection or changed identity leaves registration and persistence untouched.
- `persist` must resolve only after the group and credentials are durable. Registry hosts can
  seed the registry and await the outer transaction commit.
- After an uncertain `persist`, inspect durable storage first. Never create a second group or
  clear the registration record until the outcome is known.

Run the result through ordinary `createGroupPeer`, passing the same registration store on the
creator. Startup registers genesis, proves the installed epoch and binds lanes; no host
register/prove sequence or activation flag is needed. Peer requirements, controller custody and
limits are in the [peer README](../rpc/README.md#hub-anchored-peers).

## Hub chain signing

Both `createGroupCrypto` and `createRegistryGroupCrypto` implement `hubEpochKey`, `signHubProof` and `signHubDelegation` under handle access.
They return epoch-paired public material and signatures, erasing temporary signing seeds.
Proof, delegation and rotation signing require a hub anchor and refuse a `chainID` that differs
from `deriveChainID` of its genesis key.
Both refuse `kumiai/hub-epoch-key/v1`, `kumiai/ledger-entries/v1` and every label that starts with `kumiai/tunnel/` through `exportSecret`.
`createGroupMLS` supplies `hubAnchor()` from the immutable MLS anchor.
Every pending commit builder supplies `signRotation`, which closes when `onAccepted` or
`onDiscarded` runs. `onDiscarded` means this in-memory pending commit will never see `onAccepted`.
It does not signal a hub refusal: a hub-accepted commit may be discarded and later adopted through
journal replay. Never attach durable cleanup to this callback.
`hubWitness` is `null` without a hub anchor; otherwise `needsController` says whether the child
has no surviving parent DID other than the committer. Multiple leaves with one DID count once.
`GroupMLS.hubController()` returns the verified controller `key`, zero-based `index` and `history`,
or `null` without a hub anchor.

`applyCommit` and `GroupMLS.processCommit` accept optional `CommitTransition` metadata containing
signed rotation bytes and nullable handover and delegation bytes. Invalid bindings refuse with
`refusal: 'transition'` before persistence. A removed receiver verifies the parent signature,
epoch step and handover digest without deriving the child key.
Member removal, lapse removal and proof revocation accept optional `hubHandover` signed statements;
removals carrying a handover still require an admin committer.

The signing helpers are also exported:

- `assertExportLabel` - refuse the reserved signing, sealing and tunnel exporter labels.
- `readHubEpochKey` - read the handle's epoch-paired public hub key.
- `signHubProofForHandle` / `SignHubProofForHandleParams` - sign a proof with the handle's epoch key.
- `signHubDelegationForHandle` / `SignHubDelegationForHandleParams` - sign a delegation with the handle's epoch key.
- `createRotationSigner` / `CreateRotationSignerParams` / `RotationSigner` - sign transitions between parent and child handles, including an appended handover's digest.
- `withRotationSigner` / `WithRotationSignerParams` - attach signing and close it before acceptance or discard.

`publishRevokeProof` accepts any peer exposing `commit`.

## GroupHandleRegistry

`GroupHandleRegistry<TScope>` takes `scopes`, optional `hooks`, a `runtime` and an optional `logger`.
`GroupStateScopes` supplies a stable, non-transactional `base` and distinct scopes for separate transactions.
Nested transactions run inline with the same transaction scope.
`store(scope)` reads committed state and the transaction's own writes (read-your-writes).
A just-written value is visible inside its transaction. The base scope keeps the old value until commit.
Committed writes reach the base store. Rollback discards state and opened records.
Base `onCommit` runs synchronously and propagates errors. Base `onRollback` never runs.
Transaction commit callbacks run once, in registration order, after commit and before resolution.
A throwing transaction commit callback does not prevent later callbacks.
Rejected transactions run rollback callbacks and discard commit callbacks.
Concurrent base reads, where supported, see committed state until commit.
Concurrent writers, where supported, wait for locks and compare versions after release.
A stale writer loses even when concurrent transactions are disabled.
`saveNeedsTransaction(scope, info)` selects whether an ordinary save enters a transaction.
`beforeSave` runs before the store save. `afterSave` runs after a successful save, in the same selected scope.
`beforeSeedSave` and `afterSeedSave` surround the seed save inside its transaction.
The latter receives `previous()` for the displaced handle, or `null`.
`beforeDelete` runs before deletion inside the deletion transaction.
A `GroupStatePrecondition` forces replacement into a transaction and checks the candidate there.
A false precondition refuses replacement without saving.
`settled(groupID)` waits for the current write gate and transaction intent.
`refresh(groupID)` reloads through the base scope for host work after commit.
Use `GroupStateErrors.isDirect(error, reason)` on the exported registry to recognise this package’s coded errors.

Cold transaction-scope reads publish restored state to the shared cache before commit. A rollback can leave that state cached, including a tombstone. `reload(groupID)` drops it.
`seed` rejects with `GroupHandleConflictError` when the supplied epoch is at or below the group's tombstone epoch.
A newer epoch can revive a deleted group. A replayed old Welcome cannot.

`onEpochChanged(listener)` calls the listener with the group ID, the new epoch, the members and the leaf changes.
The members are `undefined` while they cannot be read.
The changes are the `LeafChanges` of the one commit between the last published epoch and the new one.
They are `null` in every other case, such as several commits in one transaction, a rejoin, a restored state or another branch: anything may have changed.
`onHandleDisplaced(listener)` reports a seed over a live group, and a state of another branch in the same epoch.

### The store contract

A `GroupStateStore` keeps one row per group. The row holds the state, its version and the sender mark
(`senderGenerationHWM`). Every implementation must follow these rules:

- `reserveSenderGenerations` is one atomic compare-and-swap on the mark, also between connections and processes.
  Of several calls with the same `expectedHWM`, at most one gets a range.
- A reservation through the base scope is committed on its own before it resolves. It is never part of an open
  transaction, so a rollback cannot undo it. A store with a single connection may wait for the open transaction.
  With such a store, do not await `encrypt` inside a transaction.
- A resolved reservation survives a crash of the process and a loss of power. Check the durability setting of the
  database: some defaults can lose the last commits.
- The mark is never lowered within an epoch. A reservation does not change `stateVersion`, so a save must keep the mark
  that is stored when it writes, not the one that it read earlier. A save to a newer epoch sets the mark to 0.
- `delete` leaves a tombstone with the epoch and version. Never remove the tombstone.
- Never restore a row from an older copy, such as a backup or a cloned disk. Let the device rejoin the group instead.

Run `testGroupStateStoreConformance` and `testGroupStateScopesConformance` from `@kumiai/rpc-conformance` against every
implementation. They cannot check durability or restored copies.

### Sending and receiving

`encrypt({ groupID, plaintext, aad })` encrypts one message. It allocates one sender generation per encryption,
and only from a range that this registry has reserved in the store. Call it once for each message.
A generation is not returned when the encryption or the send fails.

For a group in a registry, only `registry.encrypt()` may encrypt application messages, wherever a handle came from.
A handle that the registry passes to a callback, guard, precondition or hook cannot encrypt: its `encrypt` rejects with
the reason `ENCRYPTION_RESTRICTED` of `MLSErrors`. The same holds for its clones and for a group built from it by a commit.
A handle passed to `seed` or `replaceHandle` is restricted in the same way from that call on, also if the call fails.
The registry cannot restrict other handles of the group, such as a clone made before `seed`, a handle restored from a
stored row, or a handle behind `simpleHandleAccess` or a custom `HandleAccess`. Do not encrypt with them.
A callback that moves the sender generation with `advanceSenderGeneration` is refused before its state is saved.

`withReceiveHandle(groupID, fn)` passes a `ReceiveHandle`, which cannot encrypt or be cloned.
`fn` runs again if the cached state was replaced while it ran, so it must have no side effects outside the handle.
Return `{ result, accepted }`, or `{ finish }` to do such work once: `finish()` runs synchronously,
only for the attempt that counts, and returns `{ result, accepted }`.

`reload(groupID)` returns `{ dropped }`. The promise rejects if received frames cannot be saved with an error that is
neither `08` nor `09`. The cached state stays in use then, and a later `reload` tries again.
A version conflict (`GroupHandleConflictError`) is retried like `08` and `09`, for as long as it lasts.

`encrypt`, or an operation that has to load the state, rejects with the reason `GROUP_STATE_STALE` of `GroupStateErrors`
when the registry's view of the group does not match the store:
another registry moved the group to a new epoch, or a cold read cached the state of a transaction that rolled back.
The operation did not run. Call `reload(groupID)`, then try again.

A custom `HandleAccess` must implement `encrypt(params)`. An access over a registry calls `registry.encrypt`.

`dispose()` does not wait for host receive callbacks to finish.
A `withReceiveHandle` callback that finishes after disposal starts rejects with the exported
`GroupHandleRegistryDisposedError` (`Group handle registry is disposed`) and never returns its decrypt result.
That callback's consumed state is not persisted, so a restarted registry can open the frame once.

## `MLSEncryptor`

The registry runs each `encrypt` and each `withReceiveHandle` callback under the group's mutex,
shared by every encryptor of the group. Concurrent `decrypt` calls open in batches of up to 64 in
one `withReceiveHandle` call, which reports how many frames advanced the ratchet.

A `decrypt` rejects with:
- `DuplicateFrameError` for a frame any encryptor of the same registry and group already opened. The
  ratchet is not touched. The memory spans the last 1024 opened frames.
- `ExpiredFrameError` for a frame whose key is no longer retained, with the ts-mls error as `cause`.
- `RetiredFrameError` for a past-epoch reply or session end belonging to a request this dialer aborted
  or a session it ended or passed to `retireSession`, including through another encryptor of the same
  registry and group. The memory spans the last 1024 requests and the last 1024 sessions.
- a plain `Error` when the MLS sender is not `peerDID`, when `peerDID` has left the group, or for any
  other past-epoch or nameless frame that is not a reply to an outstanding dialer request.

Every failure except a duplicate or a retired frame goes to the optional `reportDecryptFailure`.

`watchPeerRemoval(dispose)` calls `dispose` once, and forgets every outstanding request, when the
peer may have left. That is an `onEpochChanged` epoch that is not the next one or does not name the
peer, or a frame opened at a tree without it. Wrap the hub with `trackPublish(hub)`: a failed publish
retires the request it carried, so a late reply to it is refused.

## Share one access instance

Both factories take the same `access` instance. The adapter reads the current handle through
`handle: () => GroupHandle`, because authored commits and recovery replace it wholesale. A host
adopts an authored commit through `guardedReplace({ access, next })` after acceptance. The adapter saves
before publishing the replacement and publishes its synchronous epoch hint after a successful save.

Before every host commit build, `createGroupMLS` persists a handshake reservation through `access.mutate`.
The epoch and application ratchet stay unchanged, including when a discarded CAS winner never applies.
A durable unconsumed reservation is reused after a non-framing failure or restart.
After a builder returns, `commitBuildFramed` persists consumption before the peer writes its journal or publishes.
An ambiguous reservation burns a fresh generation. Journal replay republishes the existing frame.
Builders must return their frame to the peer before any publication.
Direct publishers must call `group.consumeHandshakeReservation(persist)` after the build and before any journalling or publication.
Calling reserve alone reuses an unconsumed generation.
The peer requires both `prepareCommitBuild` and `commitBuildFramed`, or neither, and rejects incomplete pairs with `CommitBuildHooksError`.

`HandshakeWindowError` rejects the operation before another reservation exceeds half the receiver window, capped at 100 generations.
It does not strand the peer or request recovery. A received epoch advance permits new reservations.
The baseline is epoch start: every accepted MLS handshake commit advances the epoch, resetting this budget.
The deadline and attempt ceiling still apply.

In ts-mls 2.0.0-rc.13, `defaultKeyRetentionConfig.maximumForwardRatchetSteps` is 200.
Its configuration path is `MlsContext.clientConfig.keyRetentionConfig.maximumForwardRatchetSteps`.
The sender uses half the smaller of its configured window and that default. Members must use compatible receiver windows.
Missing key retention configuration uses the default window. A window below 2 throws `HandshakeWindowConfigError` on reservation.
Consuming a stale reservation throws `HandshakeReservationError`, including after an epoch advance.
All checkpoints use client-state format v4, including reservation evidence, recovery receipts and leaf-zero proposal sender references.
The decoder refuses every other version with an unsupported-version error. There is no migration path.
Each framed attempt adds a consumption save before journalling.
Durable hosts must supply `simpleHandleAccess.persist` or an equivalent transactional `HandleAccess`.
Persistence must resolve after a durable write and reject without changing storage.

For a _received_ commit there is nothing to adopt: ts-mls's `processMessage` advances the handle in
place. A host that treated every commit as adopt-later would double-apply received ones.

Migrating from 0.9: build one adapter from the old `handle` / `adopt` / `persist` parameters and pass
it to both factories in their place.

```ts
const access = simpleHandleAccess({ handle: () => handle, adopt, persist })
const crypto = createGroupCrypto({ access, pending })
const mls = createGroupMLS({ access, identity, entrySlot })
```

### A host's own `HandleAccess`

A host with its own handle store implements the port instead:
- `read(fn)` lends the handle for the callback only. `mutate(fn)` serialises with every other
  operation and resolves after the state is stored; `fn`'s `persist` argument goes to
  `processMessage`, `bootstrapLedger` and `reserveHandshakeGeneration`. `replace({ next, guard })`
  must run `guard(live)` on the live handle under the lock, abort if it throws, then store before
  publishing. A transactional host may restore a fresh handle per mutation, discard it on rollback,
  and publish on commit.
- `encrypt(params)` must store the advanced sender state, or a reservation that covers the message, durably before it
  returns the message. With `simpleHandleAccess`, pass `persist` for a group whose state outlives the process.
- `epoch()` is a synchronous hint. Publish it only after the outermost successful commit, and restore
  it on rollback. No port decision reads it: every one uses an epoch read under the lock.
- `open({ fn, persistOpened })` is the durable open. `fn` stages the open and hands its state and record
  to the callback it is given. A host may capture them, release its lock, and then call
  `persistOpened` to write both in one transaction guarded by the state row's revision, publishing
  the working handle only after that commits, and only if no newer write was published meanwhile.
  On a revision conflict it retries from a fresh handle. Faults from `persistOpened`, from the staging
  callback the adapter hands `fn`, and from anything the adapter raises around `fn` come back as
  `AppFrameStorageError`, which the lane retries.

- `withPrecondition(next, precondition)` is optional. The access from `createRegistryHandleAccess` has it.
  - It adds a precondition for the replacement by exactly this handle object. Registering again for the same handle
    replaces the earlier one. The returned function removes only its own registration.
  - A registration belongs to the access object that took it. Another access object for the same group does not see it.
    It stays for later calls of `replace` until it is released.
  - `replace` takes the registration when it starts. A later release does not stop that replacement. After a release
    before `replace`, the replacement runs without this check.
  - The precondition runs in the installing transaction, after the guard and the host's own `precondition`, and all must
    pass. It receives the transaction scope and the handle. If it throws, nothing changes and `replace` rejects with that error.
  - If a precondition returns `false`, nothing changes and its own writes are rolled back. `replace` rejects with
    `GROUP_STATE_PRECONDITION_REFUSED`. The access of `@kumiai/device` rejects with `GROUP_REPLACEMENT_REFUSED`.
  - With a precondition, a handle whose epoch is behind the held one rejects with `GROUP_HANDLE_BEHIND` before any
    precondition runs. The access of `@kumiai/device` runs them, rolls back
    and rejects with `GROUP_REPLACEMENT_REFUSED`.
  - If the scope of the access is already a transaction, these errors reach its owner. Writes of the precondition stay
    unless the owner rolls back.
  - If `replace` rejects after the guard and all preconditions passed, the registry access first waits for
    `registry.reload(groupID).dropped`, so the next read reports what storage holds. It does not wait when its own scope is
    already a transaction: there the owner of the transaction reloads after it ends.
  - `adoptHandle` must finish its own transaction before it rejects. An access that works in a caller's transaction must
    be created with that transaction as its `scope`. Otherwise `replace` can wait for a transaction that cannot end.

- `settlesReplace?: true` states that a resolved replacement is durable and cannot be rolled back. The registry access
  sets it for a base scope. Without a precondition, replacing by a handle behind the held epoch resolves without changing
  anything; recovery acceptance reads the outcome in that case. An access over an open transaction never has this marker.
- Inside `adoptHandle`, `handle.joinReceipt != null` identifies a recovery installation, including at the held epoch;
  handles returned by commit builders have a null `joinReceipt`, also after an earlier recovery.
- An `adoptHandle` callback owns its transaction. Pass `settlesAdoption: true` to `createRegistryHandleAccess` only when
  adoption settles that transaction before resolving or rejecting. The device access does so. A wrapper that spreads an
  access carries its capabilities through and must preserve their promises.
- `readCommitted(fn)` reads a separate restricted handle restored from one stored row outside open transactions. The handle
  cannot encrypt, and changes to it are discarded. Keep related evidence and secret exports in one callback. The registry
  access refreshes its held state when epoch, tree hash or receipts differ; a transaction-bound access rejects with
  `GROUP_STATE_UNCERTAIN`. Do not await it inside a host transaction that changed the same group: a reload can wait for that
  transaction. This is the same restriction as for encryption.
- `readLowestEpoch()` states the lowest epoch that replacement can install, read from committed state. The registry returns
  the committed epoch; a stricter adoption can state a higher floor. Replies below that floor give no candidate. An access
  without this capability, including `simpleHandleAccess`, retains recovery to a lower epoch on a losing branch.

Recovery install evidence bypasses the registry cache. Other reads and ordinary mutations still need `reload` after
outside writes or a rolled-back cold read. An ordinary commit built on a cached state with matching epoch and version can
replace another registry's committed state, including its receipts. Committed recovery reads do not provide general cache
coherence. A host whose persistence can write and then reject should provide `readCommitted`; without it, install-state
queries use the held handle until the host restores its stored state.

## Recovery policy

`createGroupMLS<TScope>({ recoveryPolicy, ... })` accepts `RecoveryPolicy<TScope>`. Both callbacks are optional.
`authorizeRequester({ group, requesterDID })` decides whether `sealGroupInfo` and `sealLedger` may reply. It receives an
independent `RecoverySnapshot`, outside the handle read. Invalid, foreign and non-member requests keep their usual errors
and never reach the callback. A false result gives `RECOVERY_REQUESTER_DENIED`; a thrown error refuses that request.
`authorizeRequester` must settle and must not wait for the group or peer. For `sealGroupInfo` in creator-managed groups
with trusted responders, it runs inside the helper's serial lane; a hanging callback holds up commit catch-up, serial
operations and `drained()` until it settles. `dispose()` still closes the peer. Ledger authorisation and helpers without
trusted responders hold up only that reply. The requester's deadline does not cancel the helper's callback; hosts must
bound their own I/O.

The reply is as fresh as the second snapshot, captured in the read that seals it. Changes of epoch, tree hash or ledger
entry IDs ask the app again, up to three calls, then `RECOVERY_SNAPSHOT_CHANGED`. A group change after that capture, or an
app denial stored after the callback answered, can be missed by this reply.

`openCandidate({ group })` receives the candidate's snapshot and returns `CandidateAuthority<TScope>` or null. Null or a
throw makes that verdict advisory; a later verdict can ask again. `isSignerAllowed({ did, binding })` can only lower the
base judgement, for confirmations, refusals and superseding verdicts. Only confirmed signers count, once per normalised DID.
Each callback receives copies. Callback errors are logged and make the verdict advisory.
`openCandidate` and `isSignerAllowed` must settle. Verdicts are judged in receive order, so a hanging callback holds up
later verdicts in the same attempt. At the recovery deadline the peer stops accepting verdicts and asking again. Verdicts
received before it share one extra `timeoutMs` period to finish opening and judgement, in receive order. A confirmation
within that period succeeds. Otherwise the peer uses the best result already judged and releases its waiter, timers and
confirmation key. An unconfirmed candidate is retained and asked about again while its request key lives. A callback
answering after the wait may inform the next wait for the same commit, but cannot change the finished result. Host callback
promises themselves cannot be cancelled.

MLS always checks recorded management removals before disclosure and signer authority. An approving app policy cannot admit a blocked requester or signer, even under a controller grant. Every candidate installation rechecks known removals against live state inside replacement, including a cached confirmation retry. A reset cannot discard them; only a distinct effective, untombstoned recorded add permits the exception. Unknown installation outcomes are read before another guarded replacement. Controller-group members must upgrade together; groups without a controller keep their existing behaviour.

`assertCurrent(tx, signers)` runs in the installing transaction with the signers whose confirmations counted. It can run
more than once and must use only that transaction. An empty list refuses the candidate. Throw
`RecoveryAuthorityLostError(message?, { cause? })` to end the attempt with `RECOVERY_CANDIDATE_REFUSED`. Any other error is
retried with the same candidate and signers before the next operation, which waits for it. No authority or signer list is
restored after a restart. An installation already underway waits for its transaction to settle; the confirmation deadline
does not cancel `assertCurrent`.

`openCandidate` requires `withPrecondition`, `settlesReplace` and `readCommitted`. Creation otherwise throws
`RECOVERY_POLICY_UNSUPPORTED`, including for an access over an open transaction. `RECOVERY_PRECONDITION_SKIPPED` reports an
access that installed without running the check; it is reported after installation and cannot undo it.
`RECOVERY_INSTALL_UNRESOLVED` keeps an unreadable outcome for the next call to resolve before another replacement.
`RECOVERY_CANDIDATE_DISPOSED` ends acceptance of a discarded candidate or deleted membership. Installation proved by its
receipt takes precedence over disposal and refusal. Install evidence is retained for the newest 16 recoveries. An older
attempt can read as absent and send its entries again; this is no general guarantee of a single application effect for raw hosts.

An app that refuses every candidate is asked again without a limit. Each round publishes one commit that confirming
members apply and stores one journal identity. The timer grows to one minute between rounds; every call of `recover()`
starts at once.

## Renewing a binding for recovery

`recoveryBinding(request)` returns a fresh `{ binding, capabilityTokens }`, or `null`. It is asked at most once per
`prepareRecovery`, either there or later in `applyRecovery`. The request has these fields:

| Field | Value |
|---|---|
| `groupID`, `controllerID` | the group and its controller |
| `current` | the binding of this device's leaf in its own group |
| `recorded` | `{ head, generation }` of the controller log that the asking group has recorded; `head` is `null` without a usable log |

The asking group is the own group in `prepareRecovery` and the recovered group in `applyRecovery`.
The recovered group judges the binding in full. If it does not know the granting member yet, that reply is refused and
the binding is kept for the next reply. As long as no group knows the membership, attempts repeat with the normal pause
of up to 60 seconds, and each attempt asks the host once; another member must publish the log before that manager can qualify, and a later helper is still tried after an unknown-manager reply. See [MLS lifecycle](../../docs/reference/mls-lifecycle.md#recovery-and-trust-residuals).

## Durable logged app delivery

Pass a `pending` adapter to `createGroupCrypto` to opt in. Its `persistOpened(stagedState, record)`
must write the serialised post-open group state as the group's handle state **and** insert the
`PendingAppFrame` in one atomic transaction. `list()` returns all uncompleted records after a
restart, ordered by `(frame.segment, frame.position)` by this port. `complete(id)` clears one
record and resolves for an unknown id. Deduplicate inserts by `record.frame.id`.

```ts
const access = simpleHandleAccess({
  handle: () => handle,
  adopt: (next) => {
    handle = next
  },
  persist: (current) => store.save(current),
})
const crypto = createGroupCrypto({
  access,
  pending: {
    persistOpened: async (stagedState, record) => {
      await store.transaction(async (tx) => {
        await tx.saveHandleState(groupID, stagedState)
        await tx.insertPendingIfAbsent(record.frame.id, record)
      })
    },
    list: () => store.listPending(groupID),
    complete: (id) => store.completePending(id),
  },
})
```

The example's `saveHandleState` must also enforce the host's save ordering and same-epoch
monotonic version rule. Saves issued before `persistOpened` must finish before it; a delayed
older state at the same epoch must be rejected. `persistOpened` runs under the handle mutex and
the peer's commit mutex: it must not call either object. Never hold a transaction or the sole
database connection while awaiting a peer or handle call; a handler should commit its own
transaction before awaiting `commit()` or `dispatch()`. A single-connection host that reverses
this order can deadlock. Hosts must remove transaction-then-registry waits on paths overlapping app opens
and prove the lock order against SQLite.

With `pending`, `unwrap({ bytes, expectedAAD, frame })` calls `GroupHandle.decryptStaged` and
resolves only after the atomic write. A persistence failure becomes `AppFrameStorageError` for
the RPC lane to retry; an unopenable frame is classified dead. Without `pending`, the adapter saves
the post-open ratchet state without a pending record, so a crash after `unwrap` and before the
handler finishes loses that frame: `pending` is the at-least-once path. `frameAAD(bytes)` exposes
the cleartext AAD as a routing hint. The full `expectedAAD` on open authenticates it.
The 0.10 app AAD carries version and log intent. Older bare-topic app frames cannot interoperate
with 0.10 peers. See the `@kumiai/rpc` README for the delivery and retention boundary.

## `createLedgerEntrySlot` is mandatory, and must be installed where the handle is built

`GroupMLS.processCommit` is handed a `resolveLedgerEntries` scoped to **one** commit's frame - the
signed ledger-entry bodies ride that frame and nowhere else. But `GroupHandle` takes its resolver
once, in `GroupOptions`, and offers no way to change it afterwards. So the indirection has to be
installed when the group is _built_. Registry-backed hosts pass the same slot to both
`createRegistryHandleAccess({ entrySlot, ... })` and `createGroupMLS({ entrySlot, ... })`:

```ts
import {
  createGroupCrypto,
  createGroupMLS,
  createLedgerEntrySlot,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'

const entrySlot = createLedgerEntrySlot()
// Every construction site: createGroup / processWelcome / restoreGroup.
const { group } = await createGroup(identity, groupID, {
  resolveLedgerEntries: entrySlot.resolve,
})

let handle = group
const access = simpleHandleAccess({
  handle: () => handle,
  adopt: (next) => {
    handle = next
  },
  persist: (current) => store.save(current),
})
const crypto = createGroupCrypto({ access })
const mls = createGroupMLS({
  access,
  identity,
  entrySlot,
})
```

Passing anything else means a commit resolves its entries against whatever resolver the handle
happened to be born with.

The optional adapter `persist` callback receives the tentative state after an accepted commit,
the bootstrapped handle, or an ordinary ratchet operation. Writes must
be atomic: rejection must leave storage unchanged, since the in-memory handle rolls back and no
control notifications fire. Received-message and bootstrap persist runs under the handle mutex;
it must not call back into that handle. Recovery persists the rejoined handle before adoption. If
adoption throws, storage already holds the new handle and a restart loads it.

## Applying a commit inside a host transaction

`processCommit` is `applyCommit` inside `access.mutate`, plus entry resolution before the lock.
`createGroupMLS({ ..., onControllerChains })` calls the optional hook with verified chains before that mutation returns.
Transactional hosts can retain those chains with the installing state. A throwing callback rejects the mutation. A host
that records commit results in its own storage calls `applyCommit` inside its own transaction instead, from
its own `GroupMLS.processCommit`, so the peer still sees each result and rotates its anchor:

```ts
const result = await applyCommit({
  handle,
  commit,
  senderDID,
  resolveLedgerEntries: (ids) => resolved(ids), // must not take the handle lock
  entrySlot,
  ownDID: identity.id,
  persist,
})
if (result.applied) {
  // write result.rosterAfter, result.surfacedEntries, ... and commit
}
```

It refuses non-Commit bytes, a frame at another epoch, and this handle's own authenticated leaf
commit before any resolver or mutation runs. Self-commit uses the optional
`committerLeafIndex` from `GroupHandle.readCommitHeader`, falling back to the DID without it, so
another leaf of the same DID passes normal validation. `applied` means the handle took the commit's state. `advanced`
means the epoch moved. A commit removing this member is applied without advancing. The result
carries both rosters, the ledger length before, the committer, and the verified non-`kumiai.*`
entries the commit appended, repeats kept. `MissingLedgerEntriesError`, resolver faults and store
faults propagate: map them to a throw from `processCommit`, never to `advanced: false`, which the peer
steps over as a commit it will never apply.

## Recovery in groups managed by their creator

In a group with `creatorManaged`, `applyRecovery` returns `null` for a reply that is not from an admin in the roster of the requester, and for a reply whose ledger lacks a removal note that the requester already holds. A `confirmed` verdict from anyone but such an admin is `advisory`. While the roster has no admin besides the creator, every current member counts. An incomplete ledger can hide a manager, so then only the known admins count. `trustedResponders()` returns the DIDs that count, or `null` in groups without the setting.

## Recovery secret

`exportRecoverySecret` defaults to `deriveRecoverySecret`, the anchor KDF. A host whose groups
already rendezvous on another secret passes `recoverySecret: (handle) => ...` for every restore of
those groups: both the commit and the rendezvous topic follow it. A result under 32 bytes or a throw
is refused; the default is never tried as a fallback.

The default covers the group ID and the whole genesis anchor. `createHubAnchoredGroup` puts a fresh hub
genesis key in the anchor, and `createGroup` adds a random `salt` to an anchor it builds without hub
keys. For these groups, knowing the group ID and the creator is not enough to compute the topics.
Groups created without hub keys before the salt existed keep their anchor and their topics. A caller that supplies its own anchor extension
without hub keys must put unpredictable bytes in it, such as a `salt`.

## Two seals, one exporter

`wrap`/`unwrap` carry app traffic and are ratchet-backed: each open consumes a message key and
mutates the handle. `sealEntries`/`openEntries` carry a commit's ledger-entry blob under a key
exported from the epoch, so opening is **pure** and may run from inside the apply of the commit that
carries it - which is the only place it does run, and which the ratchet-backed pair cannot serve.
The two use different exporter labels deliberately: the topic secret names a topic and is handed to
anything that derives one, while the entry key opens the group's control-ledger bodies.

The sealed blob is `[ VERSION(1) | NONCE(24) | CIPHERTEXT ]`, XChaCha20-Poly1305. The version byte
sits inside the blob rather than in the frame header so that an unknown version fails the _open_ -
survivable, the commit is filed as poison and stepped over - rather than the _decode_, which would
leave a peer stepping over frames without ever classifying one and never learning the group moved on.

## Where this diverges from the doubles

Documented on the factories themselves; the conformance suite in `@kumiai/rpc-conformance` pins each
one. The ones a host is most likely to trip on:
- **`unwrap` opens only at the current epoch.** A readable frame at any other epoch throws
  `FrameEpochError` before decryption, under the handle lock. ts-mls could open a few past epochs,
  but `GroupHandle.decrypt` resolves senders at the current epoch, so such a frame never had a
  sender.
- **`exportSecret` derives from MLS exporter state.** The fake uses HMAC to model epoch separation,
  while the real port derives from the handle's exporter secret.
- **`wrap` mutates.** It consumes a per-message ratchet key, so sealing the same plaintext twice
  gives different bytes.
- **`exportRecoverySecret` is derived from the group's genesis anchor, which is not secret.** MLS has no
  lifelong group secret, so there is nothing confidential and epoch-independent to derive it from.
  Anyone holding a `GroupInfo` for the group can compute the commit and rendezvous topics; for
  an anchor with a hub genesis key or a `salt`, the group ID and creator alone are not enough. That is tolerable for what the topics are for - a stranded peer,
  and a removed one, must both be able to name them - but a host must put nothing on them that
  confidentiality depends on.

`applyCommit({ ..., yield: false })` forwards the per-call yield policy to header authentication
and `GroupHandle.processMessage`.
This skips cooperative timer pauses during commit preparation inside a host write transaction.
Omitting `yield`, or passing `true`, preserves the existing behaviour, including validation and refusal handling.

`createGroupMLS({ ..., yield: false })` also applies that policy to its header reads
and received commit application.
