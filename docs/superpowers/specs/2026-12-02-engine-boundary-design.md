# Engine boundary -- design

Status: draft for review, 2 December 2026. Branch `feat/engine-boundary`, stacked on `feat/ts-mls-2.0.0`
(PR #113, `03995bb7`).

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
3. `@kumiai/mls-rpc` (and so B4c) reads group state only through `GroupHandle` accessors.
4. The persisted `mlsState` bytes are a kumiai-owned envelope: engine id, engine format, a kumiai
   section, and the engine state as an opaque payload.
5. Kubun stops putting engine-specific data on the wire (the JSON ratchet tree in invites).
6. A reference table maps each kumiai protocol addition to its RFC 9420 or draft-extensions mechanism.

## Non-goals

- Replacing any kept reach with a public-API alternative (the "B" candidates: renewal through
  `leafNodePatch`, reservation through `newStateOnReject`, replay instead of tree merge, open-and-discard
  instead of the sender-data reimplementation). Each changes ratchet or authentication behaviour and is
  untested. They become probe-gated backlog items.
- An engine-port interface with pluggable adapters, or a second engine.
- Any wire change to MLS messages, extensions, credentials or AAD.
- Post-quantum ciphersuites or ML-DSA (parked research).
- Upstream ts-mls changes.

## Anti-goals

- An engine module that re-exports ts-mls types under kumiai names (type aliases of `ClientState`,
  `KeyPackage` and so on). The replacement types must be kumiai-owned shapes or branded bytes.
- Header fields in the envelope that can disagree with the engine payload without detection.
- Any `Reflect`, `defineProperty`, deep-path or `createRequire` reach, and any `/testing` subpath export.

## Constraints

- ts-mls 2.0.0, public surface `ts-mls` `"."` only (inventory §0).
- Breaking changes are acceptable: kumiai 0.14 is unpublished, and Kubun ships codec changes as a
  coordinated all-peer upgrade with wiped databases (Kubun ruling, 2 December 2026). No legacy-row
  reader, no dual-read period.
- `@sozai/*` utilities over ad-hoc helpers. Changes to sozai are discussed first.
- Changing a port runs both contract suites against the real implementation and the doubles.
- The whole branch keeps the repo-wide `test:types` and `test:unit` gates green.

## Approaches

| Approach | What | Trade-off |
|---|---|---|
| **A. Isolate (chosen)** | One internal engine module holds every reach. kumiai-owned accessors and types replace leaks. Envelope v4. Tree in Welcome only. | Reaches stay, but in one place. No behaviour change. Moderate Kubun churn. |
| B. A plus public-API replacements | Also swap the kept reaches for untested public-API forms. | Fewer reaches, but each swap changes ratchet or auth timing, where past defects lived. Needs probes first. |
| C. Engine-port interface | A typed `MLSEngine` port with a ts-mls adapter. | Ready for a second engine, but speculative without one; the interface would be designed against a single implementation. |

The user chose A on 2 December 2026. B's candidates move to the backlog behind probes. C waits for a
real second engine.

## Design

### 1. Engine module

`packages/mls/src/engine/` is the only `src/` location that imports `ts-mls`. It exposes kumiai-owned
functions over an internal `EngineState` value. Every other `src/` file calls it.

The module owns, unchanged in behaviour:

- the kept hard reaches (inventory §1a, §1b): secret-tree merge, sending-ratchet advance and leaf
  derivation, handshake reservation, the renewal commit on a patched tree plus the history patch, the
  sender-data decrypt (`sender-data.ts`), `checkCanSendApplicationMessages`, `zeroFreshSecrets`;
- every ts-mls call: create, join, commit, process, application message, exporter, key packages, the
  authentication service adapter, the crypto provider;
- clone, as an encode/decode round trip, replacing `structuredClone`;
- the two-pass `processMessage` dry-runs;
- the state codec (§4).

Reads of public-typed `ClientState` fields outside the module (inventory §1c: roster, tree, context,
pending proposals, own leaf) go through module functions that return kumiai shapes (§3).

Enforcement: a Biome `noRestrictedImports` rule on `packages/*/src/**` forbids `ts-mls`, with an override
for `packages/mls/src/engine/**`. Tests keep importing ts-mls directly where they forge frames. This is a
lint-config change and needs user approval when the plan reaches it.

The internal shape (one file or several, function names) is left to the builder.

### 2. Accessors on `GroupHandle`

Derived from every Kubun `src` site that reads `handle.state` today (inventory §4 break set (b)) and from
the kumiai packages above `mls`:

| Accessor | Replaces |
|---|---|
| `ownLeafIndex: number` | `state.privatePath.leafIndex` (Kubun `group-handle-registry.ts:142`, `group-peer-manager.ts:2269`, `group-mls.ts:238`; about 20 kumiai sites) |
| `senderGeneration(): number` | Kubun `senderGeneration` (`group-handle-registry.ts:141-144`) |
| `receiveGenerations(): Map<number, number>` | Kubun `receiveGenerations` (`:163-169`) |
| `receiveUnusedGenerations(): Map<number, Set<number>>` | Kubun `receiveUnusedGenerations` (`:171-179`) |
| `canAdvanceSender: boolean` | Kubun `advanceRestoredSender` guard on `groupActiveState` and `unappliedProposals` (`:153-154`) |
| `pendingProposals(): Array<PendingProposal>` | `state.unappliedProposals` (Kubun `group-peer-manager.ts:2265`) |
| `members(): TreeView` | `state.ratchetTree` reads in kumiai packages above `mls` and in tests |

The map keys keep Kubun's current meaning (tree node index), so the B4c port moves the call sites without
re-keying. The builder may rename them to leaf indices if every consumer moves in the same slice.

`PendingProposal` is a kumiai union: `{ kind: 'remove', removed: number, senderLeafIndex: number }`,
`{ kind: 'gce', ... }` and the other kinds kumiai admits. Standalone Add and Update never appear (refused
since ts-mls 2.0.0). `TreeView` is a read-only view: leaf index to credential identity, signature key,
lifetime, and the blank flag. It replaces `ClientState['ratchetTree']` in `historySize`,
`attestedTreeTime`, `VerdictJudgeParams.sourceTree` and `RecoveryCandidate.sourceTree`
(`mls-rpc/src/recovery.ts:38,48`).

`clone()`, `advanceSenderGeneration`, `reserveHandshakeGeneration` and `consumeHandshakeReservation` keep
their signatures.

### 3. Public API without ts-mls types

The inventory traces 144 leaking exports of `@kumiai/mls` (20 in `mls-rpc`, 10 in `mls-hub`) to 14 root
declarations (inventory §3, table "Root declarations"). Each takes the replacement listed there:

- Re-exports of ts-mls values and types (`index.ts:2-10`) are deleted. Kubun's three uses move to kumiai
  types: `GroupExtension { type: number; data: Uint8Array }`, a kumiai commit-policy callback over
  `IncomingChange` (built from `PendingProposal`), and a `ProposalKind` union.
- `GroupHandle.state`, `GroupHandle.context`, `ClientState`, `encodeClientState`, `decodeClientState`,
  `sanitizeRatchetTree` and `mergeReceiveSecretTree` leave the public API.
- `processMessage` takes `Uint8Array` only; the pre-decoded "legacy" overload goes.
- `KeyPackageBundle` becomes `{ publicPackage: KeyPackageBytes; privatePackage: PrivateKeyPackageBytes }`,
  branded `Uint8Array`. The public part is RFC 9420 wire bytes; the private part is engine-private bytes.
- `ProcessWelcomeParams.welcome` is `Uint8Array`. The `ratchetTree` parameter is removed (§5).
- `GroupOptions` takes kumiai `GroupExtension` and `LeafCapabilities`. `cryptoProvider` stays as an
  option whose type is kumiai-owned (`MLSCryptoProvider`, structurally what the engine needs).
- `createDIDAuthenticationService` becomes engine-internal. `makeMLSCredential` and `didFromCredential`
  work on kumiai credential identity bytes.
- `KUMIAI_KEY_RETENTION_CONFIG` becomes a kumiai `{ retainGenerations, retainEpochs, maxForwardSteps }`.

Enforcement: a check over each package's emitted `lib/**/*.d.ts` fails on any `ts-mls` import or
`import("ts-mls")`. It includes today's leak in `mls-rpc/lib/recovery.d.ts`. Where the check runs (a
package script, a turbo task or a CI step) is a tooling change for user approval in the plan.

### 4. Persisted state envelope (codec v4)

The envelope lives inside the existing `SerializedGroupState.mlsState` bytes, so the `GroupStateStore`
port and Kubun's columns do not change (inventory §5, option E1).

```
u8   envelopeVersion = 4
u16  engineID           1 = ts-mls
u16  engineFormat       1 = ts-mls 2.0.x clientStateEncoder
kumiai section, length-prefixed:
  u64    epoch
  opaque groupID<V>
  opaque treeHash<V>
  u8     reservationPresent
  [u64 reservation.epoch, u32 reservation.generation, u8 consumed]
opaque enginePayload<V>   ts-mls clientStateEncoder bytes, without the kumiai reservation field
```

Rules:

- **Hard cut.** A v3 row is unsupported: decode reports it as an unsupported version, distinct from a
  malformed row. No rewrap code.
- **Header integrity.** A full decode checks `epoch`, `groupID` and `treeHash` against the decoded engine
  state. A mismatch is a malformed row. The canonical re-encode check stays.
- **Header-only read.** `readStateHeader(bytes): { engineID, engineFormat, epoch, groupID, treeHash }`
  parses without decoding the payload. It serves comparisons only (Kubun `commit-adoption.ts:337-344`).
  Any path that adopts state decodes fully.
- **Unknown engine.** An unknown `engineID` or `engineFormat` is its own error, so a future engine move
  can tell "not mine" from "broken".
- **Reservation home.** `handshakeReservation` moves out of the ts-mls state object into the kumiai
  section. ts-mls no longer carries a foreign field through object spread (inventory W5).
- **Merge rule.** `mergeReceiveState(durable, volatile)` keeps today's rule: the durable side wins for
  everything, including the reservation, and only receive ratchets fold in from the volatile side. The
  merged header is recomputed from the merged state.
- **Readers and writers.** All go through the envelope: `serializeGroupState`, `deserializeGroupState`,
  `mergeReceiveState`, the `reserveSenderGenerations` sender-state snapshot in `mls-rpc`, restore,
  `readStateHeader`. Nothing outside the engine module decodes the payload.

`credential` and `ledgerEntries` stay as their own fields. Moving them into the envelope (E3) is a Kubun
schema change and is out of scope.

### 5. Ratchet tree travels in the Welcome only

`commitInvite` already sets `ratchetTreeExtension: true` (`group-commit.ts:713`), and
`processWelcome` joins without a side tree (`group.test.ts:706`, run on this branch). Kubun's invite
payload carries a JSON copy of the ts-mls tree object anyway (`manager.ts:1060,1427`,
`invite-payload.ts:51-57`).

The `ratchetTree` parameter of `processWelcome` is removed. Kubun drops the field from its invite payload
in the same coordinated upgrade (hard cut). Any other Welcome producer in kumiai must embed the tree; the
plan checks each `createCommit` call that can produce a Welcome.

### 6. Standards mapping (documentation only)

A reference doc, `docs/reference/mls-standards-mapping.md`, records the table in inventory §6: each kumiai
addition, its current mechanism, the RFC 9420 or `draft-ietf-mls-extensions` mechanism it maps to, and
ts-mls 2.0.0 support. Today everything kumiai sends is RFC 9420-conformant (private-use extensions
`0xf100`-`0xf102`, basic credential, opaque AAD, standard Remove). ts-mls 2.0.0 implements none of the
draft mechanisms (components, `AppDataUpdate`, SafeAAD, `SelfRemove`, last-resort semantics).

Draft codepoints and section numbers are cited only from `docs/reference/reserved-namespaces.md` or the
fetched draft text, with the draft revision named. Unverified values are marked as such.

## Slices

1. **Engine module and accessors (before B4c).** §1 and §2, the lint rule, `mls-rpc` off `ClientState`.
   `GroupHandle.state` stays public but unused by kumiai packages above `mls`. Additive for Kubun.
   B4c can start on this.
2. **Public API and envelope.** §3, §4, §5, the `.d.ts` check. Breaking. Kubun adopts it in one
   coordinated upgrade through the Yosura session.
3. **Standards doc** (§6). Can land with either slice.

## Left to the builder

- Internal file layout and function names of the engine module.
- Exact names of the kumiai replacement types, within the shapes above.
- Whether `TreeView` is a class or a frozen object.

## Open for the user

1. **Test seam once `GroupHandle.state` leaves the public API.** Kubun has 9 test files that import
   ts-mls and forge frames against `handle.state`, and 18 that read state fields. kumiai's `mls-rpc`
   (9), `mls-hub` (2) and integration (10) tests read state fields too. Accessors cover the reads. Frame
   forging needs engine state, and the rules forbid `/testing` exports and internal reaches.
2. **Band.** This lands in 0.14 if 0.14 is still unpublished when the branch merges, otherwise 0.15.
