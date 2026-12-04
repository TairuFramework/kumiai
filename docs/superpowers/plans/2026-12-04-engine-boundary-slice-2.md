# Engine Boundary Slice 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move every ts-mls reach of `@kumiai/mls` behind one internal engine module. Remove all
ts-mls types from the public API of every `@kumiai/*` package. Persist group state in a kumiai-owned
v4 envelope. Carry the ratchet tree only in the Welcome.

**Architecture:** `packages/mls/src/engine/` becomes the only `src/` location that imports `ts-mls`.
The order is additive first and subtractive last:
1. Tasks 1-9 add the kumiai-owned public types and migrate each cluster's public signatures.
2. Tasks 10-11 move the higher-level tests onto the public API.
3. Tasks 12-15 move the ts-mls calls into `engine/` while the old internal types still compile.
4. Task 16 removes the public engine-state seams, makes engine state opaque, and moves the
   reservation out of the ts-mls object.
5. Task 17 adds the Biome rule with no exemptions.

**Tech Stack:** TypeScript (ES2025, strict), ts-mls 2.0.0 (root export `"."` only), vitest, Biome
2.6.4, pnpm and turbo.

**Spec:** `docs/agents/plans/next/2026-12-03-engine-boundary-slices-2-3.md`. Sections 1, 3, 4, 5
and 7 are in scope. Section 2 shipped in Slice 1 (PR #118). Section 6 (the standards mapping) is
Slice 3, so it is out of scope. Site lists: `docs/superpowers/plans/2026-12-04-engine-boundary-slice-2-inventory.md`
(4 December 2026, current file:line per category). Its section C codes S, C, D, R, P, T, B, F and K
are used below. Each task re-greps its own sites before editing.

## Global Constraints

- ts-mls 2.0.0, imported only from `'ts-mls'` (root). No subpath, `Reflect`, `defineProperty`,
  `Proxy`, deep-path or `createRequire` reach. No `/testing` exports. No cross-package relative imports.
- Breaking changes are allowed. kumiai 0.14 is unpublished, and Kubun upgrades every peer together on
  wiped databases. No legacy-row reader, no rewrap and no dual-read.
- Every commit passes the pre-commit hook: Biome on staged files plus repo-wide `turbo run test:types`.
  `--no-verify` is banned. Each task updates every typed consumer in the same commit, in `src` and in
  tests, across `mls`, `mls-rpc`, `mls-hub`, `hub-client` and `tests/integration`.
- A task never removes or narrows an API that a later task still has to migrate. Removals happen in
  Task 16 or in the task that migrates every consumer.
- Each task ends with `rtk proxy pnpm exec turbo run build:types build:js test:types test:unit --force
  --concurrency=4` green (`Cached: 0`). Follow the heavy-run protocol when peer sessions are busy.
- Prefer `@sozai/*` (`equalBytes`, `concatBytes`, `constantTimeEqual` from `@sozai/bytes`) over
  ad-hoc helpers.
- Use kigu conventions: `type`, not `interface`; `Array<T>`; no `any`; `#private` fields; `ID`
  casing; terse comments only for footguns. Prose uses a single spaced hyphen, never ` -- ` or an em
  dash.
- Engine-module anti-goal: no kumiai-named alias or copy of a ts-mls type or interface (`ClientState`,
  `KeyPackage`, `CryptoProvider`, callbacks). From Task 16, engine state crosses the module edge only as
  the opaque `EngineState` brand.
- Tests outside `packages/mls` may import ts-mls only to run an independent ts-mls peer. They never
  read or forge kumiai engine state, and they never decode the envelope.
- When a port changes, run both contract suites (`rpc-conformance`, `hub-conformance`) against the
  real implementation and the doubles.
- Pure moves keep the code and its footgun comments byte-identical where possible. A move task's
  report lists every function moved, with its old and new location.
- The user approved the Biome lint rule on 4 December 2026 and declined the `.d.ts` build check. A
  review grep (Task 18) replaces the check.

## Review Focus

1. **A v3 row read after the upgrade.** It must raise `UnsupportedStateVersionError`, never return
   `undefined` (malformed) and never be parsed. Kubun routes the error to drop and recover. Task 2
   adds the test.
2. **A clone diverging from its source.** Advancing, encrypting or committing on a `clone()` leaves
   the source's generations, reservation and bytes unchanged, and the reverse also holds. Task 2 adds
   the test; Task 16 re-runs it after the reservation move.
3. **A `TreeView` taken before a commit.** It keeps the old roster after the commit, reports blank
   leaves as `null`, and throws `RangeError` past `leafCount`. Task 7 adds the test.
4. **A Welcome without the ratchet-tree extension.** `processWelcome` fails with a clear error.
   `commitWithEntries` with an Add and `ratchetTreeExtension: false` throws before signing. Task 1
   adds the test.
5. **Key-package bytes after storage.** A bundle whose bytes went through a copy (`Uint8Array.from`,
   Buffer, base64) still joins. A private package from an unknown engine raises
   `UnsupportedEngineError`. Hub expiry still reads the leaf `notAfter`. Task 6 adds the tests.

---

## Engine types

`packages/mls/src/engine/state.ts` (Task 2 creates it; Task 16 adds the brands). None is exported
from `packages/mls/src/index.ts`.

```ts
export type HandshakeReservation = { epoch: bigint; generation: number; consumed: boolean }
// Task 16:
declare const engineStateBrand: unique symbol
export type EngineState = { readonly [engineStateBrand]: true }
declare const engineContextBrand: unique symbol
export type EngineContext = { readonly [engineContextBrand]: true }
export type EngineCheckpoint = { state: EngineState; reservation: HandshakeReservation | null }
```

Until Task 16, engine functions take and return the ts-mls `ClientState` and `MlsContext` types,
imported only inside `engine/` or in files not yet migrated. This keeps every intermediate commit
compiling.

---

### Task 1: Ratchet tree in the Welcome only (§5)

**Files:**
- Modify: `packages/mls/src/group-welcome.ts` (drop `ProcessWelcomeParams.ratchetTree` and its
  sanitising at `:60,70,86,104`)
- Modify: `packages/mls/src/group-commit.ts` (`commitWithEntries` assertion; producer at `:713`)
- Check: `packages/mls/src/group-device.ts:184` keeps `ratchetTreeExtension: true`
- Modify: `packages/mls-hub/src/join.ts` if it forwards a tree
- Test: `packages/mls/test/welcome-tree.test.ts` (new), plus every caller that passes `ratchetTree` to
  `processWelcome` or `processWelcomeOnce` (T sites in the inventory, all packages)

**Interfaces:**
- Produces: `ProcessWelcomeParams` without `ratchetTree`. `processWelcomeOnce` follows it.

- [ ] **Step 1: Write the failing tests** in `welcome-tree.test.ts`:
  - `joins from commitInvite's Welcome without a side tree`: after `processWelcome` with no tree,
    `joined.group.epoch === inviter.epoch`.
  - `joins from addDevice's Welcome without a side tree`: the same check.
  - `refuses an Add commit without the ratchet-tree extension`: `commitWithEntries` with an Add and
    `ratchetTreeExtension: false` rejects with `/ratchet-tree extension is required/`.
  - `processWelcome rejects a Welcome that carries no tree`: build the commit with a raw ts-mls
    `createCommit` without the extension. `processWelcome` rejects.
- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/mls exec vitest run test/welcome-tree.test.ts`.
  Expected: the third test fails.
- [ ] **Step 3: Implement.**
  - Remove `ratchetTree` from `ProcessWelcomeParams`.
  - At the top of `commitWithEntries`, an Add with a missing or false `ratchetTreeExtension` throws
    `Error('commitWithEntries: ratchet-tree extension is required for an Add')`.
  - Remove every caller's `ratchetTree:` argument.
- [ ] **Step 4: Run the gate.** Expected: green.
- [ ] **Step 5: Commit** with the message `feat(mls)!: carry the ratchet tree in the Welcome only`.

### Task 2: Codec v4 envelope and clone round trip (§4)

**Files:**
- Create: `packages/mls/src/engine/state.ts` (`HandshakeReservation` only), `engine/codec.ts`
  (envelope plus payload)
- Modify: `packages/mls/src/codec.ts`. It keeps its public names as wrappers over `engine/codec.ts`
  until Task 16, so every importer keeps compiling. Do not delete or move it here.
- Modify: `group-handle.ts` (`clone()` by envelope round trip; `serialize` through the envelope),
  `group-state.ts`, `engine/reservation.ts`, `errors.ts`, `index.ts`
- Test: `test/codec.test.ts` (rewrite for v4), `group-clone.test.ts`, `group-state-merge.test.ts`,
  `group-state.test.ts`, `group-state-summary.test.ts`, plus every D site that builds v3 bytes

**Interfaces:**
- Produces, in `engine/codec.ts`:
  - `encodeEnvelope(state: ClientState): Uint8Array`. It throws `ClientStateReservationError` for a
    reservation it would refuse to decode (future epoch, or ahead of the own handshake ratchet). It
    drops an earlier-epoch reservation.
  - `decodeEnvelope(bytes: Uint8Array): ClientState | undefined`. It returns `undefined` for a malformed
    row and throws `UnsupportedStateVersionError` or `UnsupportedEngineError`.
  - `ENGINE_ID_TS_MLS = 1`, `ENGINE_FORMAT_TS_MLS_2 = 1`
- Produces, in `errors.ts` (exported):
  - `UnsupportedStateVersionError`: getter `version: number`, code `UNSUPPORTED_STATE_VERSION`
  - `UnsupportedEngineError`: getters `engineID: number` and `engineFormat: number`, code
    `UNSUPPORTED_ENGINE`
- Reservation placement: the reservation stays attached to the ts-mls state object, as on v3. The
  envelope reads and writes it there, so `handle.state`, the wrappers and `restoreGroup({ state })` stay
  lossless. Task 16 moves it out.
- Epoch columns: only `SerializedGroupState.epoch` (the durable row and `restoreGroupState`) has an
  epoch column. Volatile bytes in `mergeReceiveState(durable, volatile)` have none, so only the durable
  side gets the column check.

- [ ] **Step 1: Write the failing tests** in `codec.test.ts`:
  - `encodes the v4 layout`: `bytes[0] === 4`, u16 at 1 is `1`, u16 at 3 is `1`, then the reservation
    flag, then a u32 length equal to the payload length.
  - `refuses a v3 row as an unsupported version`: `decodeEnvelope(v3Bytes)` throws
    `UnsupportedStateVersionError` with `.version === 3`.
  - `refuses an unknown engine`: engineID `2` throws `UnsupportedEngineError` with `engineID === 2`.
    engineFormat `9` gives `engineFormat === 9`.
  - `returns undefined for malformed rows`: flag `2`, consumed byte `2`, a truncated payload, trailing
    bytes, payload length `0`, and length over 64,000,000.
  - `returns undefined for a reservation from another epoch` and
    `returns undefined for a reservation ahead of the own handshake ratchet`. Build these bytes by
    patching a valid envelope, never through the encoder.
  - `the encoder refuses a future-epoch reservation` and
    `the encoder refuses a reservation ahead of the own handshake ratchet`: both throw.
  - `the encoder drops an earlier-epoch reservation`.
- [ ] **Step 2: Write the failing tests** in the state files:
  - `restoreGroupState checks the epoch column`: `epoch: 2**53` and a mismatched epoch both throw
    `GroupStateMismatchError` with field `serializedEpoch`.
  - `mergeReceiveState checks the durable epoch column` with the same two cases.
  - `mergeReceiveState refuses a malformed volatile envelope`: patched bytes are refused, not merged.
  - `group-clone.test.ts`, `a clone shares no state with its source`:
    - Encrypt on the clone. The source's `senderGeneration()` and `serializeGroupState(source)` bytes
      are unchanged.
    - Advance the clone's epoch with a commit. The source's epoch and bytes are unchanged.
    - Repeat both with source and clone swapped.
    - A reservation made through the public reserve path on the source survives `clone()`. Replace the
      fabricated generation-3 reservation at `group-clone.test.ts:145` with real reservation evidence.
- [ ] **Step 3: Rework the merge fixtures.** `group-state-merge.test.ts:75` builds corrupt checkpoints
  through the encoder, which now refuses them. Split it into two helpers: one builds valid states
  through the public API; one patches valid envelope bytes. The ahead-of-ratchet case at `:233` now
  fails at decode; assert that.
- [ ] **Step 4: Run** the five files. Expected: the new cases fail.
- [ ] **Step 5: Implement the envelope** exactly as spec §4:
  - Big-endian; every length is a `u32`.
  - The payload is ts-mls `clientStateEncoder` bytes. Keep the canonical re-encode check and the
    pending Add/Update refusal. Copy the input before decoding.
  - `clone()` is a decode of the encode, plus the kumiai fields. Remove `structuredClone` of engine
    state.
  - `serializeGroupState` writes v4. `restoreGroupState`, `deserializeGroupState` and
    `mergeReceiveState` check the durable epoch column.
- [ ] **Step 6:** Migrate the remaining v3-byte fixtures. Grep `CLIENT_STATE_VERSION` and hand-built
  `Uint8Array` headers in all tests.
- [ ] **Step 7: Run the gate.** Expected: green.
- [ ] **Step 8: Commit** with the message `feat(mls)!: persist group state in a v4 engine envelope`.

### Task 3: mls tests reach engine state through one fixture

Mechanical. No behaviour change. After this task, only `test/fixtures/engine.ts` names the public
engine-state seams in `packages/mls/test`, so Task 16 changes that one file.

**Files:**
- Create: `packages/mls/test/fixtures/engine.ts`
- Modify: every `packages/mls/test/**` file with S, C, R, D or K sites (about 60 files)

**Interfaces:**
- Produces, in `test/fixtures/engine.ts` (test-only; ts-mls types are allowed in `packages/mls/test`):
  - `engineState(handle: GroupHandle): ClientState`, which reads `handle.state` for now
  - `engineContext(handle: GroupHandle): MlsContext`, which reads `handle.context` for now
  - `type TestCheckpoint = { state: ClientState; reservation: HandshakeReservation | null }`. Until
    Task 16 the fixture reads and writes the reservation on the state object. Callers never touch
    `handshakeReservation` directly.
  - `restoreFromState(params: RestoreGroupParams & { reservation?: HandshakeReservation | null }): Promise<GroupHandle>`,
    for today's `restoreGroup(` callers. It calls `restoreGroup` for now.
  - `constructFromEngine(params: GroupHandleParams & { reservation?: HandshakeReservation | null }): Promise<GroupHandle>`,
    for today's `GroupHandle.create(` callers, which pass `context`, `ledger` and policy fields
    (`out-of-order-retention.test.ts:155-160`, `recovery-forgery.test.ts:268-272`,
    `fixtures/lifecycle-ledger.ts:131-137`). It calls `GroupHandle.create` for now, keeping the supplied
    context.
  - `encodeEngine(checkpoint: TestCheckpoint): Uint8Array` and
    `decodeEngine(bytes: Uint8Array): TestCheckpoint | undefined`, which call `engine/codec.ts`
  - `engineCheckpoint(handle: GroupHandle): TestCheckpoint`

- [ ] **Step 1:** Rewrite each `handle.state` read as `engineState(handle)`, and each `handle.context`
  read as `engineContext(handle)`.
  - Where a test only reads a fact a public accessor gives, use the accessor instead: `epoch`,
    `ownLeafIndex`, `senderGeneration()`, `pendingProposals()`.
  - Use a Node codemod or `perl -pi`, never `sed -i`. Check that `git diff --stat` lists the expected
    files.
- [ ] **Step 2:** Rewrite the R sites: `restoreGroup(` to `restoreFromState`, and `GroupHandle.create(`
  to `constructFromEngine`. Rewrite the D sites to `encodeEngine` and `decodeEngine` with checkpoints,
  for example `encodeEngine(engineCheckpoint(handle))` (`ledger-memo.test.ts:21`), and pass a decoded
  checkpoint's `reservation` on to restore (`decrypt-staged.test.ts:66-68`). Rewrite any direct
  `handshakeReservation` read or write to the checkpoint's `reservation`. Skip `codec.test.ts`, which
  Task 2 owns.
- [ ] **Step 3:** Rewrite the K sites:
  - `mergeReceiveSecretTree` (`kubun-helpers.test.ts`, `out-of-order-retention.test.ts`,
    `retention-state-size.test.ts`, `group-context.test.ts`): import it from `../src/secret-tree.js`.
  - `DeserializedGroupState.state` (`group-state-merge.test.ts`, `group-state.test.ts`): assert through
    `restoreGroupState` and the public accessors instead.
  - Leave `KUMIAI_KEY_RETENTION_CONFIG` reads. Task 9 reshapes them.
- [ ] **Step 4:** Run `grep -rnE "\.state\b|\.context\b|restoreGroup\(|GroupHandle\.create\(|(en|de)codeClientState" packages/mls/test`.
  Expected: hits on a `GroupHandle` only in `test/fixtures/engine.ts` and `codec.test.ts`.
- [ ] **Step 5: Run the gate.** Expected: green, with the same test count as before (record both).
- [ ] **Step 6: Commit** with the message `test(mls): reach engine state through one fixture`.

### Task 4: Crypto (§3 Crypto)

**Files:**
- Move: `packages/mls/src/crypto.ts` to `engine/crypto.ts`. Update every importer.
- Create: `engine/context.ts`
- Modify: `group-context.ts` (provider resolution at `:149-158` calls `engine/context.ts`), `types.ts`
  (remove `GroupOptions.cryptoProvider`), `index.ts` (remove `createNobleCryptoProvider`,
  `nobleCryptoProvider`, and `NobleCryptoProviderOptions` unless something public still names it)
- Test: `test/advance-sender-generation.test.ts:183-207,425-468,756-779`, `test/crypto.test.ts`,
  `test/crypto-provider.test.ts`, `test/ts-mls-spike.test.ts`,
  `packages/mls-hub/test/provisioner.test.ts:684-755`

**Interfaces:**
- Produces: `engine/context.ts`
  `createEngineContext(params: { crypto?: KokuinCryptoProvider; ciphersuiteName?: string; engineProvider?: CryptoProvider; authService: AuthenticationService }): Promise<MlsContext>`.
  - The defaults match `GroupOptions` today. Set `authService` to what `group-context.ts` builds.
  - `engineProvider` is the fault-injection parameter for `packages/mls/test` only. `GroupOptions`
    never carries it.
- Consumes: `constructFromEngine` (Task 3), which keeps a supplied `context`.

- [ ] **Step 1: Write the regression guard** `provisioner passes the ciphersuite through` in mls-hub.
  It replaces the probe-provider test. Decode the stored base64 key package to bytes, read `u16` at
  byte offset 2, and expect `0x0001` for the default suite and the configured suite's codepoint
  otherwise. Expected: passes today, and must still pass after Step 3.
- [ ] **Step 2:** Move the fault-injection tests in `advance-sender-generation.test.ts` to
  `createEngineContext({ ..., engineProvider })`. Build the handle with `constructFromEngine`, passing
  the built context.
- [ ] **Step 3:** Delete the `cryptoProvider` option and the noble exports.
- [ ] **Step 4: Run the gate.** Expected: green. Then `grep -rn cryptoProvider packages/*/src` returns
  only `engine/`.
- [ ] **Step 5: Commit** with the message `feat(mls)!: build the MLS crypto provider inside the engine`.

### Task 5: Extensions and capabilities (§3)

**Files:**
- Create: `engine/extensions.ts`
- Modify: `anchor.ts`, `head.ts`, `policy.ts` (`CommitPolicyContext.currentExtensions`), `types.ts`
  (`GroupOptions.extensions`, `capabilities`), `group-context.ts`, `group-create.ts`,
  `group-welcome.ts`, `group-commit.ts` (`group.state.groupContext.extensions` at `:201`), `index.ts`
  (remove the re-exports `Capabilities`, `GroupContextExtension`, `defaultCapabilities`,
  `makeCustomExtension`)
- Modify: `engine/proposals.ts:18`. Structured `required_capabilities` and `external_senders` extension
  data projects to `GroupExtension` bytes through the engine's own extension encoder, not to `other`
  (the item spec line 7 carries into Slice 2).
- Test: `anchor.test.ts`, `head.test.ts`, `groupcontext-extension.test.ts`, `policy.test.ts`,
  `pending-proposals.test.ts:153-171` (replace the `other` fallback expectation), plus every consumer
  the gate flags

**Interfaces:**
- Produces (exported):
  - `type GroupExtension = { type: number; data: Uint8Array }`. Reuse it if Slice 1 already exports it.
  - `type LeafCapabilities = { versions: Array<number>; ciphersuites: Array<number>; extensions: Array<number>; proposals: Array<number>; credentials: Array<number> }`
  - `GroupHandle.extensions(): Array<GroupExtension>` (copies). It replaces state reads of the group
    context extensions.
- Produces, in `engine/extensions.ts`: `toEngineExtensions(Array<GroupExtension>)`,
  `fromEngineExtensions(state: ClientState): Array<GroupExtension>`,
  `toEngineCapabilities(c: LeafCapabilities)`, `defaultLeafCapabilities(): LeafCapabilities`.
- These become `GroupExtension`: `buildGroupAnchorExtension`, `buildCurrentGroupAnchorExtension`,
  `buildLedgerHeadExtension`, `readGroupAnchorExtension`, `readLedgerHeadExtension`.
  `controlCapabilities(): LeafCapabilities`.
- `readGroupAnchor(group: GroupHandle)` and `readLedgerHead(group: GroupHandle)` read
  `group.extensions()`.

- [ ] **Step 1: Write the failing tests:**
  - `capabilities pass unknown codepoints through`: one unknown codepoint in each of the five lists
    (for example version `0xff00`, ciphersuite `0xff01`, extension `0xf1ff`, proposal `0xf2ff`,
    credential `0xf3ff`). All five reach the created leaf. Assert through `engineState` (Task 3), since
    `TreeLeaf` carries no capabilities.
  - `an unknown group extension round-trips`: `{ type: 0xff10, data }` set at `createGroup` reads back
    byte-equal from `group.extensions()`.
  - `buildLedgerHeadExtension returns a GroupExtension`: `typeof ext.type === 'number'` and
    `ext.data instanceof Uint8Array`.
  - `a required_capabilities proposal projects its encoded bytes` and
    `an external_senders proposal projects its encoded bytes`: each pending proposal is a
    group-context-extensions projection whose `data` is byte-equal to the engine's wire encoding of
    that extension.
- [ ] **Step 2: Implement.** Migrate the tests: Kubun-facing tests use `{ type, data }`, not ts-mls
  `makeCustomExtension`.
- [ ] **Step 3: Run the gate.** Expected: green.
- [ ] **Step 4: Commit** with the message `feat(mls)!: kumiai-owned group extensions and leaf capabilities`.

### Task 6: Key packages and Welcome bytes (§3)

**Files:**
- Move: `key-package-codec.ts` and `welcome-refs.ts` into `engine/`. Update every importer.
- Modify: `types.ts` (`KeyPackageBundle`), `group-credential.ts` (`createKeyPackageBundle`,
  `createLastResortKeyPackageBundle`), `group-commit.ts` (`commitInvite`), `group-device.ts`
  (`addDevice`), `group-welcome.ts` (`processWelcome`), `index.ts`
- Modify: `packages/mls-hub/src/records.ts` (imports the removed decoders at `:1`, calls them at
  `:103-104`), `pool.ts` (expiry at `:123`), `provisioner.ts` (expiry at `:141`), `join.ts`
- Test: the B sites (87 files). Most pass `bundle.publicPackage` straight through and change only its
  type. Include `packages/hub-client/test/buffered-peer-hub-view.test.ts` and the integration fixtures.

**Interfaces:**
- Produces (exported):

```ts
declare const keyPackageBytesBrand: unique symbol
export type KeyPackageBytes = Uint8Array & { readonly [keyPackageBytesBrand]: true } // RFC 9420 KeyPackage
declare const privateKeyPackageBytesBrand: unique symbol
export type PrivateKeyPackageBytes = Uint8Array & { readonly [privateKeyPackageBytesBrand]: true }
export type KeyPackageBundle = { publicPackage: KeyPackageBytes; privatePackage: PrivateKeyPackageBytes; ownerDID: string }
export function keyPackageBytes(bytes: Uint8Array): KeyPackageBytes // validates an RFC 9420 decode, copies
export function privateKeyPackageBytes(bytes: Uint8Array): PrivateKeyPackageBytes // validates the envelope, copies
export type KeyPackageInfo = { ciphersuite: number; notBefore: bigint; notAfter: bigint; identity: Uint8Array }
export function readKeyPackageInfo(keyPackage: KeyPackageBytes): KeyPackageInfo
```

- The private envelope: `u8 version = 1`, `u16 engineID`, `u16 engineFormat`, `u32 payloadLength`, then
  ts-mls `privateKeyPackageEncoder` bytes. It raises the Task 2 errors.
- `keyPackageRef` keeps its string (canonical base64) result and its flattened `GroupOptions`
  params. Only `keyPackage` becomes `KeyPackageBytes`. `welcomeKeyPackageRefs(welcome: Uint8Array)`
  keeps its string results, so `mls-hub/src/join.ts:53,73,77` keeps comparing strings.
- `commitInvite` and `addDevice` take `keyPackage: KeyPackageBytes`.
  `ProcessWelcomeParams.welcome: Uint8Array`.
- Hub records keep their stored base64 strings. `records.ts` converts bytes to and from base64 with
  `@sozai/bytes` (or the existing codec helper) and never decodes ts-mls itself. `pool.ts` and
  `provisioner.ts` read expiry through `readKeyPackageInfo(...).notAfter`.
- Remove these exports: `KeyPackage`, `encodeKeyPackage`, `decodeKeyPackage`,
  `encodePrivateKeyPackage`, `decodePrivateKeyPackage`.

- [ ] **Step 1: Write the failing tests:**
  - `a bundle survives a byte copy`: rebrand `Uint8Array.from(bundle.publicPackage)` and
    `Buffer.from(bundle.privatePackage)` through the constructors. A join with them succeeds.
  - `a bundle survives the hub record round trip`: store and load through `records.ts`, then join.
  - `an unknown-engine private package is refused`: patch engineID to `2`. `processWelcome` rejects
    with `UnsupportedEngineError`.
  - `keyPackageBytes rejects non-key-package bytes`: it throws.
  - `public bytes are RFC 9420`: `bytes[0..2]` is version `0x0001`, and `bytes[2..4]` is the suite.
  - `readKeyPackageInfo reads the leaf lifetime`: `notAfter` equals the lifetime the bundle was made
    with, for an ordinary and a last-resort bundle.
  - Keep the pool and provisioner expiry tests green unchanged.
- [ ] **Step 2: Implement.** Migrate `mls-hub`, `hub-client` and integration in the same commit. Run both
  contract suites.
- [ ] **Step 3: Run the gate.** Expected: green.
- [ ] **Step 4: Commit** with the message `feat(mls)!: key packages and Welcomes cross the API as bytes`.

### Task 7: Tree view (§3 Tree view)

**Files:**
- Create: `engine/tree.ts`
- Modify: `group-handle.ts` (`members(): TreeView`), `history.ts` (`historySize`), `lifecycle.ts`
  (`attestedTreeTime`), `group-lifecycle.ts` (`preservationClock.candidateTree`), `group-welcome.ts`
  (`JoinGroupExternalResult.sourceTree`), `packages/mls-rpc/src/recovery.ts:38,48`, and their callers
- Test: `test/tree-view.test.ts` (new), `history-size.test.ts`, `tree-time.test.ts`, the mls-rpc
  recovery tests

**Interfaces:**
- Produces the `TreeLeaf` and `TreeView` types exactly as spec §3, exported, plus
  `GroupHandle.members(): TreeView`.
- Internal, in `engine/tree.ts`:
  - `treeView(state: ClientState): TreeView`
  - `leafFacts(state: ClientState, leafIndex: number): LeafFacts | null`, where
    `LeafFacts = TreeLeaf & { source: 'keyPackage' | 'update' | 'commit'; encryptionKey: Uint8Array }`.
    Not exported.
- These take or return `TreeView`: `historySize`, `attestedTreeTime`, `preservationClock`,
  `JoinGroupExternalResult.sourceTree`, `VerdictJudgeParams.sourceTree`, `RecoveryCandidate.sourceTree`.
  `lifecycle-proof.ts` and `stale-leaf.ts` keep their internal tree types until Task 14.

- [ ] **Step 1: Write the failing tests** in `tree-view.test.ts`:
  - `leafCount includes blank leaves`: after removing leaf 1 of 3, `leafCount === 3` and
    `leaf(1) === null`.
  - `leaf past leafCount throws RangeError`.
  - `leaves() yields non-blank leaves in ascending index order`.
  - `a view is a snapshot`: take the view, commit an Add, and the old view keeps the old `leafCount`
    and leaves.
  - `bytes are copies`: mutate `view.leaf(0).identity[0]`. A fresh view is unchanged.
  - `lifetime is null for commit-source and update-source leaves`. It is a `{ notBefore, notAfter }`
    bigint pair for a key-package leaf.
- [ ] **Step 2: Implement.** Migrate the call sites and tests. Then
  `grep -n "ratchetTree" packages/mls-rpc/src` returns nothing.
- [ ] **Step 3: Run the gate.** Expected: green.
- [ ] **Step 4: Commit** with the message `feat(mls)!: expose the roster as a kumiai TreeView`.

### Task 8: Commit policy and proposals (§3 Commit policy)

**Files:**
- Create: `engine/incoming.ts`
- Move: `pending-proposals.ts` into `engine/`. Update every importer.
- Modify: `policy.ts`, `lifecycle.ts` (gates at `:765-791`), `group-handle.ts` (`CommitRejectedError`,
  the policy call site at `:2049`), `types.ts` (`GroupOptions.commitPolicy`), `stale-leaf.ts`,
  `group-commit.ts`, `index.ts` (remove the re-exports `IncomingMessageCallback`, `Proposal`,
  `ProposalWithSender`, `defaultProposalTypes`)
- Test: `policy.test.ts`, `commit-rejected-payload.test.ts`, `groupcontext-extension.test.ts`,
  `lifecycle-pipeline.test.ts`, `stale-leaf-replacement.test.ts`, `standalone-proposal.test.ts`, plus
  the consumers

**Interfaces:**
- Produces the `IncomingProposal`, `IncomingChange` and `CommitPolicy` types exactly as spec §3,
  exported. `committer` is `null` where ts-mls gives no commit sender.
- `CommitRejectedError.proposals: Array<IncomingProposal>`.
- `defaultCommitPolicy(params: { incoming: IncomingChange; context: CommitPolicyContext }): 'accept' | 'reject'`.
  It stays an evaluator with today's decisions, so a caller policy can call it as today.
- `GroupOptions.commitPolicy?: CommitPolicy`, and the same per call.
- Internal, in `engine/incoming.ts`:
  - `incomingFacts(state: ClientState, change: unknown): IncomingFacts`. It carries full leaf facts for
    Add and inline Update, the predecessor leaf for Update, and the candidate `TreeView`.
  - `toIncomingChange(facts: IncomingFacts): IncomingChange`
- The mandatory credential and lifecycle gates read `IncomingFacts`. They never see `IncomingChange`.

- [ ] **Step 1: Write the failing tests:**
  - `policy receives a kumiai IncomingChange`: commit an Add plus a Remove. The callback sees
    `{ kind: 'commit', committer: { kind: 'member', leafIndex: 0 }, proposals: [{ kind: 'add', identity, sender }, { kind: 'remove', removed: 2, sender }] }`.
  - `an inline Update projects its leaf and identity`: `{ kind: 'update', leafIndex, identity, sender }`.
  - `a standalone proposal projects as kind proposal`: `{ kind: 'proposal', proposal }`.
  - `a commit without a sender reports a null committer`: for example an external commit.
  - `a rejected commit reports kumiai proposals and leaves state unchanged`: `err.proposals[0].kind === 'add'`,
    and the epoch and `serializeGroupState` bytes match the pre-commit ones.
  - `the gates decide before the caller policy`: a caller policy returning `'accept'` cannot admit a
    credential the gate rejects. Move the existing cases over.
  - `self-removal detection`: a `{ kind: 'remove' }` whose `removed` equals `sender.leafIndex`.
- [ ] **Step 2: Implement.** Migrate the call sites and tests. Kubun's `'remove' in proposal` pattern
  becomes `proposal.kind === 'remove'`. Note it for the Task 18 brief.
- [ ] **Step 3: Run the gate.** Expected: green.
- [ ] **Step 4: Commit** with the message `feat(mls)!: commit policy over a kumiai IncomingChange`.

### Task 9: Credentials, authentication and retention (§3)

**Files:**
- Move: `authentication.ts` into `engine/`. `createDIDAuthenticationService` and
  `DIDAuthenticationDependencies` become internal, as spec §3 requires. No `packages/*/src` outside
  `mls` uses them (grep, 4 December 2026). Kubun's only use is `own-agents-handoff.ts:358-366`.
- Modify: `credential.ts` (`didFromCredential`, `validateMemberCredential`), `group-credential.ts`
  (`makeMLSCredential`), `group-context.ts` (`KUMIAI_KEY_RETENTION_CONFIG` and its mapping), `index.ts`
- Test: `authentication.test.ts`, `authentication-bound.test.ts`, `credential.test.ts`,
  `kubun-helpers.test.ts`, `fixtures/authentication.ts`, `fixtures/leaf-capability.ts`, plus the
  consumers

**Interfaces:**
- Produces (exported):
  - `KUMIAI_KEY_RETENTION_CONFIG: Readonly<{ retainGenerations: number; retainEpochs: number; maxForwardSteps: number }>`,
    the spec's names, with the values unchanged (256, 1, 512). `group-context.ts` maps them onto the
    engine's retention config.
  - `makeMLSCredential(params): Uint8Array` (identity bytes).
  - `didFromCredential(identity: Uint8Array): string`.
  - `type ValidateMemberCredentialParams = { identity: Uint8Array; signaturePublicKey: Uint8Array; crypto?: KokuinCryptoProvider; yield?: boolean; deviceDenySet?: () => ReadonlySet<string>; leafLifetime?: () => number | undefined; trustedGrantLifetime?: () => number | undefined }`.
    These are exactly the dependencies Kubun's call passes today. The type is declared on its own, not
    derived from the internal dependency type.
  - `validateMemberCredential(params: ValidateMemberCredentialParams): Promise<boolean>`. It makes the
    same decision as today's `createDIDAuthenticationService(...).validateCredential` on a basic
    credential (`credentialType: 1`) carrying `identity`.

- [ ] **Step 1: Write the failing tests:**
  - `validateMemberCredential matches the engine authentication service`: a valid identity, a wrong
    key, a denied issuer and a lapsed leaf lifetime. Both return the same boolean.
  - `a LeafBindingError yields false`, as `validateCredential` does today.
  - `retention config uses kumiai names`: `{ retainGenerations: 256, retainEpochs: 1, maxForwardSteps: 512 }`,
    and a group decrypts a frame 512 generations ahead but not 513.
- [ ] **Step 2: Implement.** Migrate. Then `grep -n "ts-mls" packages/mls/src/credential.ts packages/mls/src/group-credential.ts`
  returns nothing.
- [ ] **Step 3: Run the gate.** Expected: green.
- [ ] **Step 4: Commit** with the message `feat(mls)!: kumiai-owned credential identity and retention config`.

### Task 10: mls-rpc tests off engine state (§7)

**Files:**
- Modify: every `packages/mls-rpc/test/**` file with S, C, D, R or K sites (17 files in the inventory),
  including `fixtures/real-group.ts`, `fixtures/transactional-access.ts`,
  `ports-conformance*.test.ts`, `commit-cas-generation.test.ts`, `recovery-holder-evidence.test.ts`
- Move: `RT/sender-data-oracle.test.ts` and `RT/fixtures/sender-data-oracle.ts` into `packages/mls/test`.
  It tests an engine-level property.

**Interfaces:**
- Consumes: `members()`, `extensions()`, `ownLeafIndex`, `senderGeneration()`, `receiveGenerations()`,
  `pendingProposals()`, `serializeGroupState`, `restoreGroupState`, `clone()`.
- Rules (spec §7):
  - A snapshot or copy uses `serializeGroupState`, `restoreGroupState` or `clone()`.
  - A forged frame comes from an independent ts-mls peer, admitted through a key package as a real
    member, that forges as itself.
  - Live state comes from a supported lifecycle operation, for example renewal for
    `recovery-holder-evidence.test.ts:293-298`. Where no operation fits, use an owned fake of the port
    under test.

- [ ] **Step 1:** Record the per-file test counts. Migrate each file. Keep each scenario: the
  authenticated sender, the claimed sender and the target leaf stay as before.
- [ ] **Step 2:** Run `grep -rnE "\.state\b|\.context\b|ClientState|(en|de)codeClientState|restoreGroup\(" packages/mls-rpc/test`.
  Expected: no hit on a `GroupHandle`.
- [ ] **Step 3: Run the gate and both contract suites.** Expected: green, and the counts match.
- [ ] **Step 4: Commit** with the message `test(mls-rpc): drive the suites through the public group API`.

### Task 11: mls-hub, hub-client and integration tests off engine state (§7)

**Files:**
- Modify: every file with S, C, D or R sites in `packages/mls-hub/test`, `packages/hub-client/test` and
  `tests/integration` (about 20 files), including `IT/fixtures/history-probe.ts`,
  `IT/fixtures/history-frames.ts` and `IT/app-lane-e2e.ts`

**Interfaces:** the same as Task 10.

- [ ] **Step 1:** Record the per-file test counts. Migrate each file under the Task 10 rules.
- [ ] **Step 2:** Run the Task 10 grep over these three directories. Expected: no hit on a `GroupHandle`.
- [ ] **Step 3: Run the gate.** Expected: green, and the counts match.
- [ ] **Step 4: Commit** with the message `test: drive hub and integration suites through the public group API`.

### Task 12: Engine module - send path (§1)

**Files:**
- Create: `engine/send.ts`
- Modify: `group-handle.ts`

**Interfaces:**
- Produces, in `engine/send.ts`, over the ts-mls types (Task 16 swaps them to the brands):
  - `encryptApplication(params: { state: ClientState; context: MlsContext; plaintext: Uint8Array; authenticatedData: Uint8Array }): Promise<{ state: ClientState; message: Uint8Array }>`
  - `advanceSenderGeneration(params: { state: ClientState; context: MlsContext; to: number }): Promise<ClientState>`
  - `reserveHandshake(params: { state: ClientState; context: MlsContext }): Promise<ReservationTransition>`.
    It keeps today's work (`group-handle.ts:1645,1660-1679`): it reads the context retention settings, and it
    awaits `createProposal` for an underived leaf or `advanceSendingRatchet`.
  - `type ReservationTransition = { prior: ClientState; next: ClientState; reservation: HandshakeReservation; onPersisted(): void; onPersistFailed(): void }`.
    `onPersistFailed` wipes the fresh secrets of `next`; `onPersisted` wipes the consumed secrets of
    `prior`. This keeps the cleanup at `group-handle.ts:1686-1693`.
  - `consumeHandshake(params: { state: ClientState; context: MlsContext }): Promise<ClientState>`
  - `checkCanSendApplicationMessages(state: ClientState): void`
  - `exportSecret(params: { state: ClientState; context: MlsContext; label: string; exporterContext: Uint8Array; length: number }): Promise<Uint8Array>`
  - `zeroFreshSecrets(prior: ClientState, next: ClientState): void`, the helper at `:256-275`, moved
    with its prior-and-next distinction
- `GroupHandle` keeps its persistence and rollback logic. The engine functions are pure state
  transitions. The persist-failure semantics stay in `GroupHandle`: a reservation is rolled back when
  its persist fails (`group-handle.ts:1681,1689`), and consumed evidence stays in memory when its
  persist fails (`:1713-1715`).

- [ ] **Step 1:** Move the code. Do not change logic.
- [ ] **Step 2:** Run these unchanged as the regression set: `advance-sender-generation.test.ts`,
  `app-message.test.ts`, `exporter.test.ts`, `group-clone.test.ts`, `persist-boundary.test.ts`.
  Expected: green.
- [ ] **Step 3: Run the gate.** Expected: green, with the test count unchanged.
- [ ] **Step 4: Commit** with the message `refactor(mls): move the send path into the engine module`.

### Task 13: Engine module - receive path (§1)

**Files:**
- Create: `engine/receive.ts`
- Move: `sender-data.ts` into `engine/`
- Modify: `group-handle.ts`. After this task it has no `ts-mls` import.

**Interfaces:**
- Produces, in `engine/receive.ts`, over the ts-mls types:
  - `decodeFrame(bytes: Uint8Array): EngineFrame | undefined`. `EngineFrame` is an engine-internal type
    alias for the decoded message.
  - `readCommitHeader(frame: EngineFrame): CommitHeader | undefined`
  - `prejudge(params: { state: ClientState; context: MlsContext; frame: EngineFrame }): Promise<IncomingFacts>`
  - `processFrame(params: { state: ClientState; context: MlsContext; frame: EngineFrame; decide: (facts: IncomingFacts) => Promise<'accept' | 'reject'> }): Promise<{ state: ClientState; result: ProcessedFrame }>`
  - `decryptStaged(...)` and `externalCommitAuthenticates(...)` keep their current parameters, moved.
  - `createSelfRemovalProposal(state: ClientState, context: MlsContext): Promise<Uint8Array>`
- The builder may rename these where the moved code already has a name. The report lists each.

- [ ] **Step 1:** Move the code. Do not change logic. Keep the two-pass prejudge order and the AAD
  check before `mlsProcessMessage` (it must run before the ratchet advances).
- [ ] **Step 2:** Run these unchanged as the regression set: `receive-prejudge.test.ts`,
  `read-message-aad.test.ts`, `decrypt-staged.test.ts`, `external-rejoin.test.ts`,
  `self-removal.test.ts`, `sender-data-oracle.test.ts`. Expected: green.
- [ ] **Step 3:** Run `grep -n "ts-mls" packages/mls/src/group-handle.ts`. Expected: no output.
- [ ] **Step 4: Run the gate.** Expected: green, with the test count unchanged.
- [ ] **Step 5: Commit** with the message `refactor(mls): move the receive path into the engine module`.

### Task 14: Engine module - commit and lifecycle (§1)

**Files:**
- Modify (each ends with no `ts-mls` import): `group-commit.ts`, `group-lifecycle.ts`, `lifecycle.ts`,
  `lifecycle-proof.ts`, `stale-leaf.ts`, `history.ts`, `group-membership.ts`
- Create: `engine/commit.ts` and further `engine/*.ts` as needed

**Interfaces:**
- Produces, in `engine/commit.ts`:
  `createEngineCommit(params: { state: ClientState; context: MlsContext; proposals: Array<EngineProposal>; extensions?: Array<GroupExtension>; ratchetTreeExtension: boolean; authenticatedData: Uint8Array }): Promise<{ state: ClientState; commit: Uint8Array; welcome?: Uint8Array }>`.
  `EngineProposal` is engine-internal.
- Moved hard reaches keep their behaviour: the W7 renewal commit on the patched tree, the W6 history
  patch and the RI5 `proposedTree` preview.

- [ ] **Step 1:** Move the code. Do not change logic.
- [ ] **Step 2:** Run these unchanged as the regression set: `group-lifecycle.test.ts`,
  `lifecycle-pipeline.test.ts`, `lifecycle-proof.test.ts`, `stale-leaf-replacement.test.ts`,
  `history-size.test.ts`, `member-removal.test.ts`, `controller-log-entries.test.ts`. Expected: green.
- [ ] **Step 3: Run the gate.** Expected: green, with the test count unchanged.
- [ ] **Step 4: Commit** with the message `refactor(mls): move commit and lifecycle into the engine module`.

### Task 15: Engine module - create, join and recovery (§1)

**Files:**
- Modify (each ends with no `ts-mls` import): `group-create.ts`, `group-welcome.ts`, `group-device.ts`,
  `group-info.ts`, `group-context.ts`, `recovery.ts`, `head.ts`, `anchor.ts`, `types.ts`, `index.ts` (no
  ts-mls re-export left)
- Create: `engine/join.ts` and further `engine/*.ts` as needed
- Modify: `group-handle.ts` (add the internal factory)

**Interfaces:**
- Produces, in `group-handle.ts`, not exported from the barrel:
  `createGroupHandle(params: InternalHandleParams): Promise<GroupHandle>`. It is asynchronous and runs
  today's folding, binding and admission checks. `InternalHandleParams` carries what
  `GroupHandleParams` carries today.
- Every `src` call of `GroupHandle.create` moves to `createGroupHandle` (`group-create.ts:207,233`,
  `group-welcome.ts:124,373,415`, `group-handle.ts:2571`). `GroupHandle.create` stays as a delegate
  until Task 16.
- Every `src` read of `group.state` or `group.context` outside `group-handle.ts` moves to an engine
  function or a public accessor.

- [ ] **Step 1:** Move the code. Do not change logic.
- [ ] **Step 2:** Run `grep -rln "ts-mls" packages/*/src | grep -v '/src/engine/'`. Expected: only
  `packages/mls/src/codec.ts` and `secret-tree.ts`, the public wrappers Task 16 removes.
- [ ] **Step 3:** Run `grep -rnE "\.state\b|\.context\b|GroupHandle\.create\(" packages/mls/src --include='*.ts' | grep -v '/engine/'`.
  Expected: hits only inside `group-handle.ts` (the getters and the delegate).
- [ ] **Step 4: Run the gate.** Expected: green, with the test count unchanged.
- [ ] **Step 5: Commit** with the message `refactor(mls): move create, join and recovery into the engine module`.

### Task 16: Engine state leaves the public API (§3 State and restore, §4 reservation)

**Files:**
- Modify:
  - `group-handle.ts`: remove the getters `state` and `context`, the static `create`, and the
    `MlsFramedMessage` overload of `processMessage`. Hold `#checkpoint: EngineCheckpoint` and
    `#context: EngineContext`.
  - `engine/state.ts`: add the brands (see Engine types).
  - `engine/codec.ts`: `encodeEnvelope(checkpoint: EngineCheckpoint)` and
    `decodeEnvelope(bytes): EngineCheckpoint | undefined`.
  - `group-create.ts`: remove `restoreGroup` and `RestoreGroupParams`.
  - `group-state.ts`: remove `DeserializedGroupState.state`.
  - Move `src/codec.ts` and `src/secret-tree.ts` into `engine/`, or delete them where nothing needs
    them.
  - `group.ts`: it re-exports `restoreGroup` and `RestoreGroupParams` at `:13`. Remove them there,
    and `GroupHandleParams` if it re-exports it.
  - `index.ts`: remove `ClientState`, `encodeClientState`, `decodeClientState`, `sanitizeRatchetTree`,
    `mergeReceiveSecretTree`, `MergeReceiveSecretTreeParams`, `restoreGroup`, `RestoreGroupParams`,
    `GroupHandleParams`.
  - Every `engine/*.ts` signature from Tasks 4-15 changes from `ClientState` and `MlsContext` to
    `EngineState` and `EngineContext`.
- Modify: `test/fixtures/engine.ts`.
  - `engineState` and `engineContext` read through an owner seam in `engine/handle-internals.ts`
    (`handleInternals(handle): { checkpoint(): EngineCheckpoint; context(): EngineContext }`, a
    module-scoped `WeakMap` filled by the constructor). The fixture casts to the ts-mls types.
  - `restoreFromState` and `constructFromEngine` call `createGroupHandle`, passing `reservation`
    through.
  - `encodeEngine`, `decodeEngine` and `engineCheckpoint` keep their Task 3 signatures. Only their
    bodies change: the reservation now lives in the checkpoint, not on the state object. So their
    callers do not change.
- Test: `codec.test.ts` calls `encodeEnvelope` and `decodeEnvelope` directly. Migrate it to the
  checkpoint signatures in this task.
- Test: fix the five pre-decoded `processMessage` calls (`external-rejoin.test.ts:260,389,682,683`,
  `lifecycle-pipeline.test.ts:496`) by encoding the frame first.

**Interfaces:**
- Produces: `processMessage(params: { message: Uint8Array; ... })`.
- `restoreGroupState(serialized: SerializedGroupState, options)` is the only public restore.
- The reservation leaves the ts-mls object, as spec §4 requires. Every path carries
  `EngineCheckpoint.reservation` explicitly:
  - restore (`decodeEnvelope`), serialize and clone (`encodeEnvelope`);
  - merge (`mergeReceiveState` reads both checkpoints and writes the merged reservation);
  - reserve and consume (the Task 12 functions take and return the reservation, and keep the
    `onPersisted` and `onPersistFailed` cleanup);
  - epoch transition (a commit drops a reservation from an earlier epoch, as today).

- [ ] **Step 1: Write the failing tests:**
  - `GroupHandle exposes no engine state` (`test/public-surface.test.ts`): `'state' in GroupHandle.prototype`,
    `'context' in GroupHandle.prototype` and `'create' in GroupHandle` are all false. The keys of
    `await import('../src/index.js')` contain none of the removed names.
  - `the ts-mls state object carries no reservation`: after a reserve, `engineState(handle)` has no
    `handshakeReservation` key.
  - `a reserve whose persist fails leaves no reservation`, and
    `a consume whose persist fails keeps the consumed evidence`. Extend the existing failure-injection
    cases if they already cover these.
- [ ] **Step 2: Implement** the removals and the reservation move.
- [ ] **Step 3:** Run the Task 2 clone and merge tests unchanged. Expected: green.
- [ ] **Step 4: Run the gate.** Expected: green.
- [ ] **Step 5: Commit** with the message `feat(mls)!: engine state leaves the public API`.

### Task 17: Enforce the engine boundary with Biome (§1)

**Files:**
- Modify: `biome.json`. This is the user-approved exception to the no-lint-config-changes convention.
  The rule is verified on Biome 2.6.4 and catches `import type`.

```json
"overrides": [
  { "includes": ["packages/*/src/**"],
    "linter": { "rules": { "style": { "noRestrictedImports": { "level": "error",
      "options": { "paths": { "ts-mls": "Only packages/mls/src/engine may import ts-mls." } } } } } } },
  { "includes": ["packages/mls/src/engine/**"],
    "linter": { "rules": { "style": { "noRestrictedImports": "off" } } } }
]
```

- [ ] **Step 1:** Add the override. Run `rtk proxy pnpm exec biome lint --max-diagnostics=200 packages`.
  Expected: no `noRestrictedImports` diagnostic, and no exemption outside `packages/mls/src/engine/**`.
- [ ] **Step 2:** Mutation check:
  - Add `import type { ClientState } from 'ts-mls'` to `packages/mls/src/group-handle.ts`.
  - Run `rtk proxy pnpm run lint`. Expected: it fails with `noRestrictedImports`.
  - Revert the line.
- [ ] **Step 3: Run the gate and `rtk proxy pnpm run lint`.** Expected: green.
- [ ] **Step 4: Commit** with the message `build: confine ts-mls imports to the mls engine module`.

### Task 18: Leak verification, change intent and Kubun brief

**Files:**
- Create: the change intent with `pnpm change` (see `kigu:releasing`). Name `@kumiai/mls` plus every
  package whose public types changed (`mls-rpc` and `mls-hub` at least). Do not hand-write it.
- Create: `docs/agents/plans/next/2026-12-04-engine-boundary-slice-2-kubun.md` (the Kubun adoption brief)

- [ ] **Step 1: Leak grep.** Rebuild with `turbo run build:types --force`, then run
  `grep -rlE "ts-mls" packages/*/lib --include='*.d.ts' | grep -v '/lib/engine/'`. Expected: no output.
  Then run `grep -rn "engine/" packages/mls/lib/*.d.ts`. Check that each hit names a kumiai-owned type
  only.
- [ ] **Step 2: Write the Kubun brief.** It contains:
  - the removed API, mapped to its replacement;
  - the codec v4 cut: a v3 row raises `UnsupportedStateVersionError`, so drop and recover;
  - `KeyPackageBundle` as bytes and `readKeyPackageInfo` (Kubun src: `context/join.ts`,
    `invite-payload.ts`, `join-request-identity.ts`, `manager.ts`, `own-agents.ts`);
  - the hard cut of the invite payload's ratchet tree (`manager.ts:1060,1096,1427`,
    `context/group.ts:1169,1254`, `join.ts:129`);
  - the commit-policy `kind` switch (`group-mls.ts`, `group-peer-manager.ts`);
  - `validateMemberCredential` at `own-agents-handoff.ts:358`;
  - the renamed retention keys (the comment at `ratchet-window-recovery.ts:7`);
  - the 9 Kubun test files that import ts-mls, moving to independent peers.

  Kubun file:line references come from the "Kumiai milestone sync" session's 4 December 2026 report.
  Mark them "verify before editing".
- [ ] **Step 3: Commit** with the message `docs: Slice 2 change intent and Kubun adoption brief`.
