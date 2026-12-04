# Engine Boundary Slice 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put every ts-mls reach of `@kumiai/mls` behind one internal engine module, remove all ts-mls
types from the public API of every `@kumiai/*` package, persist group state in a kumiai-owned v4
envelope, and carry the ratchet tree only in the Welcome.

**Architecture:** `packages/mls/src/engine/` becomes the only `src/` location that imports `ts-mls`.
Every other file calls engine functions and holds engine state as an opaque branded value. The public
API exposes kumiai-owned types (`TreeView`, `IncomingChange`, `GroupExtension`, `LeafCapabilities`,
byte-branded key packages). The work goes cluster by cluster: each task moves one cluster's ts-mls
calls into the engine, swaps its public types and migrates its tests in one commit. A Biome
`noRestrictedImports` rule lands last, with no exemptions.

**Tech Stack:** TypeScript (ES2025, strict), ts-mls 2.0.0 (root export `"."` only), vitest, Biome
2.6.4, pnpm and turbo.

**Spec:** `docs/agents/plans/next/2026-12-03-engine-boundary-slices-2-3.md`. Sections 1, 3, 4, 5
and 7 are in scope. Section 2 shipped in Slice 1 (PR #118). Section 6 (standards mapping) is Slice 3,
out of scope. Site lists: `docs/superpowers/plans/2026-12-04-engine-boundary-slice-2-inventory.md`
(4 December 2026, current file:line per category; section C codes S, C, D, R, P, T, B, F and K are
used below). Each task re-greps its own sites before editing.

## Global Constraints

- ts-mls 2.0.0, imported only from `'ts-mls'` (root). No subpath, `Reflect`, `defineProperty`,
  `Proxy`, deep-path or `createRequire` reach. There are no `/testing` exports and no
  cross-package relative imports.
- Breaking changes are allowed. kumiai 0.14 is unpublished, and Kubun upgrades every peer together on
  wiped databases. No legacy-row reader, no rewrap and no dual-read.
- Every commit passes the pre-commit hook: Biome on staged files plus repo-wide `turbo run test:types`.
  `--no-verify` is banned, so each task updates every typed consumer (`mls-rpc`, `mls-hub`,
  `hub-client`, `tests/integration`) in the same commit.
- Each task ends with `rtk proxy pnpm exec turbo run build:types build:js test:types test:unit --force
  --concurrency=4` green (`Cached: 0`). Follow the heavy-run protocol when peer sessions are busy.
- Prefer `@sozai/*` (`equalBytes`, `concatBytes`, `constantTimeEqual` from `@sozai/bytes`) over
  ad-hoc helpers.
- Use kigu conventions: `type`, not `interface`; `Array<T>`; no `any`; `#private` fields; `ID`
  casing; terse comments only for footguns. Prose uses a single spaced hyphen, never ` -- ` or an em
  dash.
- Engine-module anti-goal: no kumiai-named alias or copy of a ts-mls type or interface
  (`ClientState`, `KeyPackage`, `CryptoProvider`, callbacks). Engine state crosses the module edge
  only as the opaque `EngineState` brand.
- Tests outside `packages/mls` may import ts-mls only to run an independent ts-mls peer. They never
  read or forge kumiai engine state, and they never decode the envelope.
- When a port changes, run both contract suites (`rpc-conformance`, `hub-conformance`) against the
  real implementation and the doubles.
- The user approved the Biome lint rule on 4 December 2026 and declined the `.d.ts` build check. A
  review grep (Task 16) replaces the check.

## Review Focus

1. **A v3 row read after the upgrade.** It must raise `UnsupportedStateVersionError`, never return
   `undefined` (malformed) and never be parsed. Kubun routes the error to drop and recover. Task 2
   adds the test.
2. **A clone diverging from its source.** Advancing, encrypting or committing on a `clone()` must
   leave the source's generations, reservation and bytes unchanged, and the reverse also holds.
   Task 2 adds the test.
3. **A `TreeView` taken before a commit.** It keeps the old roster after the commit, reports blank
   leaves as `null`, and throws `RangeError` past `leafCount`. Task 7 adds the test.
4. **A Welcome without the ratchet-tree extension.** `processWelcome` fails with a clear error.
   `commitWithEntries` with an Add and `ratchetTreeExtension: false` throws before signing. Task 1
   adds the test.
5. **A private key package from an unknown engine, and bundle bytes after storage.**
   `processWelcome` raises `UnsupportedEngineError`. A bundle whose bytes went through a copy
   (`Uint8Array.from`, Buffer) still joins. Task 6 adds the test.

---

## Engine types used by every task

Task 2 defines these in `packages/mls/src/engine/state.ts`. Later tasks consume them. None is
exported from `packages/mls/src/index.ts`.

```ts
declare const engineStateBrand: unique symbol
/** Opaque engine state. Only engine/ reads it. */
export type EngineState = { readonly [engineStateBrand]: true }
declare const engineContextBrand: unique symbol
/** Opaque engine context (crypto, config, PSKs). Only engine/ reads it. */
export type EngineContext = { readonly [engineContextBrand]: true }
export type HandshakeReservation = { epoch: bigint; generation: number; consumed: boolean }
```

`packages/mls/src/engine/handle-internals.ts` is the owner-package seam for `src/` and for
`packages/mls/test` (relative import only):

```ts
export type HandleInternals = {
  state(): EngineState
  context(): EngineContext
  reservation(): HandshakeReservation | null
}
export function registerHandleInternals(handle: GroupHandle, internals: HandleInternals): void
export function handleInternals(handle: GroupHandle): HandleInternals // throws on an unknown handle
```

It is a module-scoped `WeakMap`, filled by the `GroupHandle` constructor. Engine functions take
`EngineState` and `EngineContext` and return kumiai facts or new opaque values.

---

### Task 1: Ratchet tree in the Welcome only (§5)

**Files:**
- Modify: `packages/mls/src/group-welcome.ts` (drop `ProcessWelcomeParams.ratchetTree` and its
  sanitising at `:60,70,86,104`)
- Modify: `packages/mls/src/group-commit.ts` (`commitWithEntries` assertion; producers at `:713`)
- Check: `packages/mls/src/group-device.ts:184` keeps `ratchetTreeExtension: true`
- Test: `packages/mls/test/welcome-tree.test.ts` (new), plus every test that passes `ratchetTree` to
  `processWelcome` (grep `ratchetTree` in `processWelcome` calls in all packages)
- Modify: `docs/agents/plans/next/2026-12-03-engine-boundary-slices-2-3.md` only if a site moved

**Interfaces:**
- Produces: `ProcessWelcomeParams` without `ratchetTree`. `processWelcomeOnce` follows it.

- [ ] **Step 1: Write the failing tests** in `welcome-tree.test.ts`:
  - `joins from commitInvite's Welcome without a side tree`: after `processWelcome({ ...no ratchetTree })`,
    `joined.handle.epoch === inviter.epoch`.
  - `joins from addDevice's Welcome without a side tree`: the same check.
  - `refuses an Add commit without the ratchet-tree extension`: calling `commitWithEntries` with an
    Add proposal and `ratchetTreeExtension: false` rejects with
    `/ratchet-tree extension is required/`.
  - `processWelcome rejects a Welcome that carries no tree`: build the commit through a raw ts-mls
    `createCommit` without the extension. `processWelcome` rejects, and no handle is returned.
- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/mls exec vitest run test/welcome-tree.test.ts`.
  Expected: the third test fails. Then run `rtk proxy pnpm --filter @kumiai/mls run test:types`.
  Expected: it passes until the parameter is removed.
- [ ] **Step 3: Implement.**
  - Remove `ratchetTree` from `ProcessWelcomeParams`.
  - Add the assertion at the top of `commitWithEntries`: an Add plus a missing or false
    `ratchetTreeExtension` throws `Error('commitWithEntries: ratchet-tree extension is required for
    an Add')`.
  - Remove every caller's `ratchetTree:` argument.
- [ ] **Step 4: Run the gate.** Expected: green.
- [ ] **Step 5: Commit** with the message `feat(mls)!: carry the ratchet tree in the Welcome only`.

### Task 2: Codec v4 envelope, opaque engine state and clone round trip (§4)

**Files:**
- Create: `packages/mls/src/engine/state.ts` (types above), `engine/handle-internals.ts`,
  `engine/codec.ts` (envelope plus payload; moves the body of `src/codec.ts`),
  `engine/secret-tree.ts` (moves `src/secret-tree.ts`)
- Modify: `packages/mls/src/group-handle.ts` (holds `#state: EngineState`; registers internals;
  `clone()` by round trip; `serialize` through the envelope)
- Modify: `packages/mls/src/group-state.ts`, `engine/reservation.ts`, `src/errors.ts`, `src/index.ts`
- Delete: `packages/mls/src/codec.ts`, `packages/mls/src/secret-tree.ts`
- Test: `packages/mls/test/codec.test.ts` (rewrite for v4), `group-clone.test.ts`,
  `group-state-merge.test.ts`, `group-state.test.ts`, `group-state-summary.test.ts`

**Interfaces:**
- Produces, in `engine/codec.ts`:
  - `encodeEnvelope(state: EngineState): Uint8Array`
  - `decodeEnvelope(bytes: Uint8Array, expectedEpoch?: number): EngineState | undefined`
  - Task 11 widens both to carry `reservation: HandshakeReservation | null` beside the state.
    - It returns `undefined` for a malformed row.
    - It throws `UnsupportedStateVersionError` or `UnsupportedEngineError`.
  - `ENGINE_ID_TS_MLS = 1`, `ENGINE_FORMAT_TS_MLS_2 = 1`
- Produces, in `errors.ts` (exported):
  - `UnsupportedStateVersionError`: getter `version: number`, code `UNSUPPORTED_STATE_VERSION`
  - `UnsupportedEngineError`: getters `engineID: number` and `engineFormat: number`, code
    `UNSUPPORTED_ENGINE`
- Produces: `handleInternals(handle)` (see above).
- Still public, until Task 11: `encodeClientState` and `decodeClientState`, now thin wrappers over the
  envelope, so the existing call sites keep compiling.
- Reservation placement in this task: the reservation stays attached to the engine state object, as on
  v3. The envelope reads and writes it there. So the interim `handle.state` getter, the wrappers and
  `restoreGroup({ state })` stay lossless (`RT/fixtures/transactional-access.ts`,
  `RT/commit-cas-generation.test.ts`). Task 11 moves it to a `GroupHandle` field when `.state` goes.

- [ ] **Step 1: Write the failing tests** in `codec.test.ts` (v4):
  - `encodes the v4 layout`: `bytes[0] === 4`, u16 at 1 is `1`, u16 at 3 is `1`, then the
    reservation flag, then a u32 length that equals the payload length.
  - `refuses a v3 row as an unsupported version`: `expect(() => decodeEnvelope(v3Bytes)).toThrow(UnsupportedStateVersionError)`, with `.version === 3`.
  - `refuses an unknown engine`: patch engineID to `2`, expect `UnsupportedEngineError` with
    `engineID === 2`. Patch engineFormat to `9`, expect `engineFormat === 9`.
  - `returns undefined for malformed rows`: a flag of `2`, a truncated payload, trailing bytes, a
    payload length of 0, and a length over 64,000,000.
  - `refuses a reservation from another epoch` and `refuses a reservation ahead of the own handshake ratchet`: both return `undefined`.
  - `drops an earlier-epoch reservation on encode`.
  - `checks the serialized epoch column`: `deserializeGroupState` and `restoreGroupState` with
    `epoch: 2**53` or a mismatched epoch throw `GroupStateMismatchError('serializedEpoch')`.
  - `group-clone.test.ts`: `a clone shares no secrets with its source`.
    - Encrypt on the clone. The source's `senderGeneration()` and `serializeGroupState(source)` bytes
      are unchanged, and the same holds the other way.
    - A reservation on the source survives `clone()`.
  - Keep the Slice 1 merge cases in `group-state-merge.test.ts`, running on v4 bytes.
- [ ] **Step 2: Run** the five files with `vitest run`. Expected: the v4 cases fail.
- [ ] **Step 3: Implement the envelope** exactly as spec §4. Notes:
  - Big-endian; every length is a `u32`.
  - The payload is ts-mls `clientStateEncoder` bytes. Keep the canonical re-encode check and the
    pending Add/Update refusal.
  - Copy the input before decoding.
  - `clone()` is `decodeEnvelope(encodeEnvelope(...))` plus the kumiai fields. Remove
    `structuredClone` of engine state.
  - `mergeReceiveState` decodes both sides through `decodeEnvelope` with the epoch columns.
  - `serializeGroupState` writes v4.
- [ ] **Step 4: Migrate the remaining v3-byte fixtures** (grep `decodeClientState`,
  `encodeClientState` and `CLIENT_STATE_VERSION` in all tests) onto v4.
- [ ] **Step 5: Run the gate.** Expected: green.
- [ ] **Step 6: Commit** with the message `feat(mls)!: persist group state in a v4 engine envelope`.

### Task 3: Move the mls tests onto the owner seam

Mechanical. No behaviour change. This prepares Task 11 so that it can drop `GroupHandle.state` and
`context`.

**Files:**
- Modify: every `packages/mls/test/**` file that reads `.state`, `.context`, `GroupHandle.create` or
  `restoreGroup(` (re-inventory 4 December 2026: about 60 files, about 800 lines)
- Create: `packages/mls/test/fixtures/engine.ts`, exporting `engineState(handle)` and
  `engineContext(handle)`. They wrap `handleInternals` and return the ts-mls types by casting inside
  this fixture only, which is allowed because `packages/mls/test` is the owner package.

**Interfaces:**
- Consumes: `handleInternals` (Task 2).
- Produces, in `test/fixtures/engine.ts` (ts-mls types, test-only):
  - `engineState(handle: GroupHandle): ClientState`
  - `engineContext(handle: GroupHandle): MlsContext`
  - `restoreFromEngine(params: { state: ClientState; context?: MlsContext; options?: GroupOptions }): Promise<GroupHandle>`.
    It wraps `restoreGroup` today. Task 11 switches its body to the internal `createGroupHandle`.
  - `encodeEngine(state: ClientState): Uint8Array` and `decodeEngine(bytes: Uint8Array): ClientState | undefined`,
    wrapping `engine/codec.ts`.

- [ ] **Step 1:** Rewrite each `handle.state` read as `engineState(handle)` and each `handle.context`
  read as `engineContext(handle)`.
  - Where a test only reads a fact that a public accessor already gives, use the accessor instead:
    `epoch`, `ownLeafIndex`, `senderGeneration()`, `pendingProposals()`.
  - Use a Node codemod or `perl -pi`, never `sed -i`. Check that `git diff --stat` lists the
    expected files.
- [ ] **Step 2:** Rewrite the R sites in `packages/mls/test` (`restoreGroup(`, `GroupHandle.create(`)
  to `restoreFromEngine`. Rewrite the D sites to `encodeEngine` and `decodeEngine`, except in
  `codec.test.ts`, which Task 2 already owns.
- [ ] **Step 3:** Rewrite the K sites:
  - `mergeReceiveSecretTree` (`kubun-helpers.test.ts`, `out-of-order-retention.test.ts`,
    `retention-state-size.test.ts`, `group-context.test.ts`): import it from `../src/engine/secret-tree.js`.
  - `DeserializedGroupState.state` (`group-state-merge.test.ts`, `group-state.test.ts`): assert
    through `restoreGroupState` and the public accessors instead.
  - Keep `KUMIAI_KEY_RETENTION_CONFIG` reads. Task 9 reshapes them.
- [ ] **Step 4:** Run
  `grep -rnE "restoreGroup\(|GroupHandle\.create\(|(en|de)codeClientState|mergeReceiveSecretTree" packages/mls/test`.
  Expected: hits only in `test/fixtures/engine.ts` and `codec.test.ts`.
- [ ] **Step 5: Run the gate.** Expected: green, with the same test count as before (record it).
- [ ] **Step 6: Commit** with the message `test(mls): read engine state through the owner seam`.

### Task 4: Crypto cluster (§3 Crypto)

**Files:**
- Move: `packages/mls/src/crypto.ts` to `engine/crypto.ts`
- Modify: `group-context.ts` (provider resolution at `:149-158` builds the ts-mls provider from the
  kokuin `crypto` option), `types.ts` (remove `GroupOptions.cryptoProvider`), `index.ts` (remove
  `createNobleCryptoProvider` and `nobleCryptoProvider`; keep `NobleCryptoProviderOptions` only if
  something public still uses it, otherwise remove it)
- Test: `test/advance-sender-generation.test.ts:183-207,425-468,756-779`, `test/crypto.test.ts`,
  `test/crypto-provider.test.ts`, `packages/mls-hub/test/provisioner.test.ts:684-755`

**Interfaces:**
- Produces: `engine/context.ts` `createEngineContext(params: { crypto: KokuinCryptoProvider; ciphersuiteName: string; engineProvider?: unknown }): Promise<EngineContext>`
  - `engineProvider` is the fault-injection parameter for `packages/mls/test` only. Group
    construction never reads it from `GroupOptions`, so it is reachable only through this function.
  - Tests import it by relative path.

- [ ] **Step 1: Write the regression guard** `provisioner passes the ciphersuite through` in mls-hub.
  It replaces the probe-provider test at `provisioner.test.ts:684-755`. It reads `u16 cipher_suite` at
  byte offset 2 of the encoded key package, and expects `0x0001` for the default suite and the
  configured suite's codepoint otherwise. Expected: passes today, and must still pass after Step 3.
- [ ] **Step 2:** Move the fault-injection tests in `advance-sender-generation.test.ts` to
  `createEngineContext({ engineProvider })`. Restore the handle with
  `restoreFromEngine({ state, context })` (Task 3).
- [ ] **Step 3:** Delete the `cryptoProvider` option and the noble exports.
- [ ] **Step 4: Run the gate.** Expected: green. Then `grep -rn cryptoProvider packages/*/src`
  returns only `engine/`.
- [ ] **Step 5: Commit** with the message `feat(mls)!: build the MLS crypto provider inside the engine`.

### Task 5: Extensions and capabilities (§3)

**Files:**
- Modify: `anchor.ts`, `head.ts`, `policy.ts` (`CommitPolicyContext.currentExtensions`), `types.ts`
  (`GroupOptions.extensions`, `capabilities`), `group-context.ts`, `group-create.ts`,
  `group-welcome.ts`, `index.ts` (delete the re-exports `Capabilities`, `GroupContextExtension`,
  `defaultCapabilities` and `makeCustomExtension`)
- Create: `engine/extensions.ts` (to and from ts-mls extensions and capabilities)
- Test: `anchor.test.ts`, `head.test.ts`, `groupcontext-extension.test.ts`, `policy.test.ts`, plus
  every consumer the gate flags

**Interfaces:**
- Produces, in `types.ts` (exported):
  - `type GroupExtension = { type: number; data: Uint8Array }`. It is already exported by Slice 1;
    reuse it.
  - `type LeafCapabilities = { versions: Array<number>; ciphersuites: Array<number>; extensions: Array<number>; proposals: Array<number>; credentials: Array<number> }`
- Produces, in `engine/extensions.ts`:
  - `toEngineExtension(e: GroupExtension): unknown`
  - `fromEngineExtensions(state: EngineState): Array<GroupExtension>`
  - `toEngineCapabilities(c: LeafCapabilities): unknown`
  - `defaultLeafCapabilities(): LeafCapabilities`
- Changes these to `GroupExtension`: `buildGroupAnchorExtension`, `buildCurrentGroupAnchorExtension`,
  `buildLedgerHeadExtension`, `readGroupAnchorExtension`, `readLedgerHeadExtension`.
- `controlCapabilities(): LeafCapabilities`.
- `readGroupAnchor(handle: GroupHandle)` and `readLedgerHead(handle: GroupHandle)` read through the
  engine. They no longer take `Pick<GroupHandle, 'state'>`.
- Unknown codepoints pass through unchanged.

- [ ] **Step 1: Write the failing tests:**
  - `capabilities round-trip unknown codepoints`: a `LeafCapabilities` with extension `0xf1ff`
    reaches the created leaf. Assert through `members()` once Task 7 lands, or through
    `engineState` in this task.
  - `buildLedgerHeadExtension returns a GroupExtension`: `typeof ext.type === 'number'` and
    `ext.data instanceof Uint8Array`.
- [ ] **Step 2: Implement.** Then migrate the tests: Kubun-facing tests stop importing
  `makeCustomExtension` from ts-mls, using `{ type, data }` instead.
- [ ] **Step 3: Run the gate.** Expected: green.
- [ ] **Step 4: Commit** with the message `feat(mls)!: kumiai-owned group extensions and leaf capabilities`.

### Task 6: Key packages and Welcome bytes (§3)

**Files:**
- Move: `key-package-codec.ts` and `welcome-refs.ts` into `engine/`
- Modify: `types.ts` (`KeyPackageBundle`), `group-credential.ts`
  (`createKeyPackageBundle`, `createLastResortKeyPackageBundle`), `group-commit.ts` (`commitInvite`),
  `group-device.ts` (`addDevice`), `group-welcome.ts` (`processWelcome`, `welcome: Uint8Array`),
  `index.ts` (remove `KeyPackage`, `encodeKeyPackage`, `decodeKeyPackage`, `encodePrivateKeyPackage`
  and `decodePrivateKeyPackage`), `packages/mls-hub/src/{join,pool,provisioner}.ts`
- Test: the B sites (re-inventory: 87 files). Most pass `bundle.publicPackage` straight through and
  only need their type to change.

**Interfaces:**
- Produces (exported):

```ts
declare const keyPackageBytesBrand: unique symbol
export type KeyPackageBytes = Uint8Array & { readonly [keyPackageBytesBrand]: true } // RFC 9420 KeyPackage
declare const privateKeyPackageBytesBrand: unique symbol
export type PrivateKeyPackageBytes = Uint8Array & { readonly [privateKeyPackageBytesBrand]: true }
export type KeyPackageBundle = { publicPackage: KeyPackageBytes; privatePackage: PrivateKeyPackageBytes; ownerDID: string }
export function keyPackageBytes(bytes: Uint8Array): KeyPackageBytes // validates RFC 9420 decode, copies
export function privateKeyPackageBytes(bytes: Uint8Array): PrivateKeyPackageBytes // validates envelope, copies
```

- Private envelope layout: `u8 version = 1`, `u16 engineID`, `u16 engineFormat`, `u32 payloadLength`,
  then the payload (ts-mls `privateKeyPackageEncoder`). It raises the Task 2 errors.
- `keyPackageRef(params: { keyPackage: KeyPackageBytes; options?: GroupOptions }): Promise<Uint8Array>`.
- `commitInvite` and `addDevice` take `keyPackage: KeyPackageBytes`.
- `ProcessWelcomeParams.welcome: Uint8Array`.
- `welcomeKeyPackageRefs(welcome: Uint8Array)`.

- [ ] **Step 1: Write the failing tests:**
  - `a bundle survives a byte copy`: build the bundle, then
    `Uint8Array.from(bundle.publicPackage)` and `Buffer.from(bundle.privatePackage)` re-branded
    through the constructors. A join with it succeeds.
  - `an unknown-engine private package is refused`: patch engineID to `2` and expect
    `processWelcome` to reject with `UnsupportedEngineError`.
  - `keyPackageBytes rejects non-key-package bytes`: it throws.
  - `public bytes are RFC 9420`: `bytes[0..2]` is version `0x0001`, and `bytes[2..4]` is the suite.
- [ ] **Step 2: Implement.** Then migrate mls-hub, hub-client and integration fixtures in the same
  commit. Run both contract suites if `mls-hub` port types change.
- [ ] **Step 3: Run the gate.** Expected: green.
- [ ] **Step 4: Commit** with the message `feat(mls)!: key packages and Welcomes cross the API as bytes`.

### Task 7: Tree view (§3 Tree view)

**Files:**
- Create: `engine/tree.ts` (internal leaf facts and the `TreeView` builder)
- Modify: `group-handle.ts` (`members(): TreeView`), `history.ts` (`historySize`), `lifecycle.ts`
  (`attestedTreeTime`), `group-lifecycle.ts` (`preservationClock.candidateTree`), `group-welcome.ts`
  (`JoinGroupExternalResult.sourceTree`), `stale-leaf.ts`, `lifecycle-proof.ts`, `recovery-verdict.ts`,
  `packages/mls-rpc/src/recovery.ts:38,48`
- Test: `test/tree-view.test.ts` (new), `history-size.test.ts`, `tree-time.test.ts`, and the mls-rpc
  recovery tests

**Interfaces:**
- Produces: the `TreeLeaf` and `TreeView` types exactly as spec §3, exported, plus
  `GroupHandle.members(): TreeView`.
- Internal: `engine/tree.ts`
  - `treeView(state: EngineState): TreeView`
  - `leafFacts(state: EngineState, leafIndex: number): LeafFacts | null`, where
    `LeafFacts = TreeLeaf & { source: 'keyPackage' | 'update' | 'commit'; encryptionKey: Uint8Array }`.
    These facts are not exported.
- `historySize`, `attestedTreeTime`, `preservationClock`, `JoinGroupExternalResult.sourceTree`,
  `VerdictJudgeParams.sourceTree` and `RecoveryCandidate.sourceTree` take or return `TreeView`.

- [ ] **Step 1: Write the failing tests** in `tree-view.test.ts`:
  - `leafCount includes blank leaves`: after removing leaf 1 of 3, `leafCount === 3` and
    `leaf(1) === null`.
  - `leaf past leafCount throws RangeError`.
  - `leaves() yields non-blank leaves in ascending index order`.
  - `a view is a snapshot`: take the view, commit an Add, and the old view still has the old
    `leafCount` and leaves.
  - `bytes are copies`: mutate `view.leaf(0).identity[0]`, and a fresh view is unchanged.
  - `lifetime is null for commit-source leaves`, and it is a `{ notBefore, notAfter }` bigint pair for
    a key-package leaf.
- [ ] **Step 2: Implement.** Migrate the call sites and tests. Then
  `grep -n "ratchetTree" packages/mls-rpc/src` returns nothing.
- [ ] **Step 3: Run the gate.** Expected: green.
- [ ] **Step 4: Commit** with the message `feat(mls)!: expose the roster as a kumiai TreeView`.

### Task 8: Commit policy and proposals (§3 Commit policy)

**Files:**
- Modify: `policy.ts`, `lifecycle.ts` (gates at the `lifecycle.ts` and `policy.ts` decision sites
  read internal facts), `group-handle.ts` (`CommitRejectedError`, the policy call sites), `types.ts`
  (`GroupOptions.commitPolicy`), `stale-leaf.ts`, `group-commit.ts` (`proposedTree` on internal
  facts), `index.ts` (remove the re-exports `IncomingMessageCallback`, `Proposal`,
  `ProposalWithSender` and `defaultProposalTypes`)
- Move: `pending-proposals.ts` into `engine/`
- Create: `engine/incoming.ts` (ts-mls proposals to internal facts, then to `IncomingChange`)
- Test: `policy.test.ts`, `commit-rejected-payload.test.ts`, `groupcontext-extension.test.ts`,
  `lifecycle-pipeline.test.ts`, `stale-leaf-replacement.test.ts`, plus the consumers

**Interfaces:**
- Produces the `IncomingProposal`, `IncomingChange` and `CommitPolicy` types exactly as spec §3,
  exported. `committer` is `null` when ts-mls gives no commit sender.
- `CommitRejectedError.proposals: Array<IncomingProposal>`.
- `defaultCommitPolicy(params): CommitPolicy` keeps today's decisions.
- `GroupOptions.commitPolicy?: CommitPolicy`, and the same per call.
- Internal: `engine/incoming.ts`
  - `incomingFacts(state: EngineState, message: unknown): IncomingFacts`, carrying full leaf facts for
    Add and inline Update, the predecessor leaf for Update, and the candidate `TreeView`.
  - `toIncomingChange(facts: IncomingFacts): IncomingChange`
- The mandatory credential and lifecycle gates read `IncomingFacts` and never see `IncomingChange`.

- [ ] **Step 1: Write the failing tests:**
  - `policy receives a kumiai IncomingChange`: commit an Add plus a Remove. The callback sees
    `{ kind: 'commit', committer: { kind: 'member', leafIndex: 0 }, proposals: [{ kind: 'add', identity, sender }, { kind: 'remove', removed: 2, sender }] }`.
  - `a rejected commit reports kumiai proposals`: `err.proposals[0].kind === 'add'`.
  - `the gates decide before the caller policy`: a caller policy that returns `'accept'` cannot admit
    a credential the gate rejects. Keep the existing cases and move them over.
  - `self-removal detection`: a `{ kind: 'remove' }` whose `removed` equals `sender.leafIndex`.
- [ ] **Step 2: Implement.** Migrate the call sites and tests. Kubun's `'remove' in proposal` pattern
  becomes `proposal.kind === 'remove'`; note it for the Task 16 brief.
- [ ] **Step 3: Run the gate.** Expected: green.
- [ ] **Step 4: Commit** with the message `feat(mls)!: commit policy over a kumiai IncomingChange`.

### Task 9: Credentials, authentication and retention (§3)

**Files:**
- Move: `authentication.ts` into `engine/`. `createDIDAuthenticationService` becomes internal. No
  `packages/*/src` outside `mls` uses it (grep, 4 December 2026). Kubun's only use is
  `own-agents-handoff.ts:358-366`.
- Modify: `credential.ts` (`didFromCredential(identity: Uint8Array)`, `validateMemberCredential`),
  `group-credential.ts` (`makeMLSCredential(...): Uint8Array` returns the identity bytes),
  `group-context.ts` (`KUMIAI_KEY_RETENTION_CONFIG`), `index.ts`
- Test: `authentication.test.ts`, `authentication-bound.test.ts`, `credential.test.ts`,
  `fixtures/authentication.ts`, `fixtures/leaf-capability.ts`, plus the consumers

**Interfaces:**
- Produces (exported):
  - `type KeyRetentionPolicy = { retainKeysForGenerations: number; retainKeysForEpochs: number; maximumForwardRatchetSteps: number }`.
    Same keys and values as today (256, 1, 512). Only the declaring type changes, so Kubun's
    comment reference at `ratchet-window-recovery.ts:7` stays true.
  - `KUMIAI_KEY_RETENTION_CONFIG: Readonly<KeyRetentionPolicy>`.
  - `makeMLSCredential(params): Uint8Array`.
  - `didFromCredential(identity: Uint8Array): string`.
  - `DIDAuthenticationDependencies` stays exported, unchanged except that
    `DIDAuthenticationDependenciesMayKeepDeniedIssuerParams` becomes
    `{ identity: Uint8Array; signaturePublicKey: Uint8Array }`.
  - `validateMemberCredential(params: { identity: Uint8Array; signaturePublicKey: Uint8Array; dependencies?: DIDAuthenticationDependencies }): Promise<boolean>`.
    - It is the same decision as today's `createDIDAuthenticationService(dependencies).validateCredential`
      on a basic credential (`credentialType: 1`) carrying `identity`.
    - Kubun's call passes `yield`, `deviceDenySet`, `leafLifetime`, `trustedGrantLifetime` and
      `crypto` today, which all fit `dependencies`.

- [ ] **Step 1: Write the failing tests:**
  - `validateMemberCredential matches the engine authentication service`: for a valid identity, a
    wrong key, a denied issuer and a lapsed leaf lifetime, both return the same boolean.
  - `a LeafBindingError yields false`, as `validateCredential` does today.
- [ ] **Step 2: Implement.** Migrate. Then `grep -n "ts-mls" packages/mls/src/{credential,group-credential}.ts`
  returns nothing.
- [ ] **Step 3: Run the gate.** Expected: green.
- [ ] **Step 4: Commit** with the message `feat(mls)!: kumiai-owned credential identity and retention config`.

### Task 10: Higher-level tests off engine state (§7)

**Files:**
- Modify: every `packages/mls-rpc/test/**`, `packages/mls-hub/test/**`, `packages/hub-client/test/**`
  and `tests/integration/**` file that reads `.state`, `.context`, `encodeClientState` /
  `decodeClientState`, `GroupHandle.create` or `restoreGroup` (re-inventory: about 17 mls-rpc, 2
  mls-hub, about 18 integration)
- Create: `packages/mls/scripts/generate-wire-fixtures.mjs` (engine-local; writes checked-in byte
  fixtures under `packages/mls/test/fixtures/wire/`) if a malformed-frame test needs one
- Modify: `packages/mls-rpc/test/fixtures/real-group.ts`,
  `packages/mls-rpc/test/fixtures/sender-data-oracle.ts`,
  `tests/integration/test/fixtures/history-probe.ts`

**Interfaces:**
- Consumes: `members()`, `ownLeafIndex`, `senderGeneration()`, `receiveGenerations()`,
  `pendingProposals()`, `serializeGroupState`, `restoreGroupState` and `clone()`.
- Rules (spec §7):
  - A snapshot or copy uses `serializeGroupState`, `restoreGroupState` or `clone()`.
  - A test that needs a forged frame uses an independent ts-mls peer, admitted through a key package
    as a real member, that forges as itself.
  - Live state for a higher-level test is set up through a supported lifecycle operation, such as
    renewal for `recovery-holder-evidence.test.ts:293-298`. Where no operation fits, use an owned fake
    of the port the test exercises.
  - `sender-data-oracle` moves into `packages/mls/test`, since it is an engine-level property.

- [ ] **Step 1:** Migrate each file. Each rewrite keeps the original scenario: the authenticated
  sender, the claimed sender and the target leaf stay as before. Record the test counts before and
  after, so that no test is dropped.
- [ ] **Step 2:** Run `grep -rnE "\.state\b|\.context\b|ClientState" packages/mls-rpc/test packages/mls-hub/test packages/hub-client/test tests/integration`.
  Expected: no hit on a `GroupHandle`.
- [ ] **Step 3: Run the gate.** Expected: green, and the counts match.
- [ ] **Step 4: Commit** with the message `test: drive higher-level suites through the public group API`.

### Task 11: Remove engine state from the public API (§3 State and restore)

**Files:**
- Modify:
  - `group-handle.ts`: remove the getters `state` and `context`, the static `create`, the
    `MlsFramedMessage` overload of `processMessage`, and `GroupHandleParams` from the barrel.
  - `group-create.ts`: `restoreGroup` becomes internal.
  - `group-state.ts`: `DeserializedGroupState.state` becomes internal, or the type goes.
  - `index.ts`: remove `ClientState`, `encodeClientState`, `decodeClientState`,
    `sanitizeRatchetTree`, `mergeReceiveSecretTree`, `MergeReceiveSecretTreeParams`, `restoreGroup`,
    `RestoreGroupParams` and `GroupHandleParams`.
- Test: `test/fixtures/engine.ts` (Task 3) is now the only reader. Fix the five pre-decoded
  `processMessage` calls (`external-rejoin.test.ts`, `lifecycle-pipeline.test.ts`) by encoding the
  frame first.

**Interfaces:**
- Produces: `processMessage(params: { message: Uint8Array; ... })`.
- `restoreGroupState(serialized: SerializedGroupState, options)` is the only public restore.
- Internal: `createGroupHandle(params: InternalHandleParams): GroupHandle`, in `group-handle.ts`, not
  exported from the barrel.

- [ ] **Step 1: Write the failing test** `GroupHandle exposes no engine state` in
  `test/public-surface.test.ts`:
  - `expect('state' in GroupHandle.prototype).toBe(false)`, and the same for `'context'` and
    `'create' in GroupHandle`.
  - The barrel keys of `await import('../src/index.js')` contain none of the removed names.
- [ ] **Step 2: Implement** the removals. In the same step:
  - Move the reservation off the engine state object into a `GroupHandle` field
    (`#reservation: HandshakeReservation | null`). `encodeEnvelope` and `decodeEnvelope` take and
    return it beside the state, and `clone()` copies it.
  - Switch the body of `restoreFromEngine` in `test/fixtures/engine.ts` to `createGroupHandle`.
- [ ] **Step 3:** Keep the Task 2 clone and reservation tests green unchanged. They are the
  regression check for the move.
- [ ] **Step 4: Run the gate.** Expected: green.
- [ ] **Step 5: Commit** with the message `feat(mls)!: engine state leaves the public API`.

### Task 12: Engine module - GroupHandle internals (§1)

**Files:**
- Create: `engine/handle-ops.ts`, `engine/sender.ts`, `engine/receive.ts` (the builder chooses the
  names and split)
- Move: `sender-data.ts` into `engine/`
- Modify: `group-handle.ts`. It must end with no `ts-mls` import.
  - Move the kept hard reaches into the engine: advance (`advanceSenderGeneration`), reserve and
    consume handshake, `checkCanSendApplicationMessages`, `zeroFreshSecrets`, the exporter, the
    two-pass prejudge, `#externalCommitAuthenticates`, decrypt and `decryptStaged`, `readCommitHeader`,
    and self-removal proposal creation.
  - Their behaviour does not change.

**Interfaces:**
- Produces: engine functions over `(state: EngineState, context: EngineContext, ...)` that return
  kumiai values and new `EngineState`. Internal only; the builder chooses the signatures.
- Every `GroupHandle` public method keeps its Task 11 signature.

- [ ] **Step 1:** Move the code. Do not change logic. Keep each comment that guards a footgun beside
  the code it guards.
- [ ] **Step 2:** Run `grep -n "from 'ts-mls'" packages/mls/src/group-handle.ts`. Expected: no output.
- [ ] **Step 3: Run the gate.** Expected: green, with the test count unchanged.
- [ ] **Step 4: Commit** with the message `refactor(mls): move GroupHandle engine reaches into the engine module`.

### Task 13: Engine module - commit and lifecycle cluster (§1)

**Files:**
- Modify (each must end with no `ts-mls` import): `group-commit.ts`, `group-lifecycle.ts`,
  `lifecycle.ts`, `lifecycle-proof.ts`, `stale-leaf.ts`, `history.ts`
- Create: further `engine/*.ts`, as the builder chooses

- [ ] **Step 1:** Move each file's ts-mls calls into engine functions. Do not change logic. The W7
  renewal commit on the patched tree, the W6 history patch and the RI5 `proposedTree` preview keep
  their behaviour.
- [ ] **Step 2:** Run `grep -ln "from 'ts-mls'"` on the six files. Expected: no output.
- [ ] **Step 3: Run the gate.** Expected: green, with the test count unchanged.
- [ ] **Step 4: Commit** with the message `refactor(mls): move commit and lifecycle engine reaches into the engine module`.

### Task 14: Engine module - join, membership and recovery cluster (§1)

**Files:**
- Modify (each must end with no `ts-mls` import): `group-welcome.ts`, `group-device.ts`,
  `group-membership.ts`, `group-info.ts`, `group-create.ts`, `group-context.ts`, `recovery.ts`,
  `head.ts`, `anchor.ts`, `types.ts`, `index.ts` (no ts-mls re-export left)
- Create: further `engine/*.ts`, as the builder chooses

- [ ] **Step 1:** Move each file's ts-mls calls into engine functions. Do not change logic.
- [ ] **Step 2:** Run `grep -rln "ts-mls" packages/*/src | grep -v '/src/engine/'`. Expected: no output.
- [ ] **Step 3: Run the gate.** Expected: green, with the test count unchanged.
- [ ] **Step 4: Commit** with the message `refactor(mls): move join, membership and recovery engine reaches into the engine module`.

### Task 15: Enforce the engine boundary with Biome (§1)

**Files:**
- Modify: `biome.json` (the approved rule; verified working on Biome 2.6.4, and it catches
  `import type`). This is the request-sanctioned exception to the no-lint-config-changes convention.

```json
"overrides": [
  { "includes": ["packages/*/src/**"],
    "linter": { "rules": { "style": { "noRestrictedImports": { "level": "error",
      "options": { "paths": { "ts-mls": "Only packages/mls/src/engine may import ts-mls." } } } } } } },
  { "includes": ["packages/mls/src/engine/**"],
    "linter": { "rules": { "style": { "noRestrictedImports": "off" } } } }
]
```

- [ ] **Step 1:** Add the Biome override and run
  `rtk proxy pnpm exec biome lint --max-diagnostics=200 packages`. Expected: no
  `noRestrictedImports` diagnostic, with zero exemptions outside `packages/mls/src/engine/**`.
- [ ] **Step 2:** Mutation check:
  - Add `import type { ClientState } from 'ts-mls'` to `packages/mls/src/group-handle.ts`.
  - Run `rtk proxy pnpm run lint`. Expected: it fails with `noRestrictedImports`.
  - Revert the line.
- [ ] **Step 3: Run the gate and `rtk proxy pnpm run lint`.** Expected: green.
- [ ] **Step 4: Commit** with the message `build: confine ts-mls imports to the mls engine module`.

### Task 16: Leak verification, change intent and Kubun brief

**Files:**
- Create: the change intent with `pnpm change` (see `kigu:releasing`), naming `@kumiai/mls` plus every
  package whose public types changed (`mls-rpc`, `mls-hub`, at least). Do not hand-write the file.
- Create: `docs/agents/plans/next/2026-12-04-engine-boundary-slice-2-kubun.md` (the Kubun adoption
  brief)

- [ ] **Step 1: Leak grep.** First rebuild with `turbo run build:types --force`, then run:
  `grep -rlE "ts-mls" packages/*/lib --include='*.d.ts' | grep -v '/lib/engine/'`.
  Expected: no output.
  Then run `grep -rn "from './engine/\|from \"./engine/" packages/mls/lib/*.d.ts`, and check that
  each hit names a kumiai-owned type only.
- [ ] **Step 2: Write the Kubun brief.** It must contain:
  - the removed API, mapped to its replacement;
  - the codec v4 cut (a v3 row raises `UnsupportedStateVersionError`, so drop and recover);
  - `KeyPackageBundle` as bytes (Kubun src: `context/join.ts`, `invite-payload.ts`,
    `join-request-identity.ts`, `manager.ts`, `own-agents.ts`);
  - the hard cut of the invite payload's ratchet tree (`manager.ts:1060,1427`,
    `context/group.ts:1169,1254`, `join.ts:129`, `manager.ts:1096`);
  - the commit-policy `kind` switch (`group-mls.ts`, `group-peer-manager.ts`);
  - `validateMemberCredential` at `own-agents-handoff.ts`;
  - the 9 Kubun test files that import ts-mls, moving to independent peers.

  Kubun file:line references come from the "Kumiai milestone sync" session's 4 December 2026 report.
  Re-verify them in the brief as "verify before editing".
- [ ] **Step 3:** Commit with the message `docs: Slice 2 change intent and Kubun adoption brief`.
