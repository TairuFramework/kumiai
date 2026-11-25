# @kumiai/mls-rpc

The two consumer ports of `@kumiai/rpc` — `GroupCrypto` and `GroupMLS` — implemented over a live
`@kumiai/mls` `GroupHandle`. This is what a host wires when it wants group RPC over real MLS.

## Why it is its own package

`@kumiai/rpc` does not depend on `@kumiai/mls` and must not: it owns transport and orchestration,
and the two ports exist precisely so the consumer supplies the crypto half. `@kumiai/mls` does not
depend on `@kumiai/rpc` either — a crypto core that imported an RPC package's types would invert
the stack. So the implementation of one package's ports over the other's handle belongs above both.

It is a real implementation, not a fixture. Until it existed, both ports had exactly one
implementation apiece — a test double — and nothing had ever run them against MLS. This is also the
only place a compiler checks the two contracts against each other, and the only package that may
depend on both.

## Exports

- `simpleHandleAccess({ handle, adopt, stateVersion, key, persist? })` — serialised access to a live handle; the
  `UnmanagedHandleAccess` type for a host that brings its own.
- `retainsKnownEffects(next)` — replacement guard refusing a handle that drops lifecycle effects the
  live handle knows. `guardedReplace(access, next)` replaces through it, and throws afterwards if
  `access` never invoked the guard (a broken adapter has then already adopted `next`).
- `createGroupCrypto({ access, entryLabel?, runtime?, pending? })` — `GroupCrypto` over that access.
  Registry access supplies `pending` and `unwrapBatch(frames)` automatically.
- `createRegistryAppPublication(access)` — the peer's `appPublication` preparation/snapshot port.
- `drainStoredOpened({ persistence, key, deliver, openedDeliveryContext })` — storage-only plaintext delivery.
- `finaliseAppSettlements({ persistence, key })` — frozen publication finalisation without crypto or hub access.
- `createGroupMLS({ access, control, readRecoverySource, identity, entrySlot, recoverySecret?, recoveryBinding? })` — `GroupMLS`
  over the same access.
- `createGroupSafety({ registry, persistence, mls, resolveTarget })` — incarnation safety reports,
  retained epoch authenticators and durable safety events over the registry's shared coordinator.
- `applyCommit({ handle, commit, entrySlot, ownDID, persist?, ... })` — apply a received Commit inside the host's own
  transaction (see below).
- `createLedgerEntrySlot()` — the per-commit ledger-entry resolver seam (see below).
- `deriveEntryKey`, `sealEntries`, `openEntries`, `ENTRY_SEAL_LABEL` — the ledger-entry seal.
- `createCheckpointService({ registry, key, identity, onForkNotice? })` — checkpoints, fork notices and portable export/import
  (see below); `createCheckpointPort` is its read/sign half.
- `recordOwnBranchMessage`, `incrementOthersSeen` — the branch journal writes a non-memory provider makes inside its group transaction.
- `deriveRecoverySecret`, `RECOVERY_LABEL` — the default recovery secret.
  `GroupMLS.createRecoveryRequest` returns opaque request references for registry-managed access.
  Standalone access retains the explicit raw-key boundary.
- `OpenAppInput`, `OpenAppResult`, `PreOpenAppFrameRef`, `PendingAppFrame`, `PendingAppFrames`,
  `MAX_OPEN_BATCH_FRAMES` (64), `RECEIVE_SAVE_ATTEMPTS` (3), `KeyRetentionRangeError` and
  `InvalidCandidateError` — registry open and restore contracts. `InvalidAppEntryError` re-exports the rpc class.
- `MLSEncryptor({ access, sourceWire, peerDID, role })`, `MLSEncryptorParams` -- hub-tunnel encryption over registry access. Obtain `sourceWire` from `await registry.sourceWire(access.key)` and keep it with the encryptor.
- `SealedApp`, `ReceiveInput`, `ReceiveResult`, `ApplicationLeaseUnavailableError` -- byte-level application crypto contracts.
- `autoRotationRequest`, `isAutoRotation`, `buildKeyRotation`, `createAutoRotationScheduler`,
  `AutoRotationCandidate`, `decodeAutoRotationCandidate` -- automatic rotation and candidate adapters.
- `LegacyCommitJournalBoundary`, `LegacyJournalDecisionRequiredError`, `LegacyControlActivationError` -- persistence activation contracts.

## Share one access instance

Standalone factories take the same `UnmanagedHandleAccess` instance. The adapter reads the current handle through
`handle: () => GroupHandle`, because authored commits and recovery replace it wholesale. A host
adopts an authored commit through `access.replace(next, adoption, prepare)` after acceptance.
The `prepare(current)` callback checks source identity and carries ratchet progress under the
replacement gate. The adapter saves before publishing the replacement and publishes its synchronous
epoch hint after a successful save.

Registry control builders accept `resolveBuild(operation)`, which returns public invite, remove, ledger, rotation or revoke parameters.
Create invitations through `registryAccess.createInvite({ recipientDID, permission })` before enqueueing.
The executor owns source restoration, building and entry sealing. Framing receives public built data and presealed entries.
Framing runs after the build releases ownership. Save revalidates the original source binding and transition guards.
Managed validation factories take `access`. Returned facades retain IDs and re-enter ownership for each operation.
Managed builders reject raw-group build, rotate and journal-serialisation callbacks.

Standalone access-issued handles and their derivatives permanently refuse private commit builders and
`proposeSelfRemoval` with MLS's `CommitAuthoringRefusedError`. This includes a host handle once
`simpleHandleAccess` issues it. Standalone `createControlBuildPort` requires `restoreCandidate` and optionally
accepts `restoreSource`. Its `build(op, group)` receives a fresh permit handle restored from journal
`sourceState`. Pass that `group` to `buildRevokeProofOnHandle`. The receipt binds commit, candidate
and Welcome. MLS exports `CommitReceipt`, `restrictCommitAuthoring` and `withCommitPermit`.
The commit construction gate is internal and cannot accept host receipts.
Candidate restore throws exported `InvalidCandidateError` for undecodable candidates. Other restore faults propagate.

Private commits use the durable control-build port described above.
One saved build occupies its source epoch across CAS loss and restart.
Retries preserve the saved bytes and publish ID. Abandonment leaves a spent-source marker.
All checkpoints use client-state format v2, including optional reservation evidence and leaf-zero proposal sender references.
The decoder refuses every other version. There is no client-state migration path.
Every handle constructor advances past an imported current-epoch reservation and clears the field, including every restore path.
The permit repeats this preparation before authoring, normally as a no-op.
Crash replay repeats that advance from the saved source. No reservation method or paired build hook is required.

For a _received_ commit there is nothing to adopt: ts-mls's `processMessage` advances the handle in
place. A host that treated every commit as adopt-later would double-apply received ones.

Migrating from 0.9: build one adapter and pass it to both factories. Replace the old one-argument
`persist(handle)` callback with one that forwards the adoption write:

```ts
const access = simpleHandleAccess({
  key: store.control.key,
  handle: () => handle,
  stateVersion: () => store.loadVersion(groupID),
  adopt,
  persist: (current, write, context) => store.save(current, write, context),
})
const crypto = createGroupCrypto({ access, pending })
const mls = createGroupMLS({
  access,
  control: store.control,
  readRecoverySource: () => access.readControl(async ({ source }) => source),
  identity,
  entrySlot,
})
```

`store.save(current, write, context?)` must use one root transaction to save the encoded MLS state and
ledger entries, apply `write.changes`, record `write.mutationID` as the control store's last
mutation, and mark the matching pending anchor landed using `write.anchorLanded`. A failed
transaction leaves all of these unchanged. Ordinary saves can omit `write`; ignoring a supplied
write loses adoption bookkeeping on restart even if the MLS state was saved.

Pending-backed (obligated) hosts must forward the persistence context to storage.
After all asynchronous preparation, storage calls `context.fence()` synchronously immediately before issuing the atomic write.
No other group write may commit between the fence and that write. A fence throw must abort the write.
Fence calls after `persist` settles throw `SubmissionFenceError` and run no hooks.
Unobligated hosts continue to support two-argument `persist(current, write)` callbacks.

The required `stateVersion` callback reads the host's stored version for this handle.
Serialise its state writes through the same access. Every write, including seals, opens and proposal changes, advances that version.
An epoch is not a state version. Reopening loads the stored version. Reads and searches leave it unchanged.
The required `key: GroupKey` identifies the host's stored group incarnation and remains fixed for that access.
Supply incarnation 1 explicitly only for a single-incarnation host.
Simple access forwards this key to source reads and adoption writes.

`createGroupMLS` requires the same keyed `control` store and an identity-only `readRecoverySource` callback.
The callback returns `AdoptionExpected`, including a nullable identity, without trust or lifetime metadata.
Use `createRegistryGroupMLS` for captured recovery with retained trust and registry adoption.
Plain construction preserves ordinary operations and the explicit legacy recovery path without `recoveryAdoption`.

### A host's own `UnmanagedHandleAccess`

A host with its own handle store implements the port instead:
- `readControl(fn)` owns the existing access gate and supplies a coherent handle and `AdoptionExpected` source.
  Its `refresh()` repeats the owned read without entering the gate again.
  A transactional host waits for issued storage writes, then restores one row's state and version together.
  It never pairs a live handle with a newer row's version or waits for open publication while owning that gate.
  An open may have committed its consumed receive state before publishing its handle.
- `read(fn)` lends the handle for the callback only. `mutate(fn, adoption?)` serialises with every other
  operation and resolves after the state is stored. `fn`'s `persist` argument goes to
  `processMessage` and `bootstrapLedger`. `replace(next, adoption?, prepare?, admission?)` stores before publishing.
  A transactional host may restore a fresh handle per mutation, discard it on rollback, and publish on commit.
- An `AdoptionWriteFactory` receives `{ incarnation, epochAfter, removed, epochAuthenticator }` from the staged handle.
  Invoke it before saving, including self-removal. Commit its `AdoptionWrite` atomically with the state.
  `processCommit(commit, context)` supplies it as `context.adoption`. Live and restored recovery candidates require
  `onAccepted(adoption)` and reject calls without a factory.
- `replace` runs `prepare(current)` under the same gate as persistence. A false result skips saving and publishing.
  It refuses candidates that drop known lifecycle effects under that gate. `guardedReplace` applies this guard through `prepare`.
- `epoch()` is a synchronous hint. Publish it only after the outermost successful commit, and restore
  it on rollback. No port decision reads it: every one uses an epoch read under the lock.
- `admission()` publishes synchronous send admission with the epoch after mutation, open or replacement resolves.
  During adoption it describes the epoch being left.
- `open(fn, persistOpened)` is the durable open. `fn` stages the open and hands its state and record
  to the callback it is given. A host may capture them, release its lock, and then call
  `persistOpened` to write both in one transaction guarded by the state row's revision, publishing
  the working handle only after that commits, and only if no newer write was published meanwhile.
  On a revision conflict it retries from a fresh handle. Faults from `persistOpened`, from the staging
  callback the adapter hands `fn`, and from anything the adapter raises around `fn` come back as
  `AppFrameStorageError`, which the lane retries.

With a pending store, custom access must compose the eviction helpers and call
`bindEvictionFencing(access)` on its completed implementation. This declares its write-boundary
contract; it does not add a fence to the host database. Obligated callers refuse undeclared
`replace` and `mutate` implementations with `SubmissionFenceError` before entering them.
Wrapping either method creates a new implementation that must be bound again.
A declared implementation that drops admission, validation, closure or settlement is detected after the write and reported as `SubmissionFenceError`; the eviction may already be durable. `simpleHandleAccess` already implements and declares this contract.

The custom implementation owes these steps:

- Expose `keyRetention` from the configured receive-key window. Reject replacements with a different window.
- Bind the same `DurableClock` to access, pending storage, control and the adoption port using `bindDurableClock`.
  `groupDurableVersion` supplies the group clock for a root transaction.
- On `replace`, reconcile own receive progress before calling exported `admitHandleEviction`.
  Pass the fourth `admission` argument, the current and candidate handles, exact key and transition,
  and path `own` or `replacement`. Use `ownCommitTransition(write)` for an own journal with an occurrence.
  A recovery replacement evicts every readable source epoch.
- In the persist callback given to `mutate`, preserve `ctx.submit` and `ctx.appDrainTransition`.
  Received commits already took admission; do not admit them again.
- At the actual atomic write boundary, run `runSubmitHooks(hooks, context)` synchronously,
  with no await before issuing the write. Its first pass validates every hook before its second pass closes any hook.
  `context.startVersion(groupID)` must return the root transaction's starting durable version.
  A two-phase root can use `bindEvictionSubmission(tx, hook)` to register the hook and settlement.
  Received `persist` may resolve before submission; `mutate` must wait for the root outcome.
  The caller checks fencing and settles admission after `mutate` resolves or rejects, preserving the root outcome.
- For a standalone backend, call `settleEvictionSubmission(hook, 'committed' | 'rolled-back')`
  exactly once after the write outcome is known, including errors. Discard the candidate on rollback.
  Publish the handle and call `confirmAdopted()` only after a successful commit.

Never catch `EvictionRefused`, write the candidate, and then rethrow. Never turn a failed
validation into a successful save. A fence refusal aborts the transaction before any eviction,
control mutation or closure. The custom access and its backend remain a trusted host boundary;
calling `bindEvictionFencing` is a promise to implement these steps, not an automatic database wrapper.
Run `testGroupMLSConformance` in both modes, with `obligated: true` for the pending-backed fixture,
and supply `createOwnAdmission` and `createReplacementAdmission` so all three paths are covered.
The obligated group fixture also implements `observeSubmission(admission, close)` to observe removal closure at submission.

## Control settlement and Welcome obligations

The commit-once slot is scoped to the group incarnation and source epoch. All private builders, including rotation, share it.
The ordered commit walker settles the build in the transaction that consumes its source epoch.
Recognised own commits install the saved candidate. Complete coverage reports `landed` and creates a Welcome obligation when applicable.
Incomplete coverage still installs the candidate, but reports terminal `unknown` without creating a Welcome obligation.
A validated competing commit reports `lost` with complete coverage, otherwise `unknown`.
Hub `acceptedAs` acknowledgements record retry evidence only. They neither install state nor establish outcomes or Welcome obligations.

Deadline expiry reports provisional `unknown` once while retaining the executable build, even during an unfinished handoff or safety hold.
`peer.outcomes()` replays durable reports. `peer.ack(outcome.id)` deletes only that exact report.
Acknowledgement and expiry never release the source slot. Final closure removes surviving provisional reports and writes a fresh outcome ID.

`peer.abandon()` closes live control work as terminal `unknown`, deletes executable material and undelivered Welcome obligations, and leaves a spent-source marker.
The marker blocks another build at that source epoch across acknowledgement and restart. Authenticated advancement or retirement releases it.

Re-enqueueing a pending operation ID preserves its original intent, body, sequence and deadline.
Reuse throws `OperationRejectedError` while an outcome, live build, matching spent-source marker or Welcome obligation retains that ID.
An epoch-only legacy marker conservatively blocks all ID reuse until consumption.

Welcome obligations retain their exact bytes and recipients independently of builds and outcomes.
Delivery retries after restart, retirement and safety holds without historical commit revalidation. Transport failures retain the obligation.
Acknowledging an outcome never deletes an obligation. Explicit abandonment discards undelivered obligations.
The host's `deliverWelcome(obligation)` callback resolves after delivery. A rejection retains the obligation for retry.

Terminal `unknown` can leave an accepted Add without a Welcome. Remove that member before re-inviting with a fresh key package.

## Persistence activation

Memory persistence migrates unmarked control snapshots before exposing reads, callbacks or workers, including retired incarnations.
Hosts opening legacy control state must set `legacyCommitJournal` on their persistence factory before first opening.
Supply a transaction-bound `LegacyCommitJournalBoundary`, or explicit `null` when no main journal exists.
Omitting that decision for an unmarked snapshot throws `LegacyJournalDecisionRequiredError` without changing stored bytes.
Main-backed imports require the adapter before first opening, including when no control snapshot exists.

The adapter's `load(tx, key)` reads only that incarnation's journal. Its `clear(tx, key, publishID)` also releases `holdsLogSends`.
Both callbacks participate in the supplied transaction. An external `get`/`clear` pair cannot provide rollback atomicity.
Migration preserves pending intents and extracts eligible saved builds. Already closed work receives fresh final reports.

Existing Welcome rows become independent obligations. Main journal bytes become terminal `unknown.lostCommit` payloads, never adoptable candidates.

The activation barrier covers every stored incarnation and awaits ambiguous completion before work starts. Reopening marked state performs no migration writes.
`LegacyControlActivationError` reports exhaustion of ambiguous-completion retries. Client-state decoding remains a separate contract.

## Durable logged app delivery

With `const crypto = createGroupCrypto({ access: await registry.access(groupID) })`, the registry owns
`crypto.pending` and routes durable singleton `unwrap` through `access.openBatch`.
Pass the registry incarnation cursor store (`ports(key).cursor`) as the rpc peer’s `appCursorStore`
so `openBatch` can refuse duplicates at or before the durable cursor.
`crypto.unwrapBatch(inputs)` accepts up to 64 `OpenAppInput` values and returns one ordered, mixed
`OpenAppResult` per input after atomic state, pending and poison persistence. Failed storage exposes no results.
`access.pending.list()` restores uncompleted records, and `complete(id)` is idempotent.

Frame IDs must equal `frameID(topicID, ciphertext)`. Occurrences at or before the durable cursor
refuse as duplicates before decryption. Opened results include `handleEpoch`, and singleton unwrap's
`epoch` is that locked handle epoch. Pending records retain the frame's seal epoch.
Non-safety availability failures, including `RegistryRetiringError`, become retryable `AppFrameStorageError`.
Every MLS state save uses exact version CAS. Pending, poison and cursor writes leave that clock unchanged,
and app-cursor writes do not notify registry listeners.

For simple access, pass a `pending` adapter to `createGroupCrypto`. Its `persistOpened(stagedState, record)`
must write the encoded post-open `ClientState` as the group's handle state **and** insert the
`PendingAppFrame` in one atomic transaction. `list()` returns all uncompleted records after a
restart, ordered by `(frame.segment, frame.position)` by this port. `complete(id)` clears one
record and resolves for an unknown id. Deduplicate inserts by `record.frame.id`.

The pending adapter also implements `abandon`, `exemptions`, `listAppDrainNotices` and
`ackAppDrainNotice`. `abandon` atomically records an `AppDrainExemption` and its full immutable
`AppDrainNotice`; a drop also records the exact occurrence as done and covers its cursor without
skipping earlier pending plaintext. Drops require a matching occurrence scope and the
`drop-frame` cause. Without an open obligation, pass a notice with `exemption.transition: null` and the matching drop instead of an exemption.
This form saves no exemption row. Its done marker preserves replay idempotence after notice acknowledgement.
The portable forwarders delegate source-key validation for `abandon` and `exemptions` to the host.
Acknowledgement removes only the notice. Transport clearing retains both decisions and notices.

The state persistence callback receives `context.appDrainTransition` on adoption. Delete that
transition's exemptions in the same write as the new state, retaining its notices.
Record an adopted-transition tombstone only when this write removes an exemption.
Keep the removed payloads in that tombstone, so its count and payload are bounded by explicit decisions.
Identical `abandon` replays write nothing, even after adoption and notice acknowledgement.
Reused IDs or adopted transitions with different payloads throw a conflict error.
A surviving notice also detects conflicting payloads and makes identical replay a no-op.
Delete tombstones with the incarnation and retain them across transport clearing.
Managed stores refuse first-time exemptions for transitions in their retained applied-commit window.
Portable hosts without that evidence rely on entry-point validation for first-time decisions after adoption.
Managed notices live at group lifetime:
`persistence.listAppDrainNotices(groupID)` and `persistence.ackAppDrainNotice(groupID, id)` remain
available after incarnation retirement and
restart. Portable adapters keep notice rows in their pending store.

```ts
import { AsyncLocalStorage } from 'node:async_hooks'
import { createGroupPeer } from '@kumiai/rpc'

const deliveryTokens = new AsyncLocalStorage<object>()
const openedDeliveryContext = {
  run: <T>(token: object, fn: () => T): T => deliveryTokens.run(token, fn),
  get: () => deliveryTokens.getStore(),
}
const access = simpleHandleAccess({
  key: store.control.key,
  handle: () => handle,
  stateVersion: () => store.loadVersion(groupID),
  adopt: (next) => {
    handle = next
  },
  persist: (current, write, context) => store.save(current, write, context),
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
    abandon: (params) => store.abandonAppDrain(params),
    exemptions: (key) => store.appDrainExemptions(key),
    listAppDrainNotices: () => store.listAppDrainNotices(groupID),
    ackAppDrainNotice: (id) => store.ackAppDrainNotice(groupID, id),
    list: () => store.listPending(groupID),
    complete: (id) => store.completePending(id),
  },
})
const peer = createGroupPeer({ ...peerParams, crypto, openedDeliveryContext })
```

`peerParams` supplies the remaining ports, including `appPublication` for durable publication
and an explicit `sourceWire` gate for this standalone host.
Any peer whose crypto exposes `pending` requires a valid `openedDeliveryContext`; omission throws
`TypeError('Durable handlers require openedDeliveryContext')` at construction. Other runtimes
supply equivalent async token propagation through `run(token, fn)` and `get()`.

For simple access, the example's `saveHandleState` must enforce save ordering and exact version CAS.
Saves issued before `persistOpened` must finish before it, and stale saves must be rejected.
`persistOpened` runs under the handle mutex and must not call that handle. App work runs outside
the peer's commit queue. Never hold a transaction or the sole
database connection while awaiting a peer or handle call; a handler should commit its own
transaction before awaiting `commit()` or `dispatch()`. A single-connection host that reverses
this order can deadlock. Hosts adopting this in Kubun must first remove transaction-then-registry
waits on paths overlapping app opens and prove the lock order against SQLite.

With `pending`, `unwrap(bytes, { expectedAAD, frame })` calls `GroupHandle.decryptStaged` and
resolves only after the atomic write. A persistence failure becomes `AppFrameStorageError` for
the RPC lane to retry; an unopenable frame is classified dead. Without `pending`, the adapter saves
the post-open ratchet state without a pending record, so a crash after `unwrap` and before the
handler finishes loses that frame: `pending` is the at-least-once path. `frameAAD(bytes)` exposes
the cleartext AAD as a routing hint. The full `expectedAAD` on open authenticates it.
The 0.10 app AAD carries version and log intent. Older bare-topic app frames cannot interoperate
with 0.10 peers. See the `@kumiai/rpc` README for the delivery and retention boundary.

## `createLedgerEntrySlot` is mandatory, and must be installed where the handle is built

`GroupMLS.processCommit` receives optional `sealedEntries` from the delivered frame.
The adapter opens missing named bodies privately while retaining the source owner.
`GroupHandle` takes its resolver once, in `GroupOptions`, so install the slot when building the group.
The adapter installs its private resolver for application and clears it afterwards:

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
  key: store.control.key,
  handle: () => handle,
  stateVersion: () => store.loadVersion(groupID),
  adopt: (next) => {
    handle = next
  },
  persist: (current, write) => store.save(current, write),
})
const crypto = createGroupCrypto({ access })
const mls = createGroupMLS({
  access,
  control: store.control,
  readRecoverySource: () => access.readControl(async ({ source }) => source),
  identity,
  entrySlot,
})
```

Passing anything else means a commit resolves its entries against whatever resolver the handle
happened to be born with.

The optional adapter `persist(current, write, context)` callback receives the staged handle and any
`AdoptionWrite`. An adoption requires persistence. `simpleHandleAccess` rejects an adoption factory
without `persist` using `ControlWriteNotCommittedError`.
Ordinary ratchet and bootstrap saves can omit the write.
Pending-backed hosts call `context.fence()` synchronously immediately before the atomic write, as described above.

An adoption's root transaction saves the state, `write.changes`, and `write.mutationID` as the
control store's last mutation.
It also marks the pending anchor landed when `write.anchorLanded` matches its advance.
A known failed transaction leaves storage and the live handle unchanged. Notifications follow successful persistence.
Received-message and bootstrap persistence runs under the handle mutex. It must not call back into that handle.
Recovery saves the rejoined handle before publishing it. If publishing fails, restart loads the stored handle.

The host registry owns ambiguous adoption saves. Use `mutationID` as the state save's write identity
and mark the group uncertain. Block opens, seals and bootstrap until read-back settles the save.
Reload the committed handle before returning a settled result to the peer.
`simpleHandleAccess` supplies serialisation and write forwarding. The host supplies this ambiguity
resolution in its persistence and registry layer. The peer resolves only state-free
`ControlStore.apply` ambiguity through `lastMutation()`, with backoff capped at 15 seconds.

## Applying a commit inside a host transaction

Managed `processCommit` runs `applyCommit` with a private lazy resolver under one source owner.
Buffered control preparation uses its existing owner and attempt.
Standalone hosts projecting commits into their own tables can call `applyCommit` inside their transaction.
Its host resolver remains explicit and must not acquire another owner or call public crypto roots:

```ts
const result = await applyCommit({
  handle,
  commit,
  senderDID,
  resolveLedgerEntries: (ids) => resolved(ids), // must not take the handle lock
  entrySlot,
  ownDID: identity.id,
  persist: async (staged) => {
    const write = adoption?.({
      incarnation: key.incarnation,
      epochAfter: Number(staged.epoch),
      removed: !staged
        .listMembers()
        .some((member) => member.leafIndex === staged.state.privatePath.leafIndex),
      epochAuthenticator: staged.state.keySchedule.epochAuthenticator.slice(),
    })
    await store.save(staged, write)
  },
})
if (result.applied) {
  // write result.rosterAfter, result.surfacedEntries, ... and commit
}
```

Here `adoption` is the incoming `CommitContext.adoption` factory. `store.save` participates in the
host's root transaction. It commits the state and adoption write together with any projections.
The host publishes only after that transaction settles.

It refuses non-Commit bytes, a frame at another epoch, and this member's own authenticated commit
before any resolver or mutation runs. `applied` means the handle took the commit's state; `advanced`
means the epoch moved. A commit removing this member is applied without advancing. The result
carries both rosters, the ledger length before, the committer, and the verified non-`kumiai.*`
entries the commit appended, repeats kept. `MissingLedgerEntriesError`, resolver faults and store
faults propagate: map them to a throw from `processCommit`, never to `advanced: false`, which the peer
steps over as a commit it will never apply.

## Recovery secret

`exportRecoverySecret` defaults to `deriveRecoverySecret`, the anchor KDF. A host whose groups
already rendezvous on another secret passes `recoverySecret: (handle) => ...` for every restore of
those groups: both the commit and the rendezvous topic follow it. A result under 16 bytes or a throw
is refused; the default is never tried as a fallback.

## Two seals, one exporter

`wrap`/`unwrap` carry app traffic and are ratchet-backed: each open consumes a message key and
mutates the handle. `sealEntries`/`openEntries` carry a commit's ledger-entry blob under a key
exported from the epoch, so opening is **pure** and may run from inside the apply of the commit that
carries it — which is the only place it does run, and which the ratchet-backed pair cannot serve.
The two use different exporter labels deliberately: the topic secret names a topic and is handed to
anything that derives one, while the entry key opens the group's control-ledger bodies.

The sealed blob is `[ VERSION(1) | NONCE(24) | CIPHERTEXT ]`, XChaCha20-Poly1305. The version byte
sits inside the blob rather than in the frame header so that an unknown version fails the _open_ —
survivable, the commit is filed as poison and stepped over — rather than the _decode_, which would
leave a peer stepping over frames without ever classifying one and never learning the group moved on.

## Where this diverges from the doubles

Documented on the factories themselves; the conformance suite in `@kumiai/rpc-conformance` pins each
one. The ones a host is most likely to trip on:
- **`unwrap` opens retained past epochs.** It authenticates the sender against that epoch's roster.
  Future epochs and past epochs outside retention throw `FrameEpochError` under the handle lock.
- **`exportSecret` derives from MLS exporter state.** The fake uses HMAC to model epoch separation,
  while the real port derives from the handle's exporter secret.
- **`wrap` mutates.** It consumes a per-message ratchet key, so sealing the same plaintext twice
  gives different bytes.
- **`exportRecoverySecret` is derived from the group's genesis anchor, which is public.** MLS has no
  lifelong group secret, so there is nothing confidential and epoch-independent to derive it from.
  Anyone who has seen a `GroupInfo` for the group can compute the rendezvous topic. That is tolerable
  for what the topic is for — a stranded peer, and a removed one, must both be able to name it — but
  a host must put nothing on it that confidentiality depends on.

## Validated registry cold access

`createGroupHandleRegistry({ persistence, providerID, packages, recovery })`
provides `start()` and `access(groupID)` over device persistence. The provider ID must match
`persistence.providerID`, and the recovery identity must own the device. `start()` checks device
restore work and lifetime restore flags; this core refuses pending restore work. Access restores
and validates active state using the library restorer and supplied recovery options, including
policy/resolver callbacks and key retention of at least 1000 generations and forward ratchet steps.
Managed factories accept no restoration hooks. Private commands decode library candidate envelopes;
cold access always validates the stored state. Standalone host adapters retain custom restoration
and use `InvalidCandidateError` for undecodable candidates while preserving operational failures.

`packages` must describe the same provider and owner as `persistence`. Each non-empty source ID names one source/store pair with matching kind.
The factory validates identities, unique IDs and callable operations before registration. It copies descriptors while preserving callback and store identities.
Descriptors must truthfully identify one provider/loss boundary. Validation cannot inspect arbitrary host callback implementations.
Empty source/store arrays support genesis-only use. Welcome seeds require their package source and kind to be registered before private restoration.

`createRegistryPeer` supplies a private, non-revoking automatic rotation at the application generation ceiling.
The default `buildKeyRotation` serialises its candidate as a library envelope containing
`state: Uint8Array`, `credential: MemberCredential` and `ledger: Array<string>`.
Managed candidate envelopes and journals stay inside commands. Standalone control builders,
validation ports and adoption ports accept host `restoreCandidate` adapters. Those adapters also
accept the library envelope through `decodeAutoRotationCandidate(bytes)`, then `decodeClientState`
and `restoreGroup` with its credential, ledger and recovery options. Invalid envelopes throw
`InvalidCandidateError`.

`recovery.options.keyRetention.retainKeysForEpochs` defaults to `4` and accepts integers from `1`
through `32`. Other values throw `KeyRetentionRangeError`. Restored state must fit the configured
epoch and skipped-generation limits.

Providers must register the internal entry capability and an equivalent shared coordinator
binding token for all root group wrappers on the same database ownership boundary. The registry
owns that token: a second live registry is rejected synchronously before any load, restoration or
subscription. Separately constructed memory devices over one database share the token, even
though their `groups` objects differ. Spreading or copying a wrapper does not inherit registration.

Registry-issued and accepted handles are permanently send-denied. Derivatives inherit denial.
Control-build `restoreSource` permit clones and `restoreCandidate` results are denied for every host.
Managed recovery and adoption restore privately. Simple access otherwise preserves application sending.
Independently restoring host-owned raw keys remains a trusted-code exception. Registry diagnostics
return public identity and counters; they expose no sender handle, clone, state or credential.

Cold access shares in-flight validation and caches validated records rather than mutable handles.
Managed `read()` returns a copied `GroupReadSnapshot`: source, epoch, roster, ledger and ledger completeness.
`readControl()` returns that snapshot with `PublicControlSnapshot`, excluding journals, candidate
bytes and recovery keys. Neither method accepts a callback. Private mutation uses named commands;
`adopt(candidateRef, expected, write)` accepts an opaque registered candidate reference.
Keys, runtime authenticators and membership sets are defensive copies.
Runtime identity comes from current installed trust, while administrative initial identity stays
historical. Safety holds, terminal/removed state, persisted strand and MLS lapse determine send admission.
Missing or retired runtime returns null. The access exposes retirement-hook registration for
subsequent lifetime operations.

`GroupUnavailableError.reason` distinguishes `absent`, `deleted`, `state-unreadable`, `invalid`,
`restore-pending` and `recovery-unavailable`. A surviving lifetime with missing metadata is invalid.
Missing, corrupt or empty-spent retained trust records `recovery-unavailable`.
Null or corrupt state cannot use cached bytes, including at an unchanged state version, and failed
restorations are never cached. Pure reads advance no persistence revision or state version.

## Application leases and ephemeral crypto

`access.seal(plaintext, { aad, intent })` returns `SealedApp`: ciphertext, epoch and the generation consumed under the handle mutex.
`intent` is `log` or `ephemeral`. `access.receive(frames)` returns one `ReceiveResult` per `ReceiveInput`, with opened bytes or a refusal.
`ReceiveInput.expectedAAD` is checked before reading sender data. Logged frames use durable `openBatch` instead of ephemeral `receive`.
`access.runtime` supplies defensive membership snapshots and `onEpochChanged` subscriptions.

Reservations belong to an incarnation, epoch and authenticator. Installation reserves 16 generations, renewal starts below four remaining, and the ceiling is 500.
Reservations advance committed state by encrypting and discarding, then permit a private send copy to use the reserved range after commit proof.
Restoring stored state needs no additional lease skip.
S1(a): the copy's limit never exceeds the committed stored own application generation.
S1(b): no other send-capable handle holds a generation below that committed value.

Ownership transfer denies the supplied handle, waits for exclusive access and captures bytes. Reservation mutates only a private restore.
Same-identity saves preserve maximum progress. New epochs reset the ceiling, and new incarnations inherit no lease.
Owner loss, identity or eligibility changes, and unaccounted foreign versions drop the copy. Failed seals and unused generations count.

Ephemeral seals and receives perform no persistence and initiate no provider transaction. Independently scheduled maintenance commits lease warm-up and renewal.
A cold ephemeral seal after restart or owner drop throws `ApplicationLeaseUnavailableError` until warm-up commits.
Exhaustion rejects the ephemeral call without storage work. Durable seals may wait for maintenance.
`ApplicationLeaseUnavailableError.reason` is `cold`, `exhausted` or `deferred` when eligibility prevents lease creation.

Ephemeral consumed tuples prevent repeat opens in one process. One replay of an opened frame after restart can succeed.
Registry ephemeral receive refuses every sender generation at or above 500 per epoch, including legacy senders. Durable opens retain their existing rules.
Fork-halt, recovery-unavailable and spent-set-corrupt conditions block seals and new opens, live and after restart.

At effective next generation 500, admission reports `rotation-required`. New durable acceptance refuses while already sealed frames may publish.
Accepted entries awaiting sealing remain held until rotation. `createRegistryPeer` schedules one deterministic, non-revoking rotation outside the serial lane.
Any member can rotate with an update path, empty proposals and entries, and unchanged roster and ledger.
The app anchor stays unless membership changes. Closure triggers admission re-evaluation, with live builds and spent-source markers still respected.
Withheld rotation remains `rotation-required` non-delivery without creating a safety hold or strand.

Public `enqueue` and `commit` throw `TypeError` for operation IDs beginning `kumiai/internal/`.
These internal outcomes stay out of host callbacks and `outcomes()`, including after restart. The registry consumes their exact durable IDs.

`MLSEncryptor` uses ephemeral `seal`, batches `receive`, and checks publisher identity against `peerDID` and committed membership.
Its `role` is `dialer` or `listener`. Only outstanding dialer replies may use retained past-epoch or unnamed frames.
`trackPublish(hub)` removes failed publication tracking. `clear()` clears request tracking, and `watchPeerRemoval(dispose)` closes unavailable or removed peers.

For a buffered encrypted tunnel, construct the hub-client view before the encryptor and transport, then register the removal watcher.
`createBufferedEpochInspection` adapts committed runtime epochs for unauthenticated buffering. Unknown or malformed ciphertext passes through to MLS admission.
Build `createBufferedPeerHubView` on `peer.mailbox` to share the peer's receive lane without opening another hub receive channel.
Registry hosts obtain it from `registryPeer.peer()?.mailbox`. This shares one peer's lane, not a device-wide multiplexer across several `GroupPeer`s.
A tunnel lives no longer than its peer.
After a switch, incarnation change or hub move, dispose the transport, stop the watcher, clear the encryptor, then dispose the view.
Rebuild on the new `registryPeer.peer()` with fresh registry access and source authority.

```ts
const peer = registryPeer.peer()
if (peer == null) throw new Error('Registry peer is not running')
const sourceWire = await registry.sourceWire(access.key)
const view = createBufferedPeerHubView({
  hub: peer.mailbox,
  peerDID,
  groupID,
  epochs: createBufferedEpochInspection(access.runtime),
})
const encryptor = new MLSEncryptor({ access, sourceWire, peerDID, role })
const transport = createEncryptedHubTunnelTransport({
  hub: encryptor.trackPublish(view),
  encryptor,
  groupID,
  sessionID,
  localDID,
  sendTopicID,
  receiveTopicID,
})
const unwatch = encryptor.watchPeerRemoval(() => transport.dispose())

// Dispose in this order so teardown can finish using the view and encryptor.
await transport.dispose()
unwatch()
encryptor.clear()
view.dispose()
```

Import `createBufferedPeerHubView` from `@kumiai/hub-client` and `createEncryptedHubTunnelTransport` from `@kumiai/hub-tunnel`.
Import `createBufferedEpochInspection` and `MLSEncryptor` from `@kumiai/mls-rpc`.

## Durable group safety

`GroupSafety.epochAuthenticator(key)` reads a defensive copy of active installed trust without writing.
`reportFork(key, evidence)` validates the active incarnation and committed identity before latching and atomically storing evidence with its event.
`recover(key, choice)` persists a resync choice before any network use, then moves or rejoins (see Hub migration). A successor choice retires the source (see Successor retirement).
`status(key)` returns `{ hold, condition, evidence, manualRecovery }`. `clearHold(key)` and `clearTombstone(groupID)` are the only release operations;
there is no floor reset or general hold clear.
The factory requires a registered registry and persistence sharing its coordinator binding, plus `resolveTarget(targetID)` for registered targets.

`forkHalt` and `recoveryUnavailable` are immutable incarnation fields.
Deletion and replacement preserve old-incarnation evidence and events, including fork-halted tombstones.
`events(key)` supplies the complete durable safety event list, including host and registry diagnoses.
`ackEvent(key, id)` removes only the event, never either safety field.
Identical field reapplication preserves the original body and does not recreate an acknowledged event.

`AppOutbox.ackEvent` rejects stored safety events with `TypeError`. Absent IDs are no-ops.

Registry mutation, replacement, adoption and direct crypto refuse either safety reason with `GroupSafetyHeldError`.
Registry safety sinks immediately update MLS admission and hold live peers before durable writes complete.
Restart loads committed fields before network work.
Already opened handlers, stored outcomes/events and independent Welcome delivery remain serviceable under a safety hold.
Live control deadlines still report provisional unknown through storage-only work.

Hosts derive `judgeWelcomeAdmission`'s `held.forkHalted` from `forkHalt` alone.
`recoveryUnavailable` alone permits an otherwise admissible Welcome into the next incarnation when retained trust is valid.
Missing, unreadable or empty-spent trust refuses seed as unavailable without changing admission state.
Neither Welcome nor GroupInfo reconstructs the spent set. Ordinary readmission refuses a fork-halted tombstone.
After lost spent trust, retirement to an already admitted successor group (another groupID) remains the explicit exit.
After total key and database loss there is nothing to corrupt: the app re-invites the device into the same group.

A validated latch survives failed or ambiguous writes in the current process. Only proven commits survive restart.
A crash before durable writing can lose volatile host evidence.

## Checkpoints and fork notices

The registry peer creates its own checkpoint service and forwards it as `options.checkpoints`.
Apps read notices and exchange frames through a service of their own over the same registry:

```ts
const checkpoints = createCheckpointService({
  registry,
  key,
  identity,
  onForkNotice: (event) => app.notify(event.kind, event.notice),
})
// Unacknowledged events replay after restart.
for (const event of await checkpoints.events(key.groupID)) app.notify(event.kind, event.notice)
for (const notice of await checkpoints.forkNotices(key.groupID)) {
  if (notice.closedAt === null)
    app.review(notice.splitEpoch, notice.branches, notice.atRisk, notice.coverage)
  await checkpoints.ackForkNotice(key.groupID, notice.id, notice.revision)
}

// Portable exchange: signed frames out, frames from another device in.
const frames = await checkpoints.exportCheckpoints(key, [epoch])
await checkpoints.importCheckpoint(key, theirFrame)
const fact = await checkpoints.checkpointFact(key, epoch)
const ours = frames[0]
if (fact !== null && ours !== undefined) {
  const comparison = await verifyCheckpointPair({
    first: ours,
    second: theirFrame,
    localRosterFact: fact,
  })
  app.notify(comparison.kind)
}
const coverage = await checkpoints.checkpointCoverage(key.groupID)
app.notify(coverage.effectiveFloor, coverage.gaps)
```

`exportCheckpoints`, `checkpointFact` and `checkpointCoverage` return defensive copies. Imports carry no provenance: they compare like received frames.
`verifyCheckpointPair` (`@kumiai/mls`) verifies two frames against a local roster fact without any store.
`onForkNotice` runs once per event per service after the proven write, outside the owner gate; a throw is ignored.
Coverage lists `retained` ranges, `gaps` (`pre-join`, `skipped`, `expired`) and the `effectiveFloor` across incarnations.
Format, budgets, retention and detection limits are in the `@kumiai/rpc` README.

## Branch abandonment

`branch-abandoned` events arrive through `GroupSafety.events(key)` and are acknowledged with `ackEvent`:

```ts
for (const event of await safety.events(key)) {
  if (event.kind !== 'branch-abandoned') continue
  // Resend own messages from the app's copy; plaintext is not retained.
  await app.resend(
    event.ownMessages.map((message) => message.id),
    event.coverage.ownMessages,
  )
  app.redoMembership(event.membersAdded, event.membersRemoved, event.epochs)
  await safety.ackEvent(key, event.id)
}
```

## Group conditions

`status(key).condition` is `not-member`, `spent-set-corrupt` or `null`; `evidence` is the latest `NotMemberEvidence`.
`registryPeer.status()` reports the same conditions per peer:

```ts
const { hold, condition, evidence, manualRecovery } = await safety.status(key)
app.notify(hold, condition, evidence, manualRecovery)
const status = registryPeer.status()
if (status.kind === 'not-member') {
  // Diagnostic: status.retrying is true and recovery continues.
  const corroborated = status.evidence.responderDIDs.length > 1
  const persisted = Date.now() - status.evidence.observedAt > app.persistenceWindowMs()
  app.showNotMember(status.evidence.responderCount, status.pendingReason)
  if (corroborated || persisted) app.offerReinvite(key)
} else if (status.kind === 'spent-set-corrupt') {
  app.showSpentSetCorrupt(status.eventID)
} else if (status.kind === 'pending') {
  app.showPending(status.reason)
}
```

The `not-member` arm carries `retrying: true` and an optional `pendingReason` (`no-reply`, `no-eligible-responder`, `target-behind`, `target-unresolved`).
`responderDIDs` and `responderCount` count distinct responder DIDs and survive restart. Events emit once per new evidence, coalesced like notices.
One not-member row stays active per incarnation; superseded evidence keeps at most eight inactive summaries (oldest pruned with
their events). Rows store no sealed reply.
Do not dispose or delete on first evidence: wait for another responder DID or for the condition to persist.
That wait is app policy, not a protocol threshold; disposal, deletion and re-invitation stay with the app.

Seed and trust reads throw `SpentSetCorruptError` (the `@kumiai/rpc` class, re-exported; optional `key`); `reportFork` under corruption records the condition and throws `GroupSafetyHeldError`.
`not-member` never refuses sends or admission. While a manual recovery is authorised, resume does not stop on spent-set corruption: movement is rejoin-only.
If that rejoin's start finds corruption, `recover()` rejects with `SpentSetCorruptError`; the condition stays persisted.
The condition is reported again once no manual recovery is pending.

## Clearing reported halts

```ts
await safety.reportFork(key, evidence)
// Later, once the app has resolved its own report:
await safety.clearHold(key)
```

`clearHold` lifts only an app-reported halt (`producer: 'app-report'`) on the active incarnation; anything else is a no-op.
It never touches spent-set corruption, `not-member`, unsupported-version holds, internal latches or legacy halts (no `producer`).
Evidence and events stay as history. Live peers resume only after the clear is proven, through the ordinary commit walk; a stranded peer then recovers. No resync is forced.
Legacy and internal halts leave through manual recovery: resync rejoins (never a current move) or successor retirement.

## Hub migration

```ts
const safety = createGroupSafety({
  registry,
  persistence,
  mls,
  resolveTarget: async (targetID: string) => {
    const target = targets.get(targetID)
    if (target === undefined) throw new Error(`Unknown target ${targetID}`)
    return target
  },
})
// Call-time target, for example a new hub while the old one is down.
const installed = await safety.recover(key, {
  mode: 'resync',
  target: { targetID: 'hub-b', hub: newHub, commitTopicID: newCommitTopicID },
})
app.route(installed)
// Or a registered target through resolveTarget; allowOpenFork overrides only the open-notice check.
await safety.recover(key, { mode: 'resync', targetID: 'hub-b', allowOpenFork: true })
```

`recover(key, { mode: 'resync', target: { targetID, hub, commitTopicID }, allowOpenFork })` moves a group to a destination the app selects.
kumiai never chooses destinations or creates successors. The selected binding is saved before the source peer stops.
The destination commit topic is the binding's `commitTopicID`; rendezvous and checkpoint topics stay derived from the recovery secret.

A device moves current only when `canMoveCurrent` holds against the saved record inside one owner transaction.
That requires readable state, a complete ledger, no known lag (strand, stranded or incomplete cursor, cursor epoch behind state, `recoveryEpochFloor` above state),
no commit slot, operation, Welcome, unresolved app publication or settlement, and zero other pending owner work.
It also requires no hard hold, no `not-member` or `spent-set-corrupt` condition and no active rejoin.
Active rejoin covers ordinary X, a pending fork recovery intent (including one this authorisation abandoned) and a saved manual candidate.
An open fork notice refuses too, unless the saved `allowOpenFork` is true; that override touches nothing else.
Freshness is the absence of known lag. It proves nothing against a hub that withheld frames.

A current move keeps the GroupKey, MLS state and every hold. It resets hub positions (commit cursor, checkpoint receive cursor, app-topic cursors)
and re-queues retained checkpoint publications with their exact frames. The peer restarts on the destination only after the move is proven.
The first device publishing on an empty topic starts its log at its current state; others compare-and-set after it.
The same transaction forgets the incarnation's app-topic read positions (`AppCursorStore` from `ports(key).cursor`), so the
destination drain reads each app topic from its oldest retained frame; a resumed move after restart does the same. No host action is needed.
A host supplying its own `AppCursorStore` must clear it itself.

Every other device rejoins through captured recovery from destination responders, checked against retained trust.
It publishes nothing to the destination log before an authenticated reply. A confirmed rejoin installs a fresh incarnation without holds.
Source holds and evidence stay as history. A failed attempt leaves source state, routing and holds intact.
A device that arrives ahead of the destination's responders stays pending with `target-behind` unless R2/R7 fork-floor evidence applies.
Apps must move every device. Separate hubs cannot exchange checkpoint evidence, so a partial migration can split undetectably.
Restart resumes only the saved destination; an unresolved binding, or a resolved hub missing a transport method, pauses with `target-unresolved`.
Only `targetID` and the sealed `commitTopicID` persist. After restart, `resolveTarget(targetID)` must rebuild that exact binding; a mismatch pauses without fallback.
`status(key).manualRecovery` shows `pending`, `paused` or `completed`. A pending fork recovery counts as active rejoin; authorising manual recovery abandons it.
Expired fork evidence or a head in a retained-range hole leaves automatic healing `target-behind`; manual resync is the exit.
Manual resync proceeds under fork halts (app-reported, internal or legacy) by rejoining; it never moves current while held.

## Successor retirement

```ts
const successor = await safety.recover(key, { mode: 'successor', successor: successorKey })
// Optional: allow a later Welcome to readmit the retired group.
await safety.clearTombstone(key.groupID)
app.route(successor)
```

`recover(key, { mode: 'successor', successor })` retires the source in favour of a group the app already created or joined through normal admission.
The successor must be a different, available group admitted at exactly that key; otherwise `ManualRecoveryUnavailableError` refuses before any write.
kumiai checks the successor through its own gate only, persists the choice, drains source work and retirement hooks (stopping the source peer), then commits in one transaction:
the source lifetime becomes a tombstone, abandoned operations and superseded manual candidates become `unknown` outcomes, uncertified outbox entries fail with events,
the choice completes and a `SuccessorTombstone` row records `source`, `successor`, `authorisationID` and `retiredAt`. It returns the successor key.
Nothing is copied: no state, ratchets, messages or roster. Owed outcomes, Welcomes, certified settlements, events and halt evidence stay serviceable as history.
Retirement reads no private state or retained trust, so corrupt source state or trust is no obstacle. Failure leaves the source, its routing and any halt intact.
A successor choice supersedes a pending resync, and a later successor choice replaces an unexecuted one in place; a resync never supersedes, and an executed choice is final.
Restart resumes only the saved successor when the app calls `recover` again. A group cannot be its own successor.
A pending successor choice blocks a resync of the same source, but not automatic or fork recovery: until it executes,
the source heals as an ordinary peer.

An open tombstone refuses every Welcome into the source group with `SeedAdmissionRefusedError` reason `successor-tombstone`, including newer or unspent ones after restart.
`clearTombstone(groupID)` releases only that block. Spent-authenticator checks, fork halts and other safety latches still apply to later admissions.
Hard-held devices never answer recovery requests, and manual resync never opens that lane. When every device is halted, successor retirement is the exit.
Application code owns successor creation, admission, routing and member migration.

## Registry app crypto

`createGroupCrypto({ access })` accepts registry access and owns its pending store.
Durable `unwrap(bytes, { frame, expectedAAD })` opens through a singleton `access.openBatch` transition.
The rpc frame reference needs only `id`, `topicID`, `protocol`, `segment` and `position`.
Crypto binds the registry access's GroupKey. A different supplied key refuses with `AppFrameStorageError` caused by `DisplacedGroupHandleError`.
Frame IDs pass through unchanged. A mismatched ciphertext ID refuses as a crypto error.

```ts
const access = await registry.access(key.groupID)
const crypto = createGroupCrypto({ access })
const records = await crypto.pending.list()
const results = await crypto.unwrapBatch(frames)
```

Pending records include the GroupKey, authenticated procedure, sender, epoch and idempotency key.
`pending.complete(id)` completes a saved record. Replaying an uncompleted occurrence returns its saved record without reopening.
`unwrapBatch` preserves mixed per-input results, so a crypto refusal leaves valid siblings usable.
Singleton unwrap maps unretained past and future epochs to `FrameEpochError`, and malformed authenticated plaintext to `InvalidAppEntryError`.
Storage failures become `AppFrameStorageError` with the original cause. Safety and batch-size errors pass through unchanged.
Other crypto refusals throw plain `Error` instances. `wrap` and frame-less `unwrap` use `mutate`.

## Application settlement and retirement drain

Registry peers wire durable publication with the current access:

```ts
const access = await registry.access(key.groupID)
const peer = createGroupPeer({
  ...peerParams,
  sourceWire: await registry.sourceWire(key),
  crypto: createGroupCrypto({ access }),
  appOutbox: device.groups.ports(key).outbox,
  appPublication: createRegistryAppPublication(access),
  openedDeliveryContext,
})
```

`appPublication.prepare(entry, floor)` commits the attempt together with consumed MLS send state
and its lease, returning prepared bytes and a proof snapshot. `snapshot(protocol)` reports the
current identity, state/seal versions and topic, or `null` when unavailable; `assertRoot()` rejects
ownership reentry synchronously. Ciphertext stays in memory; uncertified restart may reseal with a
fresh publish ID and repeat delivery.

Host `AppOutbox` implementations must supply `recordSettlement(seq, obligation, expected)`,
`loadSettlement(seq)`, `events()` and `ackEvent(id)`, in addition to their existing storage methods.
Settlement compares identity, state version and attempt atomically before persisting the obligation.
Events replay accepted/published/failed statuses until acknowledged. Absent event IDs are no-ops;
safety event IDs must go through `GroupSafety.ackEvent`.
The frozen finaliser removes certified entries and writes `published` from stored obligations,
without opening crypto or contacting the hub, including under safety holds after restart.
`finaliseAppSettlements({ persistence, key })` exposes this service; registry startup/access and
retirement join it per group. Pending declared restore blocks ordinary finalisation.

`peer.drainOpened()` is one-way: it permanently stops new pulls and opens on that peer and waits
for persisted opened records and admitted completions. It does not decrypt sealed backlog.
Create a replacement peer to resume opening. `dispose()`/`drained()` join admitted work and transfer registry finishing debt before peer closure.
`registry.drainOpened(key)` and `drainStoredOpened` serve stored plaintext without restoring old crypto.
Delivery and source-completion faults reject current joins with the error and are reported while
the storage worker keeps retrying under its protocol claim. Attached peers receive stalled/resumed
notices. Rejoin after recovery; a rejected join preserves the saved plaintext and retry ownership.

Pass optional `deliverOpened(record)` and `openedDeliveryContext` to `createGroupHandleRegistry`
for delivery without an attached peer. `deliverOpened` requires the context. Reuse that exact context
for registry peers and storage delivery; `createRegistryPeer` forwards a registry-supplied context
through its factory options. `createOpenedAppHandler` from `@kumiai/rpc` can adapt protocol handlers.
An explicit registry delivery callback takes precedence. Without it, an attached source peer's durable
handler serves that source's unadmitted records until detachment. Live handoff and storage claims
remain exclusive through completion. Without either handler, opened records remain pending.

Resync, Welcome readmission, successor retirement and deletion wait for opened records and certified
publication obligations before clearing transport. The retirement timeout has been removed: a failed
or never-settling handler can block lifecycle indefinitely while preserving plaintext.
`RegistryPeer.status()` reports `{ kind: 'switch-blocked', key, reason, pending }`, where `reason` is
`'opened-records'` or `'publication-settlement'`; successful drainage clears the block.

`OpenedDeliveryReentryError` (from `@kumiai/rpc`) refuses a handler joining its own peer's drain/disposal
or a same-group registry lifecycle. The check runs synchronously before waits or mutations;
Promise-returning entry points return a rejected Promise. The shared delivery context preserves
this refusal across awaits independently of the ownership context.

## Delivery lifecycle and the 0.14 adapter contract

Public peer signatures remain unchanged: `drainOpened(): Promise<void>`, `dispose(): Promise<void>` and `drained(): Promise<void>`.
`registry.drainOpened(key)` and `drainStoredOpened({ persistence, key, deliver, openedDeliveryContext })` continue to drain saved plaintext.
Registry and live delivery share one generation-scoped owner/executor for each coordinator binding and exact group incarnation.
Records follow `pending → dispatching → finishing → settled`.
Canonical completion publishes durable proof after root outcome, before fallible projection notification.
Removing a row can leave cursor coverage or projection acknowledgements unfinished. Finishing retries never reinvoke the handler.
The shared protocol claim excludes same-protocol successors through final finishing, while other protocols and groups can proceed.

Health joins and ownership joins have different purposes.
Current handler, discovery or finishing failure rejects a health observation while background retries retain ownership.
A fresh join re-evaluates current failure and can succeed after recovery. Retry start, reset, expiry and handoff cannot manufacture recovery.
Successful inventories reconcile all owner-active IDs, including absent unindexed records and predecessors when a successor is selected.
A failed inventory read cannot reconcile records or attribute its failure to the previously completed record.
`delivery-failed` notices deduplicate diagnostic fingerprints and retain the latest error object.
Changed diagnostics update the episode, and final settlement emits one resume. Unknown-protocol and ciphertext blockers remain separate causes.

Custom `OpenedDeliveryBinding` implementations must supply required `generation` and `delivery: { owner, executor }`.
The key, canonical completion, optional `failureSignal`, and `list`, `complete`, `claim` and `attach` delegates must match that generation.
Sources attach with `prepare`, `handoff`, `completed`, and a matching `handler` or `deliver` callback.
Coverage publishers provide `subscribeFinishChanges`; protected projection work can be joined through `joinStarted`.
Detach may return a promise and must join protected work before revoking remaining projection authority.
The same `openedDeliveryContext` binds registry, peer and storage dispatch. Wrong keys or contexts refuse before work registration.

A failed service remains failed until explicit replacement with healthy capability authority.
Replacement joins old executor work, started roots and stable protocol claims before hydrating durable rows and finishing debt.
It publishes complete immutable bindings, matching signals, completion and delegates to every registered pending facade together.
It never resets the failed owner in place. Old captured facades refuse before invoking stale capability delegates.
Hosts reconstruct peers and adapters against the replacement binding. Late old proofs and notifications cannot mutate the new generation.

Deferred finishing records its generation-bound revision before reading coverage, then waits for a later revision.
The waiter rechecks the revision when registering, so coverage changes between read and registration cannot be lost.
Projection attachment, coverage updates and canonical cursor commits automatically wake deferred finishing without host retry or polling.
Missing ordered prefix proof defers cursor advancement. Revoked volatile captures cannot bridge a gap.
Entry-capability reads reconstruct durable debt from rows, receipts and cursor evidence without using detached peer callbacks.

Terminal drains fence producers and register outstanding opens before sealing their scope, including dormant saved records.
Only successful preparation and that sealed scope are cached. Each call makes a fresh health observation after any earlier rejection.
Hosts call `dispose()` and await `drained()` before replacing a peer.
Portable peers join local roots and retain local delivery failure. Registry-bound peers transfer durable debt before closing peer capabilities.
Teardown revokes volatile projection captures, joins protected started roots, detaches once and closes the settlement boundary once.
Registry-owned record/discovery failure remains observable through registry joins and does not reject a successful peer transfer.
Peer-owned join, detach, release and close failures still reject teardown. Repeated calls preserve the first such failure, including undefined or null.
No retry calls a closed peer facade. A never-settling protected root keeps teardown pending even when a health join has already rejected.

Drain handles retain operation ownership independently of scheduling focus.
Focus changes preserve per-operation progress, backoff and checkpoint leases. Actual candidate-slot replacement or obsolete authority retires the affected operation.
Host detail falls back to the most recently selected unresolved or failed operation. Host skip captures that displayed operation.
Control abandonment captures control work. Source give-up captures the source-slot operation, preserving concurrent control work in either selection order.
Slot-specific peer paths retain captured handles. General retry kicks and `retryAppDelivery()` reset and enqueue every live waiting operation.
Give-up freezes scopes/frontiers and preserves submitted decisions and notice debt across replacement. Notice acknowledgement never deletes an exemption.
Fair turns serialize host I/O across operations. Shared ciphertext is charged once, and capacity-paused intake still allows staging already known bytes.
Health changes invalidate head proof while preserving monotonic traversed frontiers.

Ordinary commits can progress after durable staging without waiting for handlers.
Preparation stays reversible and uses no terminal helper. Phase-2 revocation synchronously calls the source-stop latch before backend submission.
Full handoff, teardown hooks and peer disposal remain source-captured cleanup after proven commit and ownership release.
Custom obligated access still fails closed without submission fencing. Switch IDs remain stable across positively identified fence aborts.

## Captured registry recovery

`createRegistryGroupMLS` constructs asynchronously from retained trust and stored identity, without restoring private MLS state.
Missing or corrupt private state permits recovery. Missing or unreadable retained trust produces `recovery-unavailable` and requires manual re-invite.
The public `RecoverySource<TTrust>` and `ResyncProof` types come from `@kumiai/rpc`.
`RegistryRecoverySource` narrows trust to `GroupRecoveryTrust`. `RegistrySwitchWrite` restricts the incarnation switch write.

```ts
const registryPeer = await createRegistryPeer({
  registry,
  key,
  recovery,
  target,
  continuation: createRecoveryContinuationPort({ registry, persistence }),
  createMLS: (current) =>
    createRegistryGroupMLS({
      registry,
      key: current,
      recovery,
      target,
      identity,
      entrySlot: createLedgerEntrySlot(),
    }),
  createPeer: createPeerForIncarnation,
})
await registryPeer.ready
```

On resumed switches, `ready` may resolve with `peer()` null. Poll `status().kind === 'running'` and `peer() !== null` before use.

`registryPeer.status()` reports:

| Kind | Meaning |
| --- | --- |
| `starting` | Initial build is being prepared. |
| `running` | The current build is installed. |
| `switching` | Recovery is switching the build. |
| `switch-blocked` | Opened records or publication settlement must drain. |
| `pending` | Recovery awaits proof or a target. |
| `pending-app-drain` | Retained application coverage or a fence retry is pending. |
| `spent-set-corrupt` | Retained spent trust is corrupt. |
| `not-member` | Authenticated roster absence was observed. |
| `source-revoked` | Captured source admission closed, with an `error`. |
| `receive-ended` | The current build's receive lane ended, with an optional `error`. |
| `failed` | The coordinator failed, with its terminal `error`. |
| `disposed` | The owner was disposed. |

`disposed` takes precedence over every status. Otherwise, the first `failed`, `source-revoked` or `receive-ended` holds, including during blocked switches.
Below terminals, precedence is `spent-set-corrupt`, `switch-blocked`, `switching`, `not-member`, `pending`, `pending-app-drain`, then `running`.
`registryPeer.appDrain()` returns the inner peer's `PendingAppDrain` independently of the displayed status.
It retains stopped-source detail until another build installs, including when a coordinator failure stops the peer.
Detail includes the source key, transition, path, from/to and evicted epochs, per-topic progress, attempts, `nextRetryAt` and `lastError`.
`observation-lost` reports missing ingress coverage. `fence-retry` reports invalidated coverage even when all frame obligations have settled.
Expected switch revocation is build-scoped and projects `switching`. Unmarked external revocation remains terminal.
Destination installation clears the expected-closure mark. Callbacks from replaced builds cannot classify the destination's closure.
A successful manual recovery installation clears its recoverable failure and consumes the held error.
Restore-quarantine failure is terminal for that coordinator; complete D2 resync and construct a new `RegistryPeer`.
A newly installed build clears the previous build's `receive-ended`. Its own lane can report `receive-ended` again, including during construction.
Notices from stopped or replaced builds are ignored. `drained()` still rethrows a held coordinator failure after disposal.
Pass `onReceiveEnded` to handle lane loss and reconnect through a fresh peer. The callback receives `{ error?: unknown }` and cannot interrupt the registry by throwing.
Pass `onRecovery` to receive coordinator failures through the existing rpc `RecoveryEvent` shape (`phase: 'failed'`, `reason: 'error'`).
The event identifies the saved attempt and uses `target.topicID` as `groupID`. Callback failures cannot replace the coordinator error.
Use the same callback for the incarnation peer's `onRecovery` to observe both recovery stages.
An unresolved switch proof exposes `pending`, with no peer. On resumed confirmed switches, `ready` resolves independently of that proof.
Retries have no count or elapsed-time bound. Their backoff caps at 15 seconds, and disposal stops retries.

The host's `createPeerForIncarnation(key, options)` supplies the actual incarnation's control, crypto, anchor, cursor, outbox and `appPublication` ports.
It spreads `options` into `createGroupPeer`, preferring `options.hub` and `options.control` over its own.
That forwards `sourceWire`, `onSourceRevoked`, `onReceiveEnded`, `completion`, `openedDeliveryContext`, `internalOperations`, `mls`, `checkpoints`, `manualRecovery`, `recoveryTarget`, `onNotMember`, `recoveryOnly`, `onConfirmedRecovery`, `settleAcceptedRecovery`,
both reconciliation callbacks, `continuation`, `recoveryCompletion`, `coldSource` and `suspendControl`.
Forward `coldSource` and `suspendControl` unchanged to preserve source control suspension.
Forward `internalOperations` unchanged so the registry can bind its private rotation enqueue and consume internal outcomes.
`options.onReceiveEnded` is always set. Forward it unchanged on every build, including recovery-only builds.
`onConfirmedRecovery` requires `settleAcceptedRecovery`. Direct construction without the settlement callback throws `TypeError`.
The coordinator supplies both callbacks and waits for source settlement before restoring the raw candidate.
Switch preparation drains opened records reversibly; teardown follows proven commit and ownership release.
It never retains the host-bound pending proxy.

`createRecoverySwitchFactory` uses the saved `switchMutationID`. `toRegistrySwitchWrite` accepts only the adopted source record and destination cursor.
A `RegistrySourceMovedError` permits a fresh-counter retry of the same identity, trust, target, key and switch ID.
Uncertain saved-ID proof resolves before source movement. Local rollback preserves remotely accepted X and all source obligations.
`createRecoveryContinuationPort` discovers the installed continuation after destination epoch advancement and settles source operations idempotently.
Bootstrap verifies the destination ledger before computing missing reenact tokens. Source outcomes and owed Welcomes remain accessible after retirement.

Captured replies use version 2 and `kumiai/mls/recovery/v2` / `kumiai/mls/recovery-aad/v2`.
The attestation binds the exact capture head and committed epoch authenticator. Ledger-only replies retain version 1.
Candidate v3 (`kumiai/recovery-candidate/v3`) saves the authenticated reply, immutable origin, target, search origin and existing confirmation tuple.
ClientState codec v2 and ordinary control journals retain their formats.

Authenticated recapture recognises the exact fresh LeafNode, never identity or index alone.
A current bound confirmation permits adoption. Later accepted state without that proof produces compact accepted-unadoptable settlement before a fresh leaf-replacing attempt.
Unconfirmed later leaf absence permits policy-gated discard with cumulative obligations and a durable epoch floor.
Regressing hub heads remain usable. Stale authenticated epochs preserve the saved attempt. Backoff is capped at 15 seconds.
Fresh attempts below the durable floor emit `below-epoch-floor`. Recaptures behind saved X or its floor emit `target-behind`.
Equal-epoch authenticator disagreement emits `capture-authenticator-disagreement`, preserving X without a halt.
Unanswered or ineligible captures retain their existing generic diagnostics. These reasons grant no floor-lowering authority.
Request keys transfer to durable ownership only after proven save. Earlier failures zeroise the owned buffer.
Proven settlement zeroises live owned buffers. Cumulative settlement retains every owed ledger token in its existing single row.

Hub delivery faults never create new durable halts or authorise adverse settlement.
Own copies use MLS-message recognition and receiver reference checks. Blob failures and unproven negatives remain advisory.
Only host reports and genuine local invariants retain halt authority. Existing persisted halts remain immutable.
Origin-authorised signers removed after origin retain attestation authority, including possible signed floor inflation.
This signer-authority residual lies outside the hub threat model; manual resync and successor retirement are its exits.
Busy responders can also cause accepted-unadoptable churn.

Custom `recoverySecret` requires equivalent `recoverySecretFromTrust` at construction. Missing equivalence throws before requests or hold writes.
`RecoveryCandidateError`, `RegistryResyncRefusedError`, `RegistryRetiringError`, `RegistryRetireHookError` and `RegistryRecoveryReplacementError` expose actionable failures.
`SeedAdmissionRefusedError` reports Welcome admission refusal. Existing conflict, uncertainty, movement and safety errors remain exported.
Unadopted legacy attempts retry with `legacy-recovery-record`, preserving saved bytes; successor retirement is the explicit exit.
Application attempt co-commit and handler batching use the shared group scheduler. Welcome burn and declared restore quarantine share device persistence. Database-provider evidence remains deferred.
The integration witnesses reconstruct memory persistence. They do not provide phase-6 child-process SIGKILL evidence.

## Handler completion and host migration

`createHandlerCompletion({ persistence: device.groups, key })` supplies the canonical `HandlerCompletion<TTx>` for an exact group incarnation.
The service requires registered entry capability and the shared coordinator binding.
It never follows a replacement incarnation. Recovery coordination uses `recoveryCompletion`, independently of this port.

The shared memory fixtures plant A at position `10` and B at `2` under `{ groupID: 'handler-completion', incarnation: 1 }`.
Both use topic `handler-topic` and protocol `chat`. Completing B removes only B and preserves the null cursor.
Completing A also preserves that cursor without ordered traversal proof. Reopening preserves both removals and all unrelated rows.
Opaque positions use code-unit ordering, so `10` precedes `2`.
With production AppLane coverage, completing A after B can advance through B to `2` atomically.

A transactional handler writes application rows through its supplied transaction.
For the memory fixture's actual `MemoryTransaction`, the host side-row operation is:

```ts
async function saveEffect(tx: MemoryTransaction, idempotencyKey: string, bytes: Uint8Array) {
  const rows = tx.rows['host-side']
  if (rows === undefined) throw new Error('Missing transaction side-row namespace')
  rows.set(idempotencyKey, new Uint8Array(bytes))
}
```

The host creates that namespace with its database. Production providers supply equivalent transaction-bound application stores.
Do not open another transaction from the handler. Kumiai domain writes through supplied, copied or constructed transaction views refuse in effects.
`tx.onCommit` runs only after proven commit. Rollback retains pending data and discards side rows.
An ambiguous commit resolves its marker before exposing completion or hooks.
The shared conformance wrapper tests rollback and commit-then-reject in real-MLS and double modes.
It preserves the storage fixture's pending restore work. That fixture refuses live crypto until restoration completes.
Live crypto, traversal and control-route evidence comes from the dedicated registry and peer tests.

Prefer a key-neutral registry resolver for cold and retired delivery:

```ts
const registry = createGroupHandleRegistry({
  ...registryParams,
  packages,
  openedDeliveryContext,
  openedHandler: ({ key, completion, openedDeliveryContext }) =>
    createOpenedAppHandler({
      localDID: identity.id,
      protocols,
      handlers,
      completion,
      openedDeliveryContext,
    }),
})
```

The resolver receives each actual key and canonical completion. Select group-specific handlers using that supplied key when needed.
Never capture one group's completion in a resolver reused across groups or incarnation switches.
An explicit `openedHandler` and legacy `deliverOpened` are mutually exclusive.
The normalised dispatcher owns completion, including legacy callbacks. Callers must not append another completion.
Without an explicit resolver/callback, the attached source peer supplies fallback delivery until detachment.
Claims remain exclusive through finishing settlement. Disposal withdraws new fallback admission immediately.

Use the exact same required `openedDeliveryContext` for registry, peer factory options, live handlers and cold dispatchers.
It propagates delivery tokens across awaits and rejects lifecycle operations that would join their own handler.
The optional `ownershipContext` serves a different purpose: it diagnoses root ownership reentry across awaits.
Without it, synchronous root reentry still refuses, but after-await root calls cannot reliably diagnose self-waits.
Transactional handlers therefore use only supplied transaction stores in either context mode.

`complete` may commit several prefixes before a later failure. Retry the original IDs after failure.
`transact` refuses an oversized atomic set before invoking effects and never fuses separate callbacks.
Defaults are 64 frames, 2 ms maximum coalescing delay and 8 ms staging work.
Idle work starts immediately. Each group releases ownership between ordinary batches and schedules ready control before the next app burst.
Retained ambiguous proof and certified-finalisation retries preserve ownership until resolution.

A registry peer reports `source-revoked` with the closure error when its captured wire admission
closes. This stops source workers while keeping saved-plaintext completion available. Revocation
does not cancel the persistence entry that closed admission. After proven rollback, construct a
fresh peer with a freshly admitted gate; the previous gate stays revoked. Managed tunnel seals
must match the encryptor gate's exact incarnation and generation.


## Managed Welcome and declared backup restore migration

The [mls-hub example](../mls-hub/README.md) wires kinded sources and matched stores to one device coordinator.
`packages` is required, including empty source/store arrays for genesis-only hosts. Foreign identities, duplicate sources and unmatched stores refuse construction.
Descriptors must identify the actual provider and loss boundary. They cannot turn unrelated host storage into one atomic database.
`openWelcome` returns `{ joined, packageUse }` or `{ refused: 'package-consumed', packageUse }`.
Pass the returned `packageUse` to `registry.seed(group, { packageUse })`. Genesis explicitly passes `null`.
Ordinary installation atomically burns the device/ref-wide private record, records consumption across aliases and queues device cleanup.
Last-resort reuse still requires unspent authenticated group identity. A consumed receipt never proves membership.

Normal startup and proven installation schedule device cleanup. No group peer owns that debt, and retiring a group preserves it.
Cleanup releases device ownership before calling the adapter. Provisioning can run during a suspended adapter call.
Retries survive registry replacement through durable debt. Disposal stops timers and awaits started calls outside device and group owners.
`unsupported` preserves the residual until expiry. The current hub cannot eagerly remove a particular ordinary copy.
Retired Welcome obligations use the host's separate delivery authority, such as `serveRetiredObligations`.
Transport acceptance permits obligation deletion. A crash between acceptance and deletion repeats delivery without receiver reinstallation.

Managed access is data-only: `read()` and `readControl()` return copied public snapshots without callbacks, journals, credentials or private state.
Use named crypto/control commands and command-backed builders. Managed recovery requests and candidates are opaque references, including switch inputs.
References retain their original incarnation and lifecycle generation. A stale facade cannot follow a new active incarnation.
Capture `await registry.sourceWire(key)` when constructing source-facing peers and tunnels. Invocation checks that exact generation.
Closing admission precedes the closing transaction. Unknown outcomes keep admission closed until proof, and rollback requires newly admitted authority.
Reconstruct every peer and its adapters after displacement or proven rollback. Old gates, facades and prepared results stay revoked.
`GroupCrypto.exportSecret({ label, length })` remains unchanged. Initiating it requires source authority, and returned epoch bytes are host-owned.
Standalone `UnmanagedHandleAccess` and independently retained raw keys remain trusted host boundaries. They provide no managed containment guarantee.

Every peer supplies canonical `completion` for its exact key. `recoveryCompletion` separately settles recovery and never acknowledges application plaintext.
Every retained handler requires atomic `crypto.pending`, including plain function handlers.
Custom completion without ordered traversal coverage removes saved records but cannot advance a durable cursor. Its traversal cursor remains volatile.
Production AppLane supplies that ordered coverage. Source closure still permits sealed pending/cursor codecs, saved handlers and storage-only acknowledgements.

After loading a backup, call `await registry.declareRestoredFromBackup()` before `start()`, access, peer construction or source work.
A confirmed declaration is durable and idempotent across reconstruction. It cannot be added after device use begins.
`BackupRestoreDeclarationError` retains the storage failure as `cause` and requires retrying declaration before device use.
A replacement registry in the same process remains closed and permits that retry.
A failed write may leave no durable restore marker. After reopening or process restart, re-declare before any device use.
Startup quarantines every listed group before publication or certified finalisation, failing certified and unproven restored outbox entries alike.
`database-restored` events preserve original procedure, data and attempt metadata. Their stable IDs include work ID, group, incarnation and sequence.
Read and acknowledge those events through the stored outbox port. Acknowledgement persists without releasing quarantine.
Terminal saved plaintext remains available through canonical completion, without opening private MLS state or starting source transport.
The phase-2 policy keeps `RestoreWork.stage = 'invalidate'` and the full `remainingGroups` list, including after acknowledgement and reconstruction.
Startup continues refusing `GroupUnavailableError({ reason: 'restore-pending' })`. Cleanup and all restored-device network workers remain stopped.
Package invalidation/rotation and restored-group resynchronisation remain phase-4 work. Undeclared backup restoration remains outside the supported model.

Durable adapters propagate their underlying store's `DurableClock` and reject mixed clocks with `DurableClockError`.
Partly branded constructor inputs also throw, even without pending storage.
`groupDurableVersion(persistence, groupID)` returns the provider's memoized clock independently of state CAS.
Registry stores, access, MLS, crypto, completion, control builders, publication and checkpoints share the provider's per-group clock.
Every committed group transaction advances it, including device transactions touching group rows.
Portable hosts bind access, pending storage, control stores and captured write callbacks with `bindDurableClock` from `@kumiai/rpc`.
Their synchronous clock must also advance for external host writes. Reads and rollback leave it unchanged.

### Registry app-drain give-up

`RegistryPeer.skipAppDrain({ topics?, unknownExtent? })` delegates to the installed `GroupPeer`.
Without an installed peer, or while the coordinator drains the source, it delegates to the switch coordinator. Omit `topics` to cover every open obligation.
Unknown extent or lost observation requires `unknownExtent: true`.
Finite skips cover their recorded interval. A later relevant frame creates another obligation.

`RegistryPeer.listAppDrainNotices()` and `RegistryPeer.ackAppDrainNotice(id)` use group-level persistence.
They work before peer installation and after source retirement. Acknowledgement removes only the notice.
Notices retain their full decision payload after adoption removes an exemption.
Manual recovery and successor record explicit source give-up before cancelling automatic work.
They never wait for peer readiness or a blocked catch-up walk.

A failed successor retirement releases its temporary recovery fence, so later source failures remain visible.

### Registry source quiesce

Registry `GroupMLS` adapters expose `quiesceSource(transition)`. Release its lease
when the transition settles. The executor joins other protected executions before
closing ordinary wire invocations, excluding the acquiring execution and its nested
lease-carrying commands. Drain staging, receive, checkpoints, and settlement remain
available. Ordinary commands fail with `GroupQuiescedError` until release.

The lease preserves source authority. Durable-version validation supplies safety,
including writes through routes outside quiesce. Portable adapters use the same
submission fence and have no quiesce phase. Deferred transports call
`SourceWireGate.assertRequest` with the original request object before invocation.

Transaction outcomes are provider-owned: `isRoot()` distinguishes a root from a group
participating in a device transaction, and `writeOutcome(groupID)` preserves the version
captured at that transaction's commit. Ambiguity is reported before proof and permanently
invalidates own-write admission. An ambiguous incarnation switch releases its quiesce
lease while durable proof remains pending; the durable fence supplies safety.
Recovery storage continuations run through their existing completion capability and do
not acquire quiesce admission.

### Retention-aware confirmed switches

Live and cold confirmed switches settle retained source app frames before retirement.
Cold startup uses the ordinary host factory with `suspendControl` and `coldSource`.
The source keeps app subscriptions, staging and opened-record dispatch while refusing new control and app publication.
Owed/certified settlement remains available. `dropAppFrame` rejects with `GroupQuiescedError` on a suspended source; `skipAppDrain` is the durable give-up.

After restart resumes a confirmed switch, `RegistryPeer.ready` can resolve while `peer()` remains null.
Readiness signals initialisation only. Poll `status().kind === 'running'` and `peer() !== null` before use.
For a specific destination, also check `installedKey()` matches its key.
`pending-app-drain` and `appDrain()` expose source-drain progress and fence retries independently of readiness.

An unreadable source waits for ordinary readability or explicit `skipAppDrain({ unknownExtent: true })`.
`appDrain()?.lastError instanceof AppDrainSourceUnreadableError` identifies an unreadable extent with no topic inventory.
Import `AppDrainSourceUnreadableError` from `@kumiai/rpc`; it is drain detail, not a rejected operation.
Restore quarantine instead fails with `GroupUnavailableError` reason `restore-pending`; unknown-extent skip also rejects.
The remedy is D2 resync followed by construction of a new `RegistryPeer`. The failed coordinator is terminal.

Switch preparation drains opened records reversibly and retains the final empty-pending check.
The submission fence validates observations and durable versions before revoking source authority.
After proven commit and ownership release, cleanup hands off delivery, runs teardown hooks and stops the source peer.
Failures are reported and retried without repeating successful steps or displacing the destination.
Teardown hooks cannot veto a committed switch; a pre-submission veto belongs in reversible preparation.

`applyCommit({ ..., yield: false })` forwards the per-call yield policy to `GroupHandle.processMessage`.
This skips cooperative timer pauses during commit preparation inside a host write transaction.
Omitting `yield`, or passing `true`, preserves the existing behaviour, including validation and refusal handling.
