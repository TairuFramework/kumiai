# @kumiai/rpc-conformance

The contract suite for the two consumer ports of `@kumiai/rpc`: `GroupCrypto` and `GroupMLS`. Two
vitest suites, run against `@kumiai/rpc`'s own test doubles and against `@kumiai/mls-rpc`'s real
implementation over live MLS.

## The rule

**Every implementation of these ports passes this suite, and so does every double that stands in for
one.** Not a nicety - it is why the package exists. A double that answers where its real port
refuses hides a production defect behind a green suite: the code under test is exercised against a
world that is more permissive than the one it will run in, so the bug it has cannot fail.

That is not hypothetical here. Six defects in one session had exactly that root cause, and the worst
two made the app lane fail to deliver a single message over real MLS while 288 tests stayed green -
the fake's `unwrap` was a pure XOR where the real one spends a ratchet key. Every clause in this
package is one of those, or something found by running the two implementations against each other. A
clause only one side can pass is a divergence, and finding one is the point.

The ports are `GroupCrypto` and `GroupMLS`, both declared in `packages/rpc/src/crypto.ts`, and both
say there that implementing them obliges running this suite. If you arrived here from those types,
"Exports" and "Both suites take a harness" below are what you need to wire it.

## Exports

- `testGroupCryptoConformance({ label, createGroup })`
- `testGroupMLSConformance({ label, createGroup })`

`label` prefixes the describe block, so a failure names the implementation it came from.
`createGroup({ size, id })` is called once per case, with a unique `id` so an implementation keyed by
group ID gets a clean one. The MLS factory also accepts `hub` as described below.

The hub types are exported alongside the structural port and harness types:

- `ConformanceHubEpochKey` - `{ epoch, publicKey }`, pairing the locked epoch with its public key.
- `ConformanceHubEpochSignature` - `{ epoch, node, signed }`, pairing the signing epoch and node
  identifier with a `SignedHubStatement` from `@kumiai/hub-chain`.
- `ConformanceSignHubProofParams` - `audience`, `requesterDID`, `chainID` and `issuedAt`.
- `ConformanceSignHubDelegationParams` - `chainID`, `delegateKey`, `requesterDID`, `notAfter` and `nonce`.
- `ConformanceRotationTranscript` - `chainID`, `committerDID`, `commitTopic`, nullable `expectedHead`
  and `publishID`.
- `ConformanceSignedRotation` - `epoch`, `parent`, `child`, `childKey`, `signed` and nullable signed `handover`.
- `ConformanceHubAnchorKeys` - `genesisKey` and nullable `initialControllerKey`, both public key
  byte arrays when present.

`vitest` is a peer dependency: the suites call `describe`/`test`/`expect` directly, so they run
inside the caller's own vitest run.

## Both suites take a harness, not an implementation

A `GroupCrypto` on its own cannot be asked what happens at another epoch - moving between epochs is
`GroupMLS`'s job, and on a real handle it is a whole MLS commit. So each suite asks for a _group_ it
can rotate. The `GroupCrypto` harness returns the members plus `advance()` (every member moves one
epoch) and `removeMember(index)` (everyone moves but the one dropped, which holds its last epoch for
life) - the removal boundary _is_ the epoch boundary this port is asked about, which is why it is a
separate operation from a bare advance. It also requires
`rotate(transcript: ConformanceRotationTranscript): Promise<ConformanceSignedRotation>`: build a
commit, sign the transition with the parent epoch key and advance every member to the child epoch.
The returned rotation binds the supplied transcript, names the parent and child node identifiers,
and carries the child epoch and public key. Its signed statement has `handover: null`.

Each member's `ConformanceGroupCrypto` requires `hubEpochKey()`, `signHubProof(params)` and
`signHubDelegation(params)`, returning promises of `ConformanceHubEpochKey` and
`ConformanceHubEpochSignature` respectively. Members at the same epoch share a hub key. Signing
uses the locked epoch, and `exportSecret` must refuse `kumiai/hub-epoch-key/v1`,
`kumiai/ledger-entries/v1` and every label that starts with `kumiai/tunnel/`, at every length.

The crypto factory takes `{ size, id, hub? }`, with `hub` defaulting to `true`.
When enabled, anchor the public key from `hubKeyPairFromSeed(new Uint8Array(32).fill(7))`;
when `false`, create an unanchored group. Proof, delegation and rotation signing must refuse
unanchored groups and chain IDs that differ from `deriveChainID` of the anchored genesis key.
Recovery secrets returned by the MLS port must contain at least 32 bytes.

The `GroupMLS` harness returns the members plus a
`committerDID` outside them and a `buildCommit()` that frames at the current epoch and advances only
the author, so `processCommit` is only ever asked about a _received_ commit - the case the port's
contract is about, and the one the memory double got wrong. `buildExternalCommit` is optional: an
implementation with no way to build a rejoin says so by omitting it, and the two external clauses
are skipped rather than faked.

`createRefusedRecovery` is optional. It returns `{ requester, responder, pending }`: a candidate of the
requester that the implementation refuses for good, with the recovery commit applied by the responder
and a `confirmed` verdict already judged as `authoritative`. The suite then expects every call of
`onAccepted` to reject with `RECOVERY_CANDIDATE_REFUSED` and the epoch to stay as it is. Without the
member the case is skipped.

`recoveryInstallState({ commitDigest, epoch, label })` is required. The suite checks absence before installation, the
captured app secret for a current recovery, and overtaking by later commits and recoveries. `lowerEpochRecovery` states
whether the access installs lower-epoch recovery (`installs`) or screens replies below its committed floor (`refused`).
The suite also checks signed `asksEveryone` requests and reuse after an unusable reply.

Pass `confirmBeforeAccept: true` when the implementation requires a counted confirmation. The acceptance cases then apply
the recovery at the responder, seal a confirmed verdict, open and judge it as authoritative, and only then accept. Run this
configuration as well as the ordinary suite without a policy. `createRefusedRecovery` must also return a confirmed candidate
so its refusal checks the installing authority rather than an empty signer list.

`buildHubHandover` is required for indices up to 64. Opt into the index-65 refusal test with
`overCapHandover: true` and `buildOverCapHandover` - otherwise vitest reports it as skipped.

The MLS factory takes `GroupMLSConformanceParamsCreateGroupParams`: `{ size, id, hub? }`.
When `hub` is supplied, anchor its `ConformanceHubAnchorKeys` at group creation. Each member's
`ConformanceGroupMLS.hubAnchor()` returns a promise of those keys, or `null` when `hub` is absent,
and preserves them across commits. A genesis-only anchor uses `initialControllerKey: null`.
Reject malformed shapes and invalid public keys; keys must be canonical 32-byte Ed25519 keys
without small order. Copy supplied and returned key bytes so mutations cannot change the anchor,
including when the arrays use shared backing memory.

Both harnesses also return `setEpochHintOffset(offset)`: the implementation's synchronous `epoch()`
must then report its locked epoch plus `offset`. The epoch clauses set it one behind and one ahead
and expect the same answers, because no port result may depend on the hint.

GroupMLS conformance requires both `prepareCommitBuild` and `commitBuildFramed`, or neither.
The public port exposes no reservation generation or consumption state, so it cannot reveal a no-op consumption hook.
The harness builds commits through an outside author. Implementation-specific frame tests cover reservation reuse after consumption.

```ts
import { testGroupCryptoConformance } from '@kumiai/rpc-conformance'

testGroupCryptoConformance({
  label: 'createGroupCrypto over a real GroupHandle',
  createGroup: async ({ size, id }) => {
    /* ... */
  },
})
```

## The port shapes are re-declared structurally, on purpose

`ConformanceGroupCrypto` and `ConformanceGroupMLS` are written out here rather than imported from
`@kumiai/rpc`, because `@kumiai/rpc`'s own suite runs this over its doubles and the import would put
a cycle in the package graph. Structural typing means a real port satisfies them without a cast.

What keeps the copies honest is a pair of assignments in each caller's test file, checked by the
compiler rather than by eye - and they run **both ways**:

```ts
const _mlsIsAPort = (mls: GroupMLS): ConformanceMLSMember['mls'] => mls
const _mlsCoversPort = (mls: ConformanceMLSMember['mls']): GroupMLS => mls
```

The first says the suite asks for nothing the port lacks. The second is the tripwire: it fails to
compile the moment a port grows a member the conformance shape does not carry. Without it the gap is
invisible by construction - a port member with no clause produces no failure - and it was real:
eight of `GroupMLS`'s twelve members had no contract at all, across the recovery and ledger lanes,
which carry the group's whole authority state.

## Commit journal

- `testCommitJournalConformance({ label, createJournal })` - the single slot, isolated bytes, the outcomes of `clear` and the refused entries. It needs only the storage part of the port.
- `testCommitReadmissionConformance({ label, createHarness, createUndecidedError })` - the decision about a stored commit.

`createHarness({ decide })` returns `{ journal, createEntry }`. The host's own check must follow `decide`, which resolves with `admitted` or `refused` or rejects.
`createEntry({ publishID })` returns an entry that the journal accepts, so a host whose records carry their own content can build a valid one.
`createUndecidedError()` returns the error that means "could not decide" for this host. `readmit` must pass that same error on.
The suite checks that `readmit` leaves the entry unchanged, can be called again for the same `publishID`, and throws for a commit that the journal does not hold.

Run both suites against every host implementation and double.

## Recovery journal records

`testRecoveryJournalConformance` verifies publication replacement, idempotent markers, intent lifetime, and isolated record snapshots.
It also checks the journal-level abandoned publication list, whose entries contain only a position and opaque identity bytes.
`markAbandoned` atomically remembers the matching identity before permitting replacement. Repeated and stale markers add nothing.
`abandoned()` returns isolated arrays and identity objects. Record replacement, markers, and clear preserve existing identities.
`forgetAbandonedBefore({ position })` removes only identities strictly before the supplied durable cursor, regardless of insertion order.
Entries at or ahead of the cursor remain. Pruning is idempotent and leaves records and intent untouched.
The peer persists the commit cursor before requesting pruning. Failed pruning retains entries for retry.

`put` accepts only `publishID`, opaque `identity` bytes and opaque `content` bytes.
New records have null `position` and `fingerprint`, and `abandoned: false`.
Reusing a stored `publishID` requires an identical payload, including identity and content bytes.
An identical re-put preserves existing outcome fields. A different payload rejects without changing journal state.
`markPublished` rejects abandoned records. For an open record, the first successful publication marker wins.
`markAbandoned` rejects a position different from the record's published position without changing the record or identities.
Markers for another publication remain no-ops. Identical repeated markers remain idempotent.
Positions use the peer walk's lexicographic string ordering. The abandoned snapshot has no specified ordering.

Bootstrap intents name their recovery `publishID`.
A restart finalises bootstrap only for an adopted or already cleared publication.
An unresolved successor lookup preserves `awaitingBootstrap` until reconciliation proves the outcome.
Only a lost, abandoned or proven unadopted publication moves its entries into `inFlight` for a later heal.

## Commit lifecycle and controller transitions

`GroupMLS.hubController()` returns the verified `{ key, index, history }`, or `null` without a
hub anchor. The index starts at zero. The suite checks initial and adopted controller history,
recovery across a handover and receiver refusal of more than 64 handovers.
The handover harness must be able to build an overflowing commit for receiver validation.

`buildCommit()` reports `hubWitness`: `null` without a hub anchor, otherwise `{ needsController }`.
Controller adoption is needed when no parent DID other than the committer survives in the child.
Multiple leaves with one DID count once; Welcome additions do not supply a parent witness.
`processCommit` accepts `CommitTransition` metadata containing signed `rotation` bytes and nullable
`handover` and `delegation` bytes. Invalid transitions return `refusal: 'transition'`.
Removal builders accept optional `hubHandover`, including lapse removal and proof revocation;
a removal carrying a handover still requires an admin committer.

`PendingCommit.onDiscarded()` means this in-memory pending commit will never see `onAccepted`.
It is not a hub refusal: a hub-accepted commit may be discarded and later adopted via journal
replay. Never attach durable cleanup to this callback. Rotation signing closes on acceptance or
discard; implementation tests cover this pending-commit lifecycle.

## Adoption host contracts

- `testAdoptionObligationsConformance` - durable insert-or-identical records, conflict rejection across restart, byte isolation and scoped idempotent clearance.
- `testControllerSignerConformance` - durable key creation, concurrent first calls, retention across groups and restart, exact signing bytes and unknown-key refusal.

Run both suites against every host implementation and double. Supply restart factories backed by the same durable state.

## Recovery journal host storage

The host stores envelopes and opaque intent bytes. It never parses kumiai content.
Reads return copies of every byte array, including fingerprints and abandoned identities.
Positions compare as plain strings and must sort in hub order. Each journal holds positions from one hub only.

`markAbandoned` does not close a record. `get()` returns it until `clear` or a `put` with another `publishID`.
Each write is atomic and durable before its promise resolves.
No recovery journal write needs an atomic co-commit with a commit journal write.
Crash safety relies on ordering: record before publication, intent before local adoption, commit-journal replay before recovery reconciliation.
A host may delete all journal rows for a group when that group is left or removed.
