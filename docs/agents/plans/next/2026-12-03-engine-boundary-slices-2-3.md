# Engine boundary -- Slices 2 and 3 (next)

Slice 1 (section 2 below, plus the reservation merge) shipped on 3 December 2026. See
`docs/agents/plans/completed/2026-12-03-engine-boundary-slice-1.complete.md`. The design below is
the full approved design, kept whole so Slice 2 and Slice 3 plan from it. Section 2 is built.

Carried Slice 2 items from the Slice 1 reviews:

- `packages/mls/src/group-state.ts` holds a sixth private `bytesEqual`. Fold the copies into one
  engine helper. `@sozai` has no byte-equality helper today.
- A group context extensions proposal with structured data (`required_capabilities`,
  `external_senders`) reports as `other` from `pendingProposals()`. Map it once the engine encodes
  those extensions.


Status: revised after two Codex design reviews, 2 December 2026. Branch `feat/engine-boundary`, stacked
on `feat/ts-mls-2.0.0` (PR #113, `03995bb7`).

Evidence: `docs/reference/research/2026-12-02-engine-boundary-reach-inventory.md` (the reach inventory,
cited below as "inventory §N"). Background: `docs/reference/research/2026-12-02-rust-mls-engines.md`.

## Intent

kumiai depends on ts-mls in three ways: it reads and patches ts-mls internal state, it re-exports ts-mls
types through its public API, and it persists the ts-mls state encoding as its row format. Each ties
kumiai and Kubun to one engine and one engine version.

The user wants kumiai to stay on ts-mls for now, but to be able to move to a Rust engine (mls-rs) later
without a breaking change for Kubun. Engine state never ports between libraries, so that move runs over
the wire: a device that switches engine rejoins by external commit. What must hold before then is that
no ts-mls type or encoding crosses kumiai's public API, and that every reach into ts-mls state sits in
one place that a second engine would replace.

The user also directed: no reliance on upstream ts-mls fixes or API requests; use exported ts-mls APIs
where they cover a reach, and keep a reach where none does. Map kumiai's protocol additions onto MLS
standards where possible.

This work comes before B4c (the generic group-handle registry), so that B4c ports the registry onto
kumiai-owned accessors instead of spreading `ClientState` reads into `@kumiai/mls-rpc`.

## Goals

1. Only one internal module of `@kumiai/mls` imports `ts-mls` in `src/`. A lint rule enforces it.
2. No exported declaration of any `@kumiai/*` package names a ts-mls type. A build-time check enforces it.
3. `@kumiai/mls-rpc` (and so B4c) reads group state only through `GroupHandle` accessors and validated
   state functions.
4. The persisted `mlsState` bytes are a kumiai-owned envelope: engine id, engine format, a kumiai
   section, and the engine state as an opaque payload.
5. Kubun stops putting engine-specific data in its invite payload (the JSON ratchet tree).
6. A reference table maps each kumiai protocol addition to its RFC 9420 or draft-extensions mechanism.

## Non-goals

- Replacing any kept reach with a public-API alternative (the "B" candidates: renewal through
  `leafNodePatch`, reservation through `newStateOnReject`, replay instead of tree merge, open-and-discard
  instead of the sender-data reimplementation). Each changes ratchet or authentication behaviour and is
  unproven. They become probe-gated backlog items. Renewal through `leafNodePatch` is the strongest
  candidate: the review found the exported API supports it, and only kumiai-side equivalence is unproven.
- An engine-port interface with pluggable adapters, or a second engine.
- Any change to MLS wire messages, extensions, credentials, AAD or GroupInfo. The Kubun invite payload
  change (§5) is the one deliberate wire change, shipped in the coordinated upgrade.
- Post-quantum ciphersuites or ML-DSA (parked research).
- Upstream ts-mls changes.

## Anti-goals

- An engine module that re-exports ts-mls types under kumiai names (type aliases of `ClientState`,
  `KeyPackage`, `CryptoProvider` and so on), or a copy of an engine-specific interface (crypto provider,
  state objects, callbacks) under a kumiai name. kumiai-owned contracts for standard MLS wire concepts,
  such as capability codepoint lists, are not copies even when ts-mls models them the same way.
- Redundant fields in the persisted bytes that a read path can trust without checking them against the
  engine payload.
- Any `Reflect`, `defineProperty`, deep-path or `createRequire` reach, any `/testing` subpath export, and
  any test that decodes the envelope outside `@kumiai/mls` to recover engine state.

## Constraints

- ts-mls 2.0.0, public surface `ts-mls` `"."` only (inventory §0).
- Breaking changes are acceptable: kumiai 0.14 is unpublished, and Kubun ships codec changes as a
  coordinated all-peer upgrade with wiped databases (Kubun ruling, 2 December 2026). No legacy-row
  reader, no dual-read period.
- `@sozai/*` utilities over ad-hoc helpers. Changes to sozai are discussed first.
- Changing a port runs both contract suites against the real implementation and the doubles.
- The whole branch keeps the repo-wide `test:types` and `test:unit` gates green.
- Tooling and lint-config changes (§1, §3) are approved by the user when the plan reaches them.

## Approaches

| Approach | What | Trade-off |
|---|---|---|
| **A. Isolate (chosen)** | One internal engine module holds every reach. kumiai-owned accessors and types replace leaks. Envelope v4. Tree in Welcome only. | Reaches stay, but in one place. No behaviour change except the reservation fix (§4). Moderate Kubun churn. |
| B. A plus public-API replacements | Also swap the kept reaches for public-API forms. | Fewer reaches, but each swap changes ratchet or auth timing, where past defects lived. Needs probes first. |
| C. Engine-port interface | A typed `MLSEngine` port with a ts-mls adapter. | Ready for a second engine, but speculative without one; the interface would be designed against a single implementation. |

The user chose A on 2 December 2026. B's candidates move to the backlog behind probes. C waits for a
real second engine.

## Design

### 1. Engine module

`packages/mls/src/engine/` is the only `src/` location that imports `ts-mls`. It exposes kumiai-owned
functions over an internal engine-state value. Every other `src/` file calls it.

The module owns, unchanged in behaviour:

- the kept hard reaches (inventory §1a, §1b): secret-tree merge, sending-ratchet advance and leaf
  derivation, handshake reservation, the renewal commit on a patched tree plus the history patch, the
  sender-data decrypt (`sender-data.ts`), `checkCanSendApplicationMessages`, `zeroFreshSecrets`;
- every ts-mls call: create, join, commit, process, application message, exporter, key packages, the
  authentication service adapter, the crypto provider;
- clone, as an encode/decode round trip of the whole envelope (kumiai section included), replacing
  `structuredClone`; decoder input is copied and secrets are not shared between the two handles;
- the two-pass `processMessage` dry-runs;
- the state codec (§4).

Reads of public-typed `ClientState` fields outside the module (inventory §1c: roster, tree, context,
pending proposals, own leaf) go through module functions that return kumiai-owned facts. Internal
functions may return richer facts than the public `TreeView` (admission keys, leaf source, lifetime
source) without exposing a ts-mls `LeafNode`.

Enforcement: a Biome `noRestrictedImports` rule on `packages/*/src/**` forbids `ts-mls`, with an override
for `packages/mls/src/engine/**`. Tests outside `packages/mls` may import ts-mls only to run independent
ts-mls peers (§7), never to read kumiai engine state.

The internal shape (one file or several, function names) is left to the builder.

### 2. Accessors and validated state functions

Slice 1 adds these to `@kumiai/mls`. They cover every production read of `handle.state` in Kubun `src`
and in kumiai packages above `mls` (verified by the review, answer 2 and answer 6).

| Addition | Replaces |
|---|---|
| `GroupHandle.ownLeafIndex: number` | `state.privatePath.leafIndex` (Kubun `group-handle-registry.ts:142`, `group-peer-manager.ts:2269`, `group-mls.ts:238`) |
| `GroupHandle.senderGeneration(): number` | Kubun `senderGeneration` (`group-handle-registry.ts:141-144`) |
| `GroupHandle.receiveGenerations(): Map<number, number>` | Kubun `receiveGenerations` (`:163-169`) |
| `GroupHandle.receiveUnusedGenerations(): Map<number, Set<number>>` | Kubun `receiveUnusedGenerations` (`:171-179`) |
| `GroupHandle.canAdvanceSender: boolean` | Kubun `advanceRestoredSender` guard on `groupActiveState` and `unappliedProposals` (`:153-154`); the caller keeps its `LeafLapsedError` handling |
| `GroupHandle.pendingProposals(): Array<PendingProposal>` | `state.unappliedProposals` (Kubun `group-peer-manager.ts:2265`) |
| `readGroupStateSummary(serialized: SerializedGroupState): GroupStateSummary` | Kubun `commit-adoption.ts:337-344` (`decodeClientState` then `groupContext.epoch` and `treeHash`) |

Map keys keep Kubun's current meaning (tree node index), so the B4c port moves call sites without
re-keying.

`readGroupStateSummary` performs the full validated decode (§4) and returns
`{ groupID: Uint8Array; epoch: bigint; treeHash: Uint8Array }`, or throws the decode's error. There is no
header-only reader: the commit-adoption fast path decides adoption, so it must not trust unvalidated
bytes. It costs one decode per adoption.

`PendingProposal` is a kumiai union over what can be pending under kumiai's rules (standalone Add and
Update are refused since ts-mls 2.0.0):

```ts
// ts-mls keeps only a leaf index, or none, for a proposal's sender. kumiai reports what it has.
type ProposalSender = { kind: 'member'; leafIndex: number } | { kind: 'nonMember' }
type PendingProposal =
  | { kind: 'remove'; removed: number; sender: ProposalSender }
  | { kind: 'groupContextExtensions'; extensions: Array<GroupExtension>; sender: ProposalSender }
  | { kind: 'psk' | 'reinit' | 'externalInit'; sender: ProposalSender }
  | { kind: 'other'; proposalType: number; sender: ProposalSender }
```

Kubun's self-removal check narrows to `sender.kind === 'member'` and compares `removed` with
`sender.leafIndex`.

Slice 1 changes no existing public signature. `TreeView`, `IncomingChange` and the other replacements
are Slice 2 (§3).

### 3. Public API without ts-mls types (Slice 2)

The inventory traces 144 leaking exports of `@kumiai/mls` (20 in `mls-rpc`, 10 in `mls-hub`) to 14 root
declarations (inventory §3, table "Root declarations"). Replacements:

**State and restore.**
- `GroupHandle.state`, `GroupHandle.context`, `ClientState`, `encodeClientState`, `decodeClientState`,
  `sanitizeRatchetTree`, `mergeReceiveSecretTree` and `DeserializedGroupState.state` leave the public
  API.
- `restoreGroup` and the public `GroupHandle.create` stop taking engine state. The only public restore
  entry is `restoreGroupState(serialized: SerializedGroupState, options)`, which runs the full validated
  decode. Handle construction from engine state becomes internal to `@kumiai/mls`.
- `processMessage` takes `Uint8Array` only; the pre-decoded overload goes.

**Tree view.** `GroupHandle.members(): TreeView` replaces raw-tree parameters and reads
(`historySize`, `attestedTreeTime`, `VerdictJudgeParams.sourceTree`, `RecoveryCandidate.sourceTree` in
`mls-rpc/src/recovery.ts:38,48`). Contract:

```ts
type TreeLeaf = {
  leafIndex: number              // leaf index, not node index
  identity: Uint8Array           // basic-credential identity bytes (kumiai credential JSON)
  signaturePublicKey: Uint8Array
  lifetime: { notBefore: bigint; notAfter: bigint } | null  // null for commit and update leaves
}
type TreeView = {
  leafCount: number              // includes blank leaves
  leaf(index: number): TreeLeaf | null   // null for a blank leaf; throws RangeError past leafCount
  leaves(): Iterable<TreeLeaf>   // non-blank leaves, ascending index
}
```

Byte arrays are copies. A `TreeView` is a snapshot of one epoch and never changes.

**Commit policy.** Two layers:

- **Internal proposal facts.** The mandatory credential and lifecycle gates
  (`lifecycle.ts:765-791`, `policy.ts:201-307`) stay inside `@kumiai/mls` and read kumiai-owned internal
  facts from the engine module: full leaf facts for Add and inline Update, the predecessor leaf for
  Update, and the candidate tree. These facts are not exported. The gates keep today's decisions.
- **Public projection.** The caller's policy callback receives a kumiai `IncomingChange` derived from
  the internal facts:

```ts
type IncomingProposal =
  | { kind: 'add'; identity: Uint8Array; sender: ProposalSender }
  | { kind: 'update'; leafIndex: number; identity: Uint8Array; sender: ProposalSender } // inline only
  | PendingProposal
type IncomingChange =
  | { kind: 'commit'; committer: ProposalSender | null; proposals: Array<IncomingProposal> }
  | { kind: 'proposal'; proposal: PendingProposal }
type CommitPolicy = (change: IncomingChange, context: CommitPolicyContext) => 'accept' | 'reject'
```

`committer` is `null` where ts-mls supplies no commit sender. `CommitRejectedError.proposals` becomes
`Array<IncomingProposal>`. `defaultProposalTypes`, `IncomingMessageCallback` and `ProposalWithSender`
re-exports go.

**Extensions and capabilities.**
- `GroupExtension = { type: number; data: Uint8Array }` replaces `GroupContextExtension` in options and
  in the anchor, ledger-head and reserved-slot builders and readers.
- `LeafCapabilities = { versions: Array<number>; ciphersuites: Array<number>; extensions: Array<number>;
  proposals: Array<number>; credentials: Array<number> }` replaces `Capabilities`. Values are
  codepoints; unknown codepoints pass through to the engine unchanged. `defaultCapabilities` and
  `makeCustomExtension` re-exports go.

**Crypto.** `GroupOptions.cryptoProvider`, `createNobleCryptoProvider` and `nobleCryptoProvider` leave
the public API. MLS signatures already route through the kokuin `crypto` option (`types.ts:28`). The
engine module builds its ts-mls provider internally from that option. No production code outside the
`mls` context resolver (`group-context.ts:149-158`) sets `cryptoProvider`. A native per-platform MLS
crypto path, if needed later, is an engine-internal option added then.

Tests that inject a provider move as follows:
- The `mls` fault-injection tests (`advance-sender-generation.test.ts:183-207,429-468,756-779`) use an
  engine-module parameter that is not exported from the package, imported by relative path.
- The `mls-hub` ciphersuite passthrough test (`provisioner.test.ts:684-755`) asserts the suite from the
  public key-package bytes instead: an RFC 9420 `KeyPackage` starts with `u16 version`, then
  `u16 cipher_suite`.

**Key packages.** `KeyPackageBundle` becomes
`{ publicPackage: KeyPackageBytes; privatePackage: PrivateKeyPackageBytes; ownerDID: string }`, with
branded `Uint8Array` types. `ownerDID` stays unchanged. The public part is RFC 9420 wire bytes;
the private part is engine-private bytes inside a kumiai envelope (`u8 version`, `u16 engineID`,
`u16 engineFormat`, payload). `encodeKeyPackage`, `decodeKeyPackage`, `encodePrivateKeyPackage` and
`decodePrivateKeyPackage` go, because the bundle is already bytes.

**Welcome.** `ProcessWelcomeParams.welcome` is `Uint8Array`. The `ratchetTree` parameter is removed (§5).
`welcomeKeyPackageRefs` takes `Uint8Array`.

**Credentials and retention.** `createDIDAuthenticationService` and `DIDAuthenticationDependencies`
become engine-internal. `makeMLSCredential` returns identity bytes and `didFromCredential` takes them.
`KUMIAI_KEY_RETENTION_CONFIG` becomes `{ retainGenerations, retainEpochs, maxForwardSteps }`.

**Enforcement.** A check over each package's emitted `lib/**/*.d.ts` fails on any `ts-mls` import or
`import("ts-mls")`, including today's leak in `mls-rpc/lib/recovery.d.ts`. It cannot detect a copied
interface shape, so the anti-goal on copied shapes is a review item, not a check. Where the check runs
is a tooling change for user approval in the plan.

### 4. Persisted state envelope (codec v4)

The envelope lives inside the existing `SerializedGroupState.mlsState` bytes, so the `GroupStateStore`
port and Kubun's columns do not change (inventory §5, option E1).

Encoding, big-endian, every length a `u32`:

```
u8   envelopeVersion = 4
u16  engineID          1 = ts-mls
u16  engineFormat      1 = ts-mls 2.0.x clientStateEncoder
u8   reservationPresent (0 or 1)
     if 1: u64 reservation.epoch, u32 reservation.generation, u8 consumed (0 or 1)
u32  payloadLength (1 .. 64,000,000)
     payload: ts-mls clientStateEncoder bytes
```

The envelope duplicates no engine fact (no epoch, group ID or tree hash). The reservation is
kumiai-owned, lives only here, and refers to the payload epoch and own handshake ratchet, so decode checks
that relation.

Rules:

- **Full validated decode** is the only way to read state. It checks the version, engine and format,
  flag values and lengths, rejects trailing bytes, copies its input, decodes the payload, and applies the
  canonical re-encode check and the pending Add/Update refusal (both kept from v3). It also checks:
  - `SerializedGroupState.epoch` is a safe integer and `BigInt(epoch)` equals the payload epoch;
  - a reservation has `epoch` equal to the payload epoch and `generation` not above the own handshake
    ratchet generation.

  A failed check is a malformed row. The encoder enforces the same constraints and never writes bytes
  its decoder rejects. A reservation from an earlier epoch is dropped on encode, as today's
  `createCommit` drops it.
- **Distinct errors.** Version other than 4: unsupported version. Unknown `engineID` or `engineFormat`:
  unsupported engine. Both are distinct from a malformed row. A v3 row is an unsupported version; there
  is no rewrap code.
- **Reservation.** `handshakeReservation` moves out of the ts-mls state object into the envelope. ts-mls
  no longer carries a foreign field through object spread (inventory W5).
- **Merge.** `mergeReceiveState(durable, volatile)` merges two checkpoints of the same member in the same
  epoch. Callers guarantee they descend from one handle lineage (Kubun serialises per group). The merge
  checks what it can:
  - both sides pass full validated decode;
  - equal engine, format, group ID, epoch, tree hash and own leaf index; a mismatch throws.

  It folds secret trees as today (maximum generation per ratchet, own leaf included), then merges the
  reservation:
  - one side has a reservation: keep it;
  - both have one: keep the higher generation; at equal generation, `consumed` is the OR of both sides,
    so consumption of one (epoch, generation) reservation never regresses;
  - after the fold, a reservation whose generation is below the merged own handshake generation is
    dropped. Only a reservation equal to the current generation can authorise reuse
    (`group-handle.ts:1601-1608`).

  Today the merge keeps the durable reservation unconditionally, which can resurrect a reservation the
  live handle consumed when the consumption write failed (`group-handle.ts:1681-1683`). That can reuse a
  handshake generation. Slice 1 fixes it in the v3 codec, test first. Tests cover: equal generation with
  opposite flags; a higher fresh reservation against a lower consumed one; the ratchet ahead of the kept
  reservation; a reservation on one side only; a reservation from another epoch or ahead of its ratchet;
  mismatched member or context.
- **Readers and writers.** `serializeGroupState`, `deserializeGroupState`, `restoreGroupState`,
  `readGroupStateSummary`, `mergeReceiveState` and clone go through the envelope. The sender-state
  snapshot that Kubun writes through `reserveSenderGenerations` comes from `serializeGroupState`, so its
  bytes are consistent by construction. Stores treat the bytes as opaque; validation happens on read.

`credential` and `ledgerEntries` stay as their own fields. Moving them into the envelope (E3) is a Kubun
schema change and is out of scope.

### 5. Ratchet tree travels in the Welcome only

Both kumiai Welcome producers embed the tree: `commitInvite` (`group-commit.ts:713`) and `addDevice`
(`group-device.ts:184`). `processWelcome` joins without a side tree (`group.test.ts:706`, run on this
branch). Kubun's invite payload carries a JSON copy of the ts-mls tree object anyway
(`manager.ts:1060,1427`, `invite-payload.ts:51-57`) and forwards it at `context/join.ts:129`,
`context/group.ts:1169,1254` and `manager.ts:1090-1096`.

- `processWelcome` loses its `ratchetTree` parameter. Kubun drops the field, its types and its
  forwarders in the coordinated upgrade (hard cut).
- `commitWithEntries` asserts that any commit with an Add proposal sets `ratchetTreeExtension`, so a
  future Add path cannot produce a tree-less Welcome. Tests cover both producers joining without a side
  tree.
- GroupInfo keeps its ratchet-tree extension (`group-info.ts:159-169`): external join and recovery need
  it. Only the side-channel copy goes.

### 6. Standards mapping (documentation only)

A reference doc, `docs/reference/mls-standards-mapping.md`, records the table in inventory §6: each kumiai
addition, its current mechanism, the RFC 9420 or `draft-ietf-mls-extensions` mechanism it maps to, and
ts-mls 2.0.0 support. Today everything kumiai sends is RFC 9420-conformant (private-use extensions
`0xf100`-`0xf102`, basic credential, opaque AAD, standard Remove). ts-mls 2.0.0 implements none of the
draft mechanisms (components, `AppDataUpdate`, SafeAAD, `SelfRemove`, last-resort semantics).

Draft codepoints and section numbers are cited only from `docs/reference/reserved-namespaces.md` or the
fetched draft text, with the draft revision named. Unverified values are marked as such.

### 7. Tests once engine state is private

Engine state leaves the public API in Slice 2. Tests that read or forge it move as follows:

- **Engine-level properties** (sender-data oracle, handshake reservation evidence, ratchet generations,
  history-tree patch): tests move into `packages/mls/test`, which imports the engine module by relative
  path. That is the owner package's own seam, not an export.
- **Snapshots and copies:** `serializeGroupState`, `restoreGroupState` and `clone()`. Assertions on
  private-state object identity become behavioural assertions.
- **Frame forging by a member:** an independent ts-mls peer, created with root ts-mls APIs and admitted to
  the kumiai group as a real member through a key package, forges frames as itself. This covers Kubun's 9
  ts-mls-importing tests and kumiai's integration forgers.
- **Live-state set-up for higher-level tests** (for example
  `mls-rpc/test/recovery-holder-evidence.test.ts:293-298`, which rewrites a leaf credential): build the
  state through a supported lifecycle operation, such as a credential renewal. Where none exists,
  refactor the test around an owned fake of the port it exercises.
- **Independent-peer rewrites** keep the original scenario: the authenticated sender, the claimed sender
  and the target leaf stay as the old test set them (for example Kubun `own-agents-leave.test.ts:520-569`).
- **Wire-level malformation without membership:** checked-in byte fixtures generated by an engine-local
  script in `packages/mls`.
- **Roster reads:** `members()`, `ownLeafIndex`, `pendingProposals()`.

The review lists every affected test site (answer 2); the plan turns that list into tasks.

## Slices

1. **Accessors and reservation fix (before B4c).** §2, written in a new `packages/mls/src/engine/`
   folder, plus the monotonic reservation merge on the v3 codec and the merge preconditions. No existing
   public signature changes, so it is additive for Kubun. B4c ports the registry and commit adoption
   onto §2.
2. **Engine module, public API, envelope and Welcome-only tree.** §1 (moving every other ts-mls call into
   the engine module, clone by codec round trip, the lint rule), §3, §4 (v4), §5, §7, the `.d.ts` check.
   Breaking. Kubun adopts it in one coordinated upgrade through the Yosura session.

The user moved §1 from Slice 1 to Slice 2 on 3 December 2026. In Slice 1 the lint rule would need an
exemption list of about 15 files whose public signatures still name ts-mls types, and Slice 2 would
rewrite the same files again. In Slice 2 each file changes once and the rule lands with no exemptions.
3. **Standards doc** (§6). Lands with either slice.

## Left to the builder

- Internal file layout and function names of the engine module.
- Whether `TreeView` is a class or a frozen object.
- The engine-local fixture script's shape.

## User decisions (2 December 2026)

- Test seam: the §7 strategy, with independent ts-mls peers for frame forging.
- Crypto: remove `cryptoProvider` from the public API (§3).
- Band: Slice 2 ships in 0.14 if 0.14 is still unpublished when it merges, otherwise 0.15. The plan
  checks publication status at merge.
- Tooling: the lint rule (§1) and the `.d.ts` check (§3) still need approval when the plan reaches them.
- Slice split (3 December 2026): §1 moves to Slice 2 (see Slices).
