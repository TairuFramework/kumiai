# Spec H PR 1 - Hub Chain Primitives Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the epoch-key chain primitives that Spec H's hub authorization is built on: key
derivations, identifiers, signed statement codecs, the new anchor fields, and the rpc port members
that expose epoch-key signing. The peer does not use any of it yet.

**Architecture:** A new package, `@kumiai/hub-chain`, holds the pure chain layer: identifiers,
Ed25519 key derivation, and one strict binary codec for all seven statements and the signed
container, with sign, verify and digests. It depends only on `@noble/*`, `@sozai/bytes` and
`@sozai/codec`, so mls, mls-rpc, rpc, rpc-conformance, and later hub-protocol and hub-server, can
all import it without mls and hub-protocol depending on each other. `@kumiai/mls` gains the `hubGenesis` / `hubInitialController` anchor
fields, the exporter-seeded epoch key, and the hub-controller GroupContext extension `0xf104` that
holds the current controller key in MLS state (ruling 11): its codec, its append rule in commit
policy, join-time verification, and a `commitHubHandover` primitive. `@kumiai/mls-rpc` signs proofs, delegations and rotations
with that key and never hands the key to rpc. `@kumiai/rpc` gains the port members: `GroupCrypto`
epoch-key signing, `GroupMLS.hubAnchor`, and an optional `PendingCommit.signRotation`.
`@kumiai/rpc-conformance` pins them against every implementation and double. No runtime path in
`createGroupPeer` changes, and groups without hub anchor fields behave as today. Deciding when to
hand over, holding `C` and publishing handover commits stay in the peer integration slice.

**Tech Stack:** TypeScript, pnpm workspaces, turbo, vitest, biome, `@noble/curves` (`ed25519`),
`@noble/hashes` (`sha256`, `hkdf`), `@sozai/bytes`, `@sozai/codec`, ts-mls via `@kumiai/mls`.

**Spec:** `docs/superpowers/specs/2026-12-07-spec-h-hub-authorization-design.md` (Rulings 1-12 are
fixed). This plan covers its slice 1, "Chain primitives". Read the spec's "Keys and statements"
section before any task.

## Global Constraints

- Work only in `/Users/paul/dev/yulsi/kumiai.worktrees/spec-h` (branch
  `feat/spec-h-hub-authorization`). Never scan the home folder.
- Implementers are Codex agents, one task at a time, each followed by a task review. Each task is
  written to be implementable from its own text plus the files it names.
- **Precondition (once, before Task 1):** the worktree has no `node_modules`. Run `pnpm install`,
  then `pnpm run build`, from the worktree root.
- pnpm only. Never edit `lib/`. Internal deps are `"workspace:^"`. Cross-repo deps go through the
  catalog as `"catalog:"`.
- Changing a port means both contract suites run against real implementations AND doubles,
  including both mls-rpc crypto paths (the registry fast path `createRegistryGroupCrypto` and
  `createGroupCrypto`; see `docs/agents/architecture.md`). Doubles may be stricter than their port,
  never more permissive.
- No `/testing` subpath exports. Doubles live in `@kumiai/mls-rpc-testing`, `@kumiai/rpc-testing` or
  package-local `test/fixtures/`. No internal-access hacks (no `Reflect`, `defineProperty`, `Proxy`,
  deep imports into `src/` of another package), no module mocking (`vi.mock`).
- Prefer `@sozai/*` utilities (`concatBytes`, `equalBytes` from `@sozai/bytes`; `toB64U`,
  `fromB64U`, `fromUTF`, `toUTF` from `@sozai/codec`) over ad-hoc helpers.
- New code has no comments. `type`, never `interface`. `Array<T>`, never `T[]`. `#private` fields.
  A single params object for 3+ parameters. Capitalised `ID`, `DID`, `HTTP` in identifiers.
- No plan labels ("PR 1", "Spec H", "Task 3") in code, test names or commit messages.
- Prose in docs and commit messages: a single spaced hyphen ` - `, never an em dash.
- Signature scheme is Ed25519 everywhere, and every statement carries an algorithm byte (ruling 8).
  Verification is strict: `ed25519.verify(sig, msg, key, { zip215: false })`.
- Strings fixed by the spec, verbatim:
  - exporter label `kumiai/hub-epoch-key/v1`, length 32, empty context
  - `chainID = SHA-256("kumiai/hub-chain/v1" || G_pub)`
  - bound topic `SHA-256("kumiai/hub-topic/v1" || chainID || tag)`
  - node `SHA-256("kumiai/hub-node/v1" || chainID || childPub)`
  - rendezvous key info `kumiai/hub-rendezvous/v1`
- Strings and numbers this plan fixes: statement domain `kumiai/hub-statement/v1`, controller key
  info `kumiai/hub-controller/v1`, hub-controller extension type `0xf104`.
- Package edges (user ruling): `@kumiai/mls` never depends on `@kumiai/hub-protocol`, and
  hub-protocol never depends on mls. Both sides share `@kumiai/hub-chain`, which has no `@kumiai/*`
  and no `@enkaku/*` dependency. Every consumer takes it as `"workspace:^"`.
- **Gates per task:** `rtk proxy pnpm exec turbo run test:types test:unit --filter=<each touched
  package> --force`, and the summary must show `0 cached`. Vitest strips types, so a green vitest
  run alone proves nothing: always run `test:types` in the same step. Lint with
  `rtk proxy pnpm run lint` BEFORE `git add` (it runs `biome check --write`). Task 1 creates
  `@kumiai/hub-chain`, so every later filter can name it.
- **Every commit is a heavy run.** `.githooks/pre-commit` runs repo-wide `pnpm run test:types`.
  Ask the controller for a heavy-run slot before each commit, and report when done. Never
  `--no-verify`. So every commit must leave the whole repo type-correct: a task that adds a required
  port member migrates every implementation, double and test literal in the same commit.
- Before final: repo-wide `rtk proxy pnpm exec turbo run test:types test:unit --force` and
  `rtk proxy pnpm exec vitest run --root tests/integration`, under the heavy-run protocol (the
  controller coordinates).
- Kumiai is in dev mode until 0.14: breaking changes are allowed. The last task records a changeset
  intent.
- The recovery path (delegate key `J`, `PendingRecovery` target key and `signRotation`, the
  `RecoveryJournal` fields) is NOT in this plan. It depends on the unmerged `RecoveryJournal` port
  and lands in PR 3. No task here needs that port.

## Review Focus

1. **A malformed hub key in an anchor** (wrong length, padded base64url, non-canonical Ed25519
   encoding, `hubInitialController` without `hubGenesis`, or any of these on a future-version anchor). A
   user expects the group to be refused, never created or joined with the key silently dropped.
   Test: Task 3, `decodeGroupAnchor refuses malformed hub keys, on any version`.
2. **The reserved epoch-key label reached through a side door.** `createGroupCrypto({ entryLabel })`
   or `deriveEntryKey({ label })` set to `kumiai/hub-epoch-key/v1` would turn the epoch-key seed into
   a seal key, and the registry fast path checks labels separately. Expected: all of them refuse.
   Test: Task 5, `every path refuses the hub epoch-key label`.
3. **Signing a rotation twice, or after acceptance.** Crash replay resends stored bytes, so two
   calls before acceptance must give byte-identical output. A call after `onAccepted` must refuse,
   since the parent key is no longer current. Tests: Task 5, `signRotation is deterministic and
   refused once closed`; Task 8, `signRotation is refused after acceptance`.
4. **Statement bytes with more than one encoding.** Trailing bytes, truncation, an unknown algorithm
   or kind byte, a presence byte other than 0 or 1, invalid UTF-8. Each must be refused so one
   statement has exactly one byte form, which accepted-operation replay compares byte for byte. The
   converse also holds: a valid string with a leading U+FEFF must decode and re-encode to the same
   bytes, which a default `TextDecoder` breaks by stripping the BOM.
   Tests: Task 2, `decode refuses every non-canonical byte form`, `a leading BOM survives decode`.
5. **A non-canonical or small-order public key** in a statement field or as the verifying key. Node
   IDs hash key bytes, so two encodings of one point would give two nodes, and a small-order key
   admits forged signatures. Expected: refused at encode, decode and verify.
   Test: Task 2, `keys must be canonical and not of small order`.
6. **A commit that rewrites the controller instead of appending to it.** A member could commit a
   hub-controller extension that drops entries, reorders them, appends two, appends one signed by a
   key other than the current head, or reuses a handover from another epoch. Every receiving member
   must refuse it, and a joiner must refuse a GroupInfo whose chain does not verify from `C_0`.
   Tests: Task 4A, `members refuse every hub-controller change but one valid append`,
   `a receiving member refuses a bad handover the sender gate would have stopped` and
   `a joiner reads the current key and refuses a chain that does not verify`.
7. **A non-admin changes the controller.** Controlled groups never reach `defaultCommitPolicy`,
   and device-entry-only commits skip its admin check, so the lifecycle gate must enforce it, on
   receive as well as send. Test: Task 4A,
   `a non-admin cannot change the hub controller, on send or receive`.
8. **The first handover is blocked by capabilities.** Creators and external joiners build their
   leaf capabilities on a different route from Add key packages. Test: Task 4A,
   `the creator and an external joiner can hand over right away`.

---

## File Structure

| File | Responsibility |
| --- | --- |
| `packages/hub-chain/package.json`, `tsconfig.json`, `tsconfig.test.json`, `README.md` (create) | New package scaffold, copied from `packages/hub-protocol` |
| `packages/hub-chain/src/chain.ts` (create) | Chain identifiers and Ed25519 key derivations, no statements |
| `packages/hub-chain/src/hub-statement.ts` (create) | The seven statements and the signed container: types, strict codec, sign, verify, digest |
| `packages/hub-chain/src/index.ts` (create) | Export both |
| `packages/mls/src/anchor.ts` (modify) | `hubGenesis` / `hubInitialController` fields, decoder rules, `readHubAnchorKeys` |
| `packages/mls/src/group-create.ts` (modify) | `hub` creation option written into the anchor |
| `packages/mls/src/hub-epoch-key.ts` (create) | `HUB_EPOCH_KEY_LABEL`, `deriveHubEpochKey` |
| `packages/mls/src/hub-controller.ts` (create) | Hub-controller extension codec, chain verification, append rule, current-key read |
| `packages/mls/src/policy.ts`, `group-handle.ts`, `group-commit.ts`, `lifecycle.ts`, join paths (modify) | Append rule in commit policy, `commitHubHandover`, join-time check |
| `packages/mls-rpc/src/hub-signing.ts` (create) | Label refusal, epoch-key read, proof and delegation signing, rotation signer |
| `packages/mls-rpc/src/crypto.ts`, `registry-crypto.ts` (modify) | Wire label refusal and the new `GroupCrypto` members |
| `packages/mls-rpc/src/mls.ts` (modify) | `GroupMLS.hubAnchor` |
| `packages/mls-rpc/src/commit-builders.ts`, `revoke.ts` (modify) | Attach `signRotation` to every `PendingCommit` |
| `packages/rpc/src/crypto.ts`, `commit.ts`, `host-boundary.ts`, `index.ts` (modify) | Port types and host member maps |
| `packages/rpc-conformance/src/group-crypto.ts`, `group-mls.ts` (modify) | New contract cases and harness hooks |
| `packages/rpc/test/fixtures/fake-crypto.ts`, `memory-group-mls.ts` (modify) | Doubles |
| `packages/mls-rpc-testing/src/real-group.ts`, `packages/mls-rpc/test/fixtures/registry-world.ts` (modify) | Harness support for hub-anchored groups |

`hub-chain` is the codec's home because the hub side and the MLS side both need it and must not
depend on each other. `mls` imports it to verify handovers in the hub-controller extension; it
derives the epoch key with `@noble/curves` directly, and mls-rpc does the statement signing.
hub-protocol does not import hub-chain in this plan; the hub enforcement slice adds that edge when
its wire schemas need the types.

---

### Task 1: Create `@kumiai/hub-chain` with chain identifiers and key derivations

**Files:**
- Create: `packages/hub-chain/package.json`, `packages/hub-chain/tsconfig.json`,
  `packages/hub-chain/tsconfig.test.json`, `packages/hub-chain/README.md`,
  `packages/hub-chain/src/index.ts`, `packages/hub-chain/src/chain.ts`
- Test: `packages/hub-chain/test/chain.test.ts`

Scaffold, copied field for field from `packages/hub-protocol` (the closest small, published,
leaf-dependency package):
- `package.json`: same keys in the same order as `packages/hub-protocol/package.json`. Change
  `name` to `@kumiai/hub-chain`, `description` to `Hub chain identifiers, key derivations and
  signed statements for Kumiai groups`, `keywords` to `["hub", "chain", "ed25519", "mls"]`,
  `repository.directory` to `packages/hub-chain`, and `version` to `0.13.0` (the current band, so
  `pnpm run check:versions` passes; `scripts/check-versions.mjs` skips only private packages).
  `scripts`, `exports`, `main`, `types`, `files`, `sideEffects`, `type`, `license` and
  `publishConfig` stay identical. `dependencies`: `@noble/curves`, `@noble/hashes`,
  `@sozai/bytes`, `@sozai/codec`, all `"catalog:"`; no `@kumiai/*`, no `@enkaku/*`.
  `devDependencies`: `vitest` as `"catalog:"`.
- `tsconfig.json` and `tsconfig.test.json`: byte-identical copies of hub-protocol's.
- No `CHANGELOG.md`: the package has never been published, so the first-publish fixup adds it at
  release time (Task 9).
- `README.md`: the hub-protocol README's shape - a title, one paragraph on what the package is,
  and an `## Exports` list. Document the surface, not the history.
- `pnpm install` from the root so the workspace links it; turbo and the lint script pick it up from
  `packages/*` with no config change.

**Interfaces:**
- Consumes: nothing new.
- Produces (all exported from `@kumiai/hub-chain`):
  - `type HubKeyPair = { publicKey: Uint8Array; secretKey: Uint8Array }` (32-byte Ed25519 seed as
    `secretKey`)
  - `hubKeyPairFromSeed(seed: Uint8Array): HubKeyPair`
  - `deriveChainID(genesisKey: Uint8Array): Uint8Array`
  - `type DeriveNodeIDParams = { chainID: Uint8Array; publicKey: Uint8Array }`;
    `deriveNodeID(params: DeriveNodeIDParams): Uint8Array`
  - `type DeriveBoundTopicIDParams = { chainID: Uint8Array; tag: string }`;
    `deriveBoundTopicID(params: DeriveBoundTopicIDParams): string`
  - `deriveRendezvousKeyPair(recoverySecret: Uint8Array): HubKeyPair`
  - `type DeriveControllerKeyPairParams = { secret: Uint8Array; genesisKey: Uint8Array }`;
    `deriveControllerKeyPair(params: DeriveControllerKeyPairParams): HubKeyPair`
  - `assertHubPublicKey(key: Uint8Array): void` (throws `TypeError` unless 32 bytes, strictly
    decodable with `ed25519.Point.fromBytes(key, false)`, and not `isSmallOrder()`)

Byte rules (fixed; the vectors below were computed from exactly these):
- `deriveChainID`: `sha256(concatBytes([fromUTF('kumiai/hub-chain/v1'), genesisKey]))`, after
  `assertHubPublicKey(genesisKey)`.
- `deriveNodeID`: `sha256(concatBytes([fromUTF('kumiai/hub-node/v1'), chainID, publicKey]))`;
  `chainID` must be 32 bytes, `publicKey` must pass `assertHubPublicKey`.
- `deriveBoundTopicID`: `tag` must match `/^[A-Za-z0-9_-]{43}$/` and decode with
  `fromB64U(tag)` (strict: it rejects strings with non-zero trailing bits, verified) to 32 bytes;
  the result is
  `toB64U(sha256(concatBytes([fromUTF('kumiai/hub-topic/v1'), chainID, fromB64U(tag)])))`.
- `deriveRendezvousKeyPair`: `recoverySecret.length >= 32`;
  seed `= hkdf(sha256, recoverySecret, undefined, fromUTF('kumiai/hub-rendezvous/v1'), 32)`.
- `deriveControllerKeyPair`: `secret.length >= 32`, `genesisKey` passes `assertHubPublicKey`;
  seed `= hkdf(sha256, secret, genesisKey, fromUTF('kumiai/hub-controller/v1'), 32)`.
- `hubKeyPairFromSeed`: seed must be 32 bytes; `publicKey = ed25519.getPublicKey(seed)`,
  `secretKey` is a copy of the seed.
- Every size or shape violation throws `TypeError`.

- [ ] **Step 1: Write the failing tests**

```ts
import { ed25519 } from '@noble/curves/ed25519.js'
import { describe, expect, test } from 'vitest'

import {
  assertHubPublicKey,
  deriveBoundTopicID,
  deriveChainID,
  deriveControllerKeyPair,
  deriveNodeID,
  deriveRendezvousKeyPair,
  hubKeyPairFromSeed,
} from '../src/index.js'

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')
const filled = (value: number): Uint8Array => new Uint8Array(32).fill(value)
const TAG = 'AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM'
const NON_CANONICAL = Uint8Array.from([0xed, ...new Array(30).fill(0xff), 0x7f])
const SMALL_ORDER = Uint8Array.from([1, ...new Array(31).fill(0)])

describe('chain identifiers', () => {
  test('match the pinned vectors', () => {
    const genesis = hubKeyPairFromSeed(filled(1))
    expect(hex(genesis.publicKey)).toBe('8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c')
    const chainID = deriveChainID(genesis.publicKey)
    expect(hex(chainID)).toBe('54c2b7ccc14704487ba076748e591b0933783a6b92f953ccaab13792a114f097')
    const epochKey = hubKeyPairFromSeed(filled(2))
    expect(hex(epochKey.publicKey)).toBe('8139770ea87d175f56a35466c34c7ecccb8d8a91b4ee37a25df60f5b8fc9b394')
    expect(hex(deriveNodeID({ chainID, publicKey: epochKey.publicKey }))).toBe(
      '0a589f8ad6af99a10011a7b423f7862eade40be9dd15a88f90656b1f707c24fd',
    )
    expect(deriveBoundTopicID({ chainID, tag: TAG })).toBe('LiTQjqTW12dPAFIn-qCKZmdtAsWTVu4hKI6VeJ5-W6c')
    expect(hex(deriveRendezvousKeyPair(filled(4)).publicKey)).toBe(
      '96abad9308a2d61a26dcf5028a66f45206f234e8e19841b232abbcb7f08687b4',
    )
    expect(hex(deriveControllerKeyPair({ secret: filled(5), genesisKey: genesis.publicKey }).publicKey)).toBe(
      '54a600b162a598707032c62d231a95f7b2d3409d72ea17e521c35c4e2a36bc19',
    )
  })

  test('derived pairs sign under their public key', () => {
    const pair = deriveRendezvousKeyPair(filled(4))
    const message = new TextEncoder().encode('m')
    expect(ed25519.verify(ed25519.sign(message, pair.secretKey), message, pair.publicKey)).toBe(true)
  })

  test('refuse malformed inputs', () => {
    const chainID = deriveChainID(hubKeyPairFromSeed(filled(1)).publicKey)
    expect(() => deriveChainID(new Uint8Array(31))).toThrow(TypeError)
    expect(() => deriveNodeID({ chainID: new Uint8Array(31), publicKey: hubKeyPairFromSeed(filled(2)).publicKey })).toThrow(TypeError)
    for (const tag of [`${TAG}=`, TAG.slice(1), `${TAG.slice(0, 42)}+`, `${TAG.slice(0, 42)}N`]) {
      expect(() => deriveBoundTopicID({ chainID, tag })).toThrow(TypeError)
    }
    expect(() => deriveRendezvousKeyPair(new Uint8Array(31))).toThrow(TypeError)
    expect(() => deriveControllerKeyPair({ secret: new Uint8Array(31), genesisKey: hubKeyPairFromSeed(filled(1)).publicKey })).toThrow(TypeError)
    expect(() => hubKeyPairFromSeed(new Uint8Array(33))).toThrow(TypeError)
  })

  test('assertHubPublicKey refuses non-canonical and small-order keys', () => {
    expect(() => assertHubPublicKey(NON_CANONICAL)).toThrow(TypeError)
    expect(() => assertHubPublicKey(SMALL_ORDER)).toThrow(TypeError)
    expect(() => deriveChainID(NON_CANONICAL)).toThrow(TypeError)
    expect(() => assertHubPublicKey(hubKeyPairFromSeed(filled(2)).publicKey)).not.toThrow()
  })
})
```

The `N` tag case has non-zero trailing bits, so strict `fromB64U` refuses it. If biome reflows
these lines, accept its formatting.

- [ ] **Step 2: Run to verify they fail**

Run: `rtk proxy pnpm exec turbo run test:types test:unit --filter=@kumiai/hub-chain --force`
Expected: FAIL, the new exports do not exist (`src/index.ts` starts empty).

- [ ] **Step 3: Implement `packages/hub-chain/src/chain.ts` and export it from `index.ts`**

Use `ed25519` from `@noble/curves/ed25519.js`, `sha256` from `@noble/hashes/sha2.js`, `hkdf` from
`@noble/hashes/hkdf.js`. Put the label strings in module constants. Export every name listed under
Produces.

- [ ] **Step 4: Run to verify they pass**

Run: `rtk proxy pnpm exec turbo run test:types test:unit --filter=@kumiai/hub-chain --force`, then
`rtk proxy pnpm run check:versions`. Expected: PASS, `0 cached`, and
`All 15 publishable packages on band 0.13.` (14 today plus hub-chain).

- [ ] **Step 5: Lint and commit**

Run `rtk proxy pnpm run lint`, request a heavy-run slot from the controller, then:

```bash
git add packages/hub-chain pnpm-lock.yaml
git commit -m "feat(hub-chain): derive hub chain identifiers and keys"
```

---

### Task 2: Signed statement codec

**Files:**
- Create: `packages/hub-chain/src/hub-statement.ts`
- Modify: `packages/hub-chain/src/index.ts`, `packages/hub-chain/README.md`
- Test: `packages/hub-chain/test/hub-statement.test.ts`

**Interfaces:**
- Consumes: Task 1 `assertHubPublicKey`, `hubKeyPairFromSeed`, `deriveChainID`, `deriveNodeID`,
  `deriveBoundTopicID`.
- Produces (exported from `@kumiai/hub-chain`):

```ts
export type HubStatement =
  | { kind: 'genesis'; chainID: Uint8Array; rootEpoch: number; rootKey: Uint8Array; rendezvousKey: Uint8Array; initialControllerKey: Uint8Array | null; commitTag: string; rendezvousTag: string }
  | { kind: 'rotation'; chainID: Uint8Array; parent: Uint8Array; epoch: number; childKey: Uint8Array; committerDID: string; commitTopic: string; expectedHead: string | null; publishID: string; handover: Uint8Array | null }
  | { kind: 'proof'; audience: string; requesterDID: string; chainID: Uint8Array; node: Uint8Array; issuedAt: number }
  | { kind: 'delegation'; chainID: Uint8Array; parent: Uint8Array; delegateKey: Uint8Array; requesterDID: string; notAfter: number; nonce: Uint8Array }
  | { kind: 'rendezvousProof'; audience: string; requesterDID: string; chainID: Uint8Array; issuedAt: number }
  | { kind: 'controllerAdoption'; chainID: Uint8Array; parent: Uint8Array; child: Uint8Array; seq: number }
  | { kind: 'controllerHandover'; chainID: Uint8Array; epoch: number; controllerKey: Uint8Array; index: number }
export type HubStatementKind = HubStatement['kind']
export type SignedHubStatement = { statement: Uint8Array; signature: Uint8Array }
export function encodeSignedHubStatement(signed: SignedHubStatement): Uint8Array
export function decodeSignedHubStatement(bytes: Uint8Array): SignedHubStatement
export function digestSignedHubStatement(signed: SignedHubStatement): Uint8Array
export class HubStatementError extends Error {}
export function encodeHubStatement(statement: HubStatement): Uint8Array
export function decodeHubStatement(bytes: Uint8Array): HubStatement
export type SignHubStatementParams = { statement: HubStatement; secretKey: Uint8Array }
export function signHubStatement(params: SignHubStatementParams): SignedHubStatement
export type VerifyHubStatementParams<TKind extends HubStatementKind> = { signed: SignedHubStatement; publicKey: Uint8Array; kind: TKind }
export function verifyHubStatement<TKind extends HubStatementKind>(params: VerifyHubStatementParams<TKind>): Extract<HubStatement, { kind: TKind }>
```

Encoding (fixed):
- `statement = fromUTF('kumiai/hub-statement/v1') || kind byte || algorithm byte || body`.
  Algorithm byte `0x01` = Ed25519, the only one accepted.
- Kind bytes: genesis 1, rotation 2, proof 3, delegation 4, rendezvousProof 5,
  controllerAdoption 6, controllerHandover 7.
- Field encodings: `key` = 32 raw bytes passing `assertHubPublicKey`; `id` = 32 raw bytes
  (chainID, node IDs, nonce); `topic` = the 32 bytes of a 43-char base64url topic ID (same rule as
  `deriveBoundTopicID`'s `tag`); `u64` = 8-byte big-endian, value a non-negative safe integer;
  `str` = 2-byte big-endian byte length, then UTF-8, at most 1024 bytes, refused if not
  `isWellFormed()` on encode or not valid UTF-8 on decode. Decode with
  `new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })`: without `ignoreBOM` the decoder
  strips a leading U+FEFF (verified), so a string starting with U+FEFF would lose it on decode and
  re-encode to different bytes. Every string field must satisfy `encode(decode(bytes))` byte-equal to `bytes`;
  `opt<T>` = `0x00`, or `0x01` followed by `T`.
- Bodies, in order:
  - genesis: chainID id, rootEpoch u64, rootKey key, rendezvousKey key, initialControllerKey opt<key>,
    commitTag topic, rendezvousTag topic
  - rotation: chainID id, parent id, epoch u64, childKey key, committerDID str, commitTopic topic,
    expectedHead opt<str>, publishID str, handover opt<id>. `handover` is
    `digestSignedHubStatement` of the handover the rotation's commit appends, or absent. `K_p` signs
    it after `publishID` is chosen, which is how a handover is bound to one rotation (spec,
    "Binding a handover to its rotation").
  - proof: audience str, requesterDID str, chainID id, node id, issuedAt u64
  - delegation: chainID id, parent id, delegateKey key, requesterDID str, notAfter u64, nonce id
  - rendezvousProof: audience str, requesterDID str, chainID id, issuedAt u64
  - controllerAdoption: chainID id, parent id, child id, seq u64
  - controllerHandover: chainID id, epoch u64, controllerKey key, index u64. `epoch` is the MLS
    epoch the handover commit is built from (its parent), `controllerKey` is the NEXT key, and
    `index` is its 1-based position in the hub-controller extension. The statement is signed by the
    current key, so the list forms a chain rooted at `initialControllerKey` (Task 4A walks it).
- Signed container (the hub-controller extension entries and the rotation's handover digest use
  it): `encodeSignedHubStatement` = 2-byte big-endian statement length, statement, 64-byte
  signature. `decodeSignedHubStatement` refuses a wrong length, trailing bytes, a statement that
  does not decode, or a signature that is not 64 bytes; it does not verify.
  `digestSignedHubStatement(signed) = sha256(encodeSignedHubStatement(signed))`.
- `decodeHubStatement` refuses any byte form `encodeHubStatement` would not produce, including
  trailing bytes. Every refusal in encode, decode, sign and verify throws `HubStatementError`.
- `verifyHubStatement`: `signature` must be 64 bytes, `publicKey` must pass `assertHubPublicKey`,
  `ed25519.verify(signature, statement, publicKey, { zip215: false })` must be true, then decode,
  then the decoded kind must equal `kind`.
- `signHubStatement` encodes, then `ed25519.sign(statementBytes, secretKey)`.

- [ ] **Step 1: Write the failing tests**

Fixtures at the top of the file:

```ts
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')
const filled = (value: number): Uint8Array => new Uint8Array(32).fill(value)
const TAG = 'AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM'
const BOUND = 'LiTQjqTW12dPAFIn-qCKZmdtAsWTVu4hKI6VeJ5-W6c'
const NON_CANONICAL = Uint8Array.from([0xed, ...new Array(30).fill(0xff), 0x7f])
const SMALL_ORDER = Uint8Array.from([1, ...new Array(31).fill(0)])
const chainID = deriveChainID(hubKeyPairFromSeed(filled(1)).publicKey)
const epochKey = hubKeyPairFromSeed(filled(2))
const node = deriveNodeID({ chainID, publicKey: epochKey.publicKey })
```

`sha256` comes from `@noble/hashes/sha2.js`. Tests, with these exact values:

```ts
test('a proof encodes to the pinned bytes and signs deterministically', () => {
  const proof = { kind: 'proof', audience: 'did:example:hub', requesterDID: 'did:example:alice', chainID, node, issuedAt: 1_700_000_000_000 } as const
  expect(hex(encodeHubStatement(proof))).toBe(
    '6b756d6961692f6875622d73746174656d656e742f76310301000f6469643a6578616d706c653a68756200116469643a6578616d706c653a616c69636554c2b7ccc14704487ba076748e591b0933783a6b92f953ccaab13792a114f0970a589f8ad6af99a10011a7b423f7862eade40be9dd15a88f90656b1f707c24fd0000018bcfe56800',
  )
  const signed = signHubStatement({ statement: proof, secretKey: epochKey.secretKey })
  expect(hex(signed.signature)).toBe(
    '28ee83f865d9a080953a8c0d9c1a06adcae8b4304524ea7ecf2beb89fdf9c43c8a14f7157e2cde04c6c018f9a11ec6266fdcce5764f4dd199b629dce9693030b',
  )
  expect(verifyHubStatement({ signed, publicKey: epochKey.publicKey, kind: 'proof' })).toEqual(proof)
})

const childKey = hubKeyPairFromSeed(filled(6)).publicKey
const rendezvousKey = deriveRendezvousKeyPair(filled(4)).publicKey
const controllerKey = deriveControllerKeyPair({ secret: filled(5), genesisKey: hubKeyPairFromSeed(filled(1)).publicKey }).publicKey
const proof = { kind: 'proof', audience: 'did:example:hub', requesterDID: 'did:example:alice', chainID, node, issuedAt: 1_700_000_000_000 } as const
const rotation = { kind: 'rotation', chainID, parent: node, epoch: 3, childKey, committerDID: 'did:example:alice', commitTopic: BOUND, expectedHead: '41', publishID: 'publish-1', handover: null } as const
const genesis = { kind: 'genesis', chainID, rootEpoch: 0, rootKey: epochKey.publicKey, rendezvousKey, initialControllerKey: null, commitTag: TAG, rendezvousTag: BOUND } as const
const handover = { kind: 'controllerHandover', chainID, epoch: 2, controllerKey: hubKeyPairFromSeed(filled(10)).publicKey, index: 1 } as const
const BOM = String.fromCharCode(0xfeff)
const HANDOVER_DIGEST = '7b0996dffc158cbd30803d1906918c6dc66260c415ca483a6e004c9d2de2dd46'

test.each([
  ['genesis without a controller', genesis, 194, 'c4f4c35084e68d3b9bb6bf27aa6e9f80ec25685c53a96f7a8fa2cf12518cdf36'],
  ['genesis with a controller', { ...genesis, initialControllerKey: controllerKey }, 226, '775af609842016575ea2fdcb9ee2c4404bcad5cfa041e50f1c70f1680549ad40'],
  ['rotation with a head', rotation, 197, '5f415124c462e3a7928efff159514cb882de479ab1c0f0821a9f32c0fd40be48'],
  ['rotation without a head', { ...rotation, expectedHead: null }, 193, 'c976a1644b3f9171cf57e968fab772470950aee26f85f8a4df80b63f16ee7efb'],
  ['rotation carrying a handover', { ...rotation, handover: fromHex(HANDOVER_DIGEST) }, 229, 'eb6db9c3d0316114d78053ab91c14bbaf057fde3ee90f2633ff3737852620d95'],
  ['proof', proof, 133, '9856ebd0e64c9238344eb5e555e61fbc08d31d8ef0922b63b7c33d2f04c08940'],
  ['proof with a leading BOM', { ...proof, audience: `${BOM}did:example:hub` }, 136, '4e29294aca9fb3b4468eabee51ab8011393be8980e69b8a7c99891f9e04249e0'],
  ['delegation', { kind: 'delegation', chainID, parent: node, delegateKey: hubKeyPairFromSeed(filled(8)).publicKey, requesterDID: 'did:example:rejoiner', notAfter: 1_700_000_060_000, nonce: filled(9) }, 183, '46be194672f6bab7b3b272b8b8900ef762bfe179d0a62cabddddcb8b50249e41'],
  ['rendezvous proof', { kind: 'rendezvousProof', audience: 'did:example:hub', requesterDID: 'did:example:alice', chainID, issuedAt: 1_700_000_000_000 }, 101, '5d3080c85ab6430418197407d03fdd48ef19884a88b37948c27781cfa09b41e1'],
  ['controller adoption', { kind: 'controllerAdoption', chainID, parent: node, child: deriveNodeID({ chainID, publicKey: childKey }), seq: 1 }, 129, 'fc5f35d6420438cd6f5d69981dc6a04d4450fad65321ca6949e881ccdd5e4952'],
  ['controller handover', handover, 105, '2d60cc4cc0f2081ca3affd853e81ec9d2d8da8d79ed739b0ecfbe4a197d3e59b'],
] as const)('%s encodes to the pinned digest and round-trips byte for byte', (_, statement, length, digest) => {
  const bytes = encodeHubStatement(statement)
  expect(bytes).toHaveLength(length)
  expect(hex(sha256(bytes))).toBe(digest)
  const decoded = decodeHubStatement(bytes)
  expect(decoded).toEqual(statement)
  expect(encodeHubStatement(decoded)).toEqual(bytes)
  const signed = signHubStatement({ statement, secretKey: epochKey.secretKey })
  expect(verifyHubStatement({ signed, publicKey: epochKey.publicKey, kind: statement.kind })).toEqual(statement)
})

test('a leading BOM survives decode', () => {
  const bytes = encodeHubStatement({ ...proof, audience: `${BOM}did:example:hub` })
  expect(hex(bytes.subarray(25, 30))).toBe('0012efbbbf')
  const decoded = decodeHubStatement(bytes)
  expect(decoded.kind === 'proof' && decoded.audience).toBe(`${BOM}did:example:hub`)
})

test('a signed handover container encodes, digests and decodes to the pinned bytes', () => {
  const signed = signHubStatement({ statement: handover, secretKey: filled(11) })
  expect(hex(hubKeyPairFromSeed(filled(11)).publicKey)).toBe('66be7e332c7a453332bd9d0a7f7db055f5c5ef1a06ada66d98b39fb6810c473a')
  expect(hex(signed.signature)).toBe(
    'cfd31115ed34546eb3ad4fd3abe00d18f71d2b3441fbdb285d156c4dae5fd87c5957d53d2ea4e47aaf8ea030bdc57df5f2e87f682a9edff7d9d4b05982ddd20f',
  )
  const container = encodeSignedHubStatement(signed)
  expect(container).toHaveLength(171)
  expect(hex(digestSignedHubStatement(signed))).toBe(HANDOVER_DIGEST)
  expect(decodeSignedHubStatement(container)).toEqual(signed)
  for (const bad of [container.subarray(0, 170), Uint8Array.from([...container, 0]), Uint8Array.from([0, 104, ...container.subarray(2)])]) {
    expect(() => decodeSignedHubStatement(bad)).toThrow(HubStatementError)
  }
})

test('verification is strict Ed25519, not ZIP-215', () => {
  const statement = encodeHubStatement(proof)
  const nonCanonicalR = fromHex('eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f6bcb242945d014ae15f2354e4a9987e628cf513051f769bf388de54d7ac57805')
  expect(ed25519.verify(nonCanonicalR, statement, epochKey.publicKey, { zip215: true })).toBe(true)
  expect(() => verifyHubStatement({ signed: { statement, signature: nonCanonicalR }, publicKey: epochKey.publicKey, kind: 'proof' })).toThrow(HubStatementError)
  const sPlusL = fromHex('28ee83f865d9a080953a8c0d9c1a06adcae8b4304524ea7ecf2beb89fdf9c43c77e8ec72988ff05c9c5d109c8018a53b6fdcce5764f4dd199b629dce9693031b')
  expect(() => verifyHubStatement({ signed: { statement, signature: sPlusL }, publicKey: epochKey.publicKey, kind: 'proof' })).toThrow(HubStatementError)
})
```

`fromHex = (value: string) => Uint8Array.from(Buffer.from(value, 'hex'))`, defined with the other
fixtures before the table; `ed25519` from `@noble/curves/ed25519.js`. The vectors were computed
independently of the implementation:
- `nonCanonicalR` is `R = ee ff..ff 7f` (the identity point with `y + p`, a non-canonical encoding)
  and `S = k * a mod L`, with `a` the scalar of seed `filled(2)` and `k = SHA-512(R || A || M) mod L`.
  It verifies under ZIP-215 and fails strict decoding, so it shows `zip215: false` is passed.
- `sPlusL` is the pinned proof signature with `S + L`. noble refuses it in both modes (ZIP-215 also
  requires `S < L`), so it pins the range check rather than distinguishing the modes.

Then:
- `decode refuses every non-canonical byte form`: for the encoded proof, each of these throws
  `HubStatementError`: one trailing `0x00`; the last byte removed; kind byte (index 23) set to `0`
  and to `8`; algorithm byte (index 24) set to `2`; and for an encoded rotation with
  `expectedHead: null` and `handover: null`, each of its two presence bytes (the `expectedHead` one
  and the last byte, the `handover` one) set to `2`; and a proof whose `audience` bytes are replaced
  by `0xff 0xfe` with the length prefix adjusted.
- `verify refuses a wrong kind, a flipped bit, a wrong key and a short signature`: the proof
  verified with `kind: 'delegation'`; signature byte 0 xor `1`; statement byte 30 xor `1`; verified
  under `hubKeyPairFromSeed(filled(9)).publicKey`; a 63-byte signature. All throw
  `HubStatementError`.
- `keys must be canonical and not of small order`: encoding a rotation whose `childKey` is
  `NON_CANONICAL`, and one whose `childKey` is `SMALL_ORDER`, throws; a valid rotation's encoded
  bytes with the child key field (offset `25 + 32 + 32 + 8`) overwritten by `NON_CANONICAL` throws
  on decode; `verifyHubStatement` with `publicKey: SMALL_ORDER` and a 64-byte signature whose first
  byte is `1` and rest `0` throws.
- `encode refuses out-of-range values`: `issuedAt: -1`, `issuedAt: 2 ** 53`, `epoch: 1.5`, a
  `commitTopic` of 42 chars, a `publishID` of 1025 ASCII bytes, a `requesterDID` of `'\ud800'`, and a
  `nonce` of 31 bytes. All throw `HubStatementError`.

- [ ] **Step 2: Run to verify they fail**

Run: `rtk proxy pnpm exec turbo run test:types test:unit --filter=@kumiai/hub-chain --force`
Expected: FAIL, the exports do not exist.

- [ ] **Step 3: Implement `packages/hub-chain/src/hub-statement.ts` and export it**

A small writer (array of parts joined with `concatBytes`) and a reader with an offset that throws
`HubStatementError` on overrun, plus one field table per kind, keeps encode and decode symmetric. Use
`DataView.setBigUint64` / `getBigUint64` for `u64`, and check `Number.isSafeInteger` both ways.
Wrap a `TypeError` from `assertHubPublicKey` in `HubStatementError` (with `cause`).

- [ ] **Step 4: Run to verify they pass**

Run: `rtk proxy pnpm exec turbo run test:types test:unit --filter=@kumiai/hub-chain --force`
Expected: PASS, `0 cached`.

- [ ] **Step 5: Lint and commit**

Add the statement exports to the README's `## Exports` list.

```bash
git add packages/hub-chain
git commit -m "feat(hub-chain): encode, sign and verify hub chain statements"
```

---

### Task 3: Hub keys in the group anchor

**Files:**
- Modify: `packages/mls/src/anchor.ts`, `packages/mls/src/group-create.ts`,
  `packages/mls/src/index.ts`
- Test: `packages/mls/test/anchor.test.ts`

**Interfaces:**
- Consumes: nothing from earlier tasks (the mls -> hub-chain edge arrives in Task 4A).
- Produces (exported from `@kumiai/mls`):
  - `GroupAnchor` gains `hubGenesis?: string` and `hubInitialController?: string` (each the 43-char
    unpadded base64url of a 32-byte Ed25519 public key). Both are fixed for the group's life: the
    anchor is immutable (`packages/mls/src/policy.ts:75` refuses changed anchor bytes), and the
    recovery secret and the static topics derive from it. The current controller key is the head of
    a handover chain rooted at `hubInitialController`, held in the hub-controller extension
    `0xf104` (Task 4A), never in the anchor.
  - `type HubAnchorKeys = { genesisKey: Uint8Array; initialControllerKey: Uint8Array | null }`
  - `readHubAnchorKeys(anchor: GroupAnchor): HubAnchorKeys | null` (null when `hubGenesis` is absent)
  - `CreateGroupParams` gains `hub?: HubAnchorKeys`.
  - `BuildCurrentGroupAnchorExtensionParams` gains `hub?: HubAnchorKeys`.

Rules:
- `decodeGroupAnchor` returns `null` when `hubGenesis` or `hubInitialController` is present and is not a
  string matching `/^[A-Za-z0-9_-]{43}$/`, does not decode with strict `fromB64U`, fails
  `ed25519.utils.isValidPublicKey(bytes, false)`, or is small-order
  (`ed25519.Point.fromBytes(bytes, false).isSmallOrder()`, the same rule as hub-chain's
  `assertHubPublicKey`); and when `hubInitialController` is present without
  `hubGenesis`. These checks run on every version, like `controller`.
- The decoded object keeps the fields, inserted after `trustedGrantLifetime` and before `app`. The
  re-encoded anchor feeds `deriveRecoverySecret` (`packages/mls/src/group-handle.ts:1190-1196`), so
  the order is part of the recovery secret: do not reorder existing keys.
- `createGroup` with `hub` and no supplied anchor extension writes `hubGenesis` (and
  `hubInitialController` when `initialControllerKey` is non-null) into the anchor it builds, on both the
  uncontrolled path (`buildCurrentGroupAnchorExtension`) and the controlled path
  (`buildGroupAnchorExtension` at `group-create.ts:96-104`).
- `createGroup` with `hub` AND a supplied anchor extension throws
  `Error('createGroup: the hub keys must match the supplied anchor')` unless the supplied anchor
  carries exactly those keys (compare the base64url strings). It never rewrites a supplied anchor
  to add them.
- The controlled enrichment path (`group-create.ts:84-91`) spreads the decoded supplied anchor, so it
  keeps hub fields once the decoder keeps them. Pin that with a test.
- `createGroup` without `hub` produces byte-identical anchors to today.
- `createGroup` refuses a malformed `hub` option before building anything: each key must be 32
  bytes, strictly decodable and not small-order, by the same check as the decoder. It throws
  `TypeError('createGroup: invalid hub key')`.
- Compatibility: a pre-Spec-H implementation drops the hub fields on decode
  (`packages/mls/src/anchor.ts:63-71`) and so derives a different recovery secret. Groups with hub
  fields cannot mix with such implementations. Accepted in the dev band; Task 9 documents it.

- [ ] **Step 1: Write the failing tests** (append to `packages/mls/test/anchor.test.ts`, reusing its
  existing helpers and the invite pattern of `an anchored group invites and admits a member who
  reads the same anchor`)

```ts
const GENESIS = ed25519.getPublicKey(new Uint8Array(32).fill(1))
const CONTROLLER = ed25519.getPublicKey(new Uint8Array(32).fill(5))
const NON_CANONICAL_B64U = toB64U(Uint8Array.from([0xed, ...new Array(30).fill(0xff), 0x7f]))
```

- `createGroup writes the hub keys into the anchor and a Welcome joiner reads them`: create with
  `hub: { genesisKey: GENESIS, initialControllerKey: CONTROLLER }`, invite one member;
  `readHubAnchorKeys(group.anchor)` and `readHubAnchorKeys(joined.anchor)` both equal
  `{ genesisKey: GENESIS, initialControllerKey: CONTROLLER }`. With `initialControllerKey: null` the
  result has `initialControllerKey: null` and the anchor JSON has no `hubInitialController` key.
  Without `hub`, `readHubAnchorKeys` returns `null`.
- `createGroup refuses malformed hub keys`: `test.each` over a 31-byte key, the non-canonical key
  bytes and the small-order key `Uint8Array.from([1, ...new Array(31).fill(0)])`, each as
  `genesisKey` and as `initialControllerKey`; `createGroup` rejects with `TypeError`.
- `decodeGroupAnchor refuses malformed hub keys, on any version`: `test.each` over
  `{ hubGenesis: toB64U(GENESIS).slice(1) }`, `{ hubGenesis: `${toB64U(GENESIS)}=` }`,
  `{ hubGenesis: 7 }`, `{ hubGenesis: NON_CANONICAL_B64U }`,
  `{ hubGenesis: toB64U(Uint8Array.from([1, ...new Array(31).fill(0)])) }` (small order),
  `{ hubInitialController: toB64U(CONTROLLER) }`,
  `{ hubGenesis: toB64U(GENESIS), hubInitialController: NON_CANONICAL_B64U }`; each merged into
  `{ creatorDID: 'did:key:z', version: 1 }` and into `{ creatorDID: 'did:key:z', version: 2 }`, then
  JSON-encoded; `decodeGroupAnchor` returns `null`.
- `the hub genesis key is part of the recovery secret`: with one identity and one group ID, groups
  created with genesis seed 1, with genesis seed 2, and without `hub` give three distinct
  `deriveRecoverySecret()` values; two groups with genesis seed 1 give equal values.
- `a supplied anchor must carry the hub keys it is created with`: a supplied anchor extension with
  no hub fields plus `hub: { genesisKey: GENESIS, initialControllerKey: null }` rejects with the message
  above; a supplied anchor already carrying `hubGenesis: toB64U(GENESIS)` plus the same `hub`
  succeeds.
- `a binding enriches a supplied anchor without dropping its hub keys`: follow
  `a binding enriches an app-bearing supplied anchor with explicit lifecycle defaults` (around line
  338) with `hubGenesis` and `hubInitialController` in the supplied anchor; the created group's
  `readHubAnchorKeys(group.anchor)` equals both keys.

- [ ] **Step 2: Run to verify they fail**

Run: `rtk proxy pnpm exec turbo run test:types test:unit --filter=@kumiai/mls --force`
Expected: FAIL on the new tests only.

- [ ] **Step 3: Implement the decoder rules, `readHubAnchorKeys`, and the `hub` option**

`ed25519` from `@noble/curves/ed25519.js` (already used in `src/engine/crypto.ts`), `toB64U` /
`fromB64U` from `@sozai/codec`.

- [ ] **Step 4: Run to verify they pass**

Run: `rtk proxy pnpm exec turbo run test:types test:unit --filter=@kumiai/mls --force`
Expected: PASS, `0 cached`.

- [ ] **Step 5: Lint and commit**

```bash
git add packages/mls
git commit -m "feat(mls): carry hub genesis and controller keys in the group anchor"
```

---

### Task 4: The MLS-exported hub epoch key

**Files:**
- Create: `packages/mls/src/hub-epoch-key.ts`
- Modify: `packages/mls/src/index.ts`
- Test: `packages/mls/test/exporter.test.ts` (new `describe` block reusing `threeMemberGroup`)

**Interfaces:**
- Consumes: nothing new.
- Produces (exported from `@kumiai/mls`):
  - `const HUB_EPOCH_KEY_LABEL = 'kumiai/hub-epoch-key/v1'`
  - `type HubEpochKeyPair = { epoch: number; publicKey: Uint8Array; secretKey: Uint8Array }`
  - `type DeriveHubEpochKeyParams = { handle: Pick<GroupHandle, 'exportSecret' | 'epoch'> }`
  - `deriveHubEpochKey(params: DeriveHubEpochKeyParams): Promise<HubEpochKeyPair>`: `secretKey` is
    `handle.exportSecret({ label: HUB_EPOCH_KEY_LABEL, context: new Uint8Array(), length: 32 })`,
    `publicKey = ed25519.getPublicKey(secretKey)`, `epoch = Number(handle.epoch)`. The caller owns
    and zeroes `secretKey`.

- [ ] **Step 1: Write the failing test**

```ts
describe('hub epoch key', () => {
  test('members at one epoch derive one key, a speculative handle derives the next, and it moves', async () => {
    const { aliceGroup, bobGroup, carolGroup } = await threeMemberGroup('hub-epoch-key')
    const alice = await deriveHubEpochKey({ handle: aliceGroup })
    expect(alice.epoch).toBe(2)
    expect(alice.publicKey).toEqual(ed25519.getPublicKey(await aliceGroup.exportSecret({ label: 'kumiai/hub-epoch-key/v1', context: new Uint8Array(0), length: 32 })))
    expect(HUB_EPOCH_KEY_LABEL).toBe('kumiai/hub-epoch-key/v1')
    const calls: Array<{ label: string; context: Uint8Array; length?: number }> = []
    const recording = {
      epoch: aliceGroup.epoch,
      exportSecret: async (params: { label: string; context: Uint8Array; length?: number }) => {
        calls.push(params)
        return await aliceGroup.exportSecret(params)
      },
    }
    expect(await deriveHubEpochKey({ handle: recording })).toEqual(alice)
    expect(calls).toEqual([{ label: 'kumiai/hub-epoch-key/v1', context: new Uint8Array(0), length: 32 }])
    expect(await deriveHubEpochKey({ handle: bobGroup })).toEqual(alice)
    expect(await deriveHubEpochKey({ handle: carolGroup })).toEqual(alice)
    const removed = await removeMember({ group: aliceGroup, leafIndex: 1 })
    const speculative = await deriveHubEpochKey({ handle: removed.newGroup })
    expect(speculative.epoch).toBe(3)
    expect(speculative.publicKey).not.toEqual(alice.publicKey)
    await carolGroup.processMessage({ message: removed.commitMessage })
    expect(await deriveHubEpochKey({ handle: carolGroup })).toEqual(speculative)
    expect(await deriveHubEpochKey({ handle: bobGroup })).toEqual(alice)
  })
})
```

The literals, not the exported constant, are what pin the spec's exporter arguments. The recording
handle sits on `GroupHandle.exportSecret`, which passes `label`, `context` and `length` straight to
the engine exporter (`packages/mls/src/group-handle.ts:1198-1209`, `src/engine/send.ts:267`), so the
recorded call is what reaches `MLS-Exporter`. It is a typed `Pick<GroupHandle, ...>` argument, not a
mock. Match the recorded parameter type to `GroupHandleExportSecretParams`.

- [ ] **Step 2: Run to verify it fails**

Run: `rtk proxy pnpm exec turbo run test:types test:unit --filter=@kumiai/mls --force`
Expected: FAIL, `deriveHubEpochKey` is not exported.

- [ ] **Step 3: Implement `deriveHubEpochKey` in `packages/mls/src/hub-epoch-key.ts`**

- [ ] **Step 4: Run to verify it passes**

Same command. Expected: PASS, `0 cached`.

- [ ] **Step 5: Lint and commit**

```bash
git add packages/mls
git commit -m "feat(mls): derive the hub epoch key from the MLS exporter"
```

---

### Task 4A: The hub-controller GroupContext extension

The current controller key lives in MLS group state (spec ruling 11). This task adds the extension,
the rule every member applies to a commit that changes it, the check every joiner applies, and the
commit primitive. Deciding when to hand over and holding `C` stay in the peer integration slice.

**Files:**
- Create: `packages/mls/src/hub-controller.ts`
- Modify: `packages/mls/package.json` (add `"@kumiai/hub-chain": "workspace:^"` to
  `dependencies`, then `pnpm install`), `packages/mls/src/anchor.ts` (`controlCapabilities`),
  `packages/mls/src/engine/group-context.ts` (`buildLeafCapabilities`),
  `packages/mls/src/policy.ts`, `packages/mls/src/lifecycle.ts`, `packages/mls/src/group-handle.ts`
  (`buildCommitPolicyContext`, `createGroupHandle`), `packages/mls/src/group-commit.ts`,
  `packages/mls/src/index.ts`
- Test: `packages/mls/test/hub-controller.test.ts`, `packages/mls/test/policy.test.ts`

**Interfaces:**
- Consumes: Task 1 `deriveChainID`; Task 2 `HubStatementError`, `SignedHubStatement`,
  `verifyHubStatement`, `encodeSignedHubStatement`, `decodeSignedHubStatement`; Task 3
  `readHubAnchorKeys`.
- Produces (exported from `@kumiai/mls`):

```ts
export const HUB_CONTROLLER_EXTENSION_TYPE = 0xf104
export function encodeHubControllerChain(entries: Array<SignedHubStatement>): Uint8Array
export function decodeHubControllerChain(bytes: Uint8Array): Array<SignedHubStatement>
export type VerifyHubControllerChainParams = { anchor: GroupAnchor; entries: Array<SignedHubStatement> }
export function verifyHubControllerChain(params: VerifyHubControllerChainParams): Uint8Array
export function readHubControllerKey(handle: Pick<GroupHandle, 'anchor' | 'extensions'>): Uint8Array | null
export type CommitHubHandoverParams = YieldOptions & { group: GroupHandle; handover: SignedHubStatement }
export function commitHubHandover(params: CommitHubHandoverParams): Promise<CommitLedgerEntriesResult>
```

Rules:
- Extension data: count `u8` (1 to 64), then `count` signed containers
  (`encodeSignedHubStatement`). `decodeHubControllerChain` refuses a count of 0 or above 64, a
  short or long body, and any container `decodeSignedHubStatement` refuses. An empty chain is never
  encoded: no handover means no extension.
- `verifyHubControllerChain` returns the current key. It throws `HubStatementError` unless the
  anchor carries both `hubGenesis` and `hubInitialController`, and for each entry `i` (0-based):
  `verifyHubStatement({ signed, publicKey: current, kind: 'controllerHandover' })` passes, where
  `current` starts at `hubInitialController`; `chainID` equals `deriveChainID(hubGenesis)`;
  `index === i + 1`; and `epoch` is strictly greater than the previous entry's. Then
  `current = controllerKey`.
- `readHubControllerKey`: `null` when the anchor has no `hubInitialController`; the anchor's
  `hubInitialController` bytes when the `0xf104` extension is absent; otherwise the verified head.
  It throws if the extension is present and does not verify.
- Append rule, in `evaluateGroupContextExtensions` (`policy.ts:40-80`). First, reject a
  `candidate` with more than one `0xf104` entry. Then take the `0xf104` entry out of both
  `expected` and `candidate` before anything else, including the RESERVED length special case, and
  judge it apart:
  - Unchanged bytes (both absent, or byte-equal): accept, as today.
  - Present in `candidate` only, or changed: accept only if the anchor (from `expected`'s anchor
    entry) has `hubInitialController`, `candidate`'s chain decodes, its first `n` entries are
    byte-equal to `expected`'s `n` entries (`n = 0` when absent), it has exactly `n + 1` entries,
    and `verifyHubControllerChain` passes with the new entry's `epoch` equal to
    `context.epoch`. Any `HubStatementError` means reject.
  - Present in `expected`, absent in `candidate`: reject.
  - The new entry sits at the end of `candidate` when it was absent before, and keeps its position
    otherwise. The anchor entry is still compared byte for byte, so it cannot change.
- The ledger head is unchanged on a handover-only commit: `extendHead` with no entry IDs returns
  the head as is (`packages/mls/src/head.ts:62-68`), so `expectedHeadExtensionData` matches.
- Lapsed committer: in the lapsed check (`lifecycle.ts`, `changesMoreThanHead`), a commit that
  changes the `0xf104` entry counts as more than a head move, so a lapsed leaf cannot hand over.
  Test it next to the existing `LeafLapsedError` cases (`rg LeafLapsedError packages/mls/test`).
- The 64-entry cap is part of the rule: a 65th handover is refused (spec, "Handover rules members
  enforce").
- `CommitPolicyContext` gains `epoch: bigint`, the epoch the commit is built from.
  `buildCommitPolicyContext` (`group-handle.ts:1913`) sets it to `handle.epoch`; every literal
  `CommitPolicyContext` in tests gains it (`rg "expectedHeadExtensionData" packages tests`).
- Authorization, in the mandatory lifecycle gate. Content validity (the append rule) is not
  authorization, and today neither path enforces who may change `0xf104`:
  - Controlled groups skip `defaultCommitPolicy` entirely and accept once the lifecycle gate passes
    (`group-handle.ts:1601-1605`).
  - The gate's `groupContextExtensions` case calls only the content validator
    `evaluateGroupContextExtensions` (`lifecycle.ts:970-973`).
  - Even in `defaultCommitPolicy`, `enactsOnlyDeviceEntries` bypasses the admin check
    (`policy.ts:138-141`), so a device-entry commit could carry a handover from a non-admin.

  So the gate's `check` (`lifecycle.ts:847`), which runs on send (`group-commit.ts:355`) and on
  receive (`group-handle.ts:1538`, and `:1217`) for controlled and uncontrolled groups alike, adds:
  when a commit's `groupContextExtensions` proposal changes the `0xf104` entry (any byte
  difference against `context.currentExtensions`, including add and removal), the committer must
  be a member leaf (`committerIndex` defined, not an external commit) and an admin by the same
  rule `defaultCommitPolicy` uses: `isAdmin` (`policy.ts:28-38`, roster role `admin` of the leaf's
  DID or of its controller via `context.controllerOf`). Export that function from `policy.ts` as
  `isAdminLeaf(context, leafIndex)` for the gate; do not duplicate it. `enactsOnlyDeviceEntries`
  does not waive this check. A failure throws `Error('Unauthorised hub controller change')`. A
  proposal (not a commit) that changes `0xf104` is refused outright: only the committer can append,
  since the new entry's `epoch` must be the epoch the commit is built from.
- Capabilities. A GroupContextExtensions proposal needs every member to advertise the extension
  type, and members are built on two routes:
  - Key packages for Add use `controlCapabilities()` (`anchor.ts:92-100`, called at
    `engine/key-package.ts:120`). Add `HUB_CONTROLLER_EXTENSION_TYPE` there.
  - Creators and external joiners use `buildLeafCapabilities(extensions, override)`
    (`engine/create.ts:59-61`, `engine/join.ts:172-176`), which advertises only the defaults plus the
    extension types already present (`engine/group-context.ts:171-178`). Without a change, a fresh
    creator lacks `0xf104` and blocks the first handover. Add `HUB_CONTROLLER_EXTENSION_TYPE` to the
    set it builds when no `override` is given.

  Leaves built before this change lack it. Accepted in the dev band; Task 9 documents it.
- Join check: `createGroupHandle` (`group-handle.ts:1996`), the one funnel for created, welcomed,
  externally joined and restored handles, calls `readHubControllerKey` after reading the anchor, so
  a handle whose chain does not verify is never built. It also throws when the extension is present
  and the anchor has no `hubInitialController`.
- `CommitWithEntriesParams` gains `hubHandover?: SignedHubStatement`. When set, `extensions` is the
  current extensions with the ledger head moved (only if entries are enacted) and the `0xf104`
  entry replaced by, or appended as, the chain plus `hubHandover`. The local gate then applies the
  same append rule, so a bad handover fails before anything is sent.
- `commitHubHandover` runs under `mutexFor(group)` like `commitLedgerEntries`
  (`group-commit.ts:514`): `commitWithEntries({ group, proposals: [], enacted: [], hubHandover })`,
  then `deriveGroup`. The committer must be an admin (the authorization rule above); a non-admin
  call throws before producing a commit.

- [ ] **Step 0: Confirm how ts-mls 2.0.0 checks extension capabilities** (after the precondition
  install). The catalog pins `ts-mls` 2.0.0 (`pnpm-workspace.yaml:18`); the plan's assumptions were
  read from rc.13 only. In `node_modules/ts-mls` (the copy this worktree resolves, never a home-folder
  path), find where a commit's GroupContextExtensions proposal and an Add are validated against
  member capabilities, and confirm: (1) a GroupContextExtensions proposal is refused when any
  member's leaf does not list a new extension type; (2) an Add is refused when the new leaf does not
  list every GroupContext extension type; (3) at most one GroupContextExtensions proposal per commit.
  If any differs (for example, 2.0.0 does not check (1), or checks `required_capabilities` only),
  STOP and report it with file and line before writing code: the capability bullet and the
  pre-existing-leaf limit above depend on it.

- [ ] **Step 1: Write the failing tests** (`hub-controller.test.ts`; build a controlled group with
  `hub: { genesisKey, initialControllerKey }` as Task 3's tests do, three members, admin committer.
  `C_0` is `hubKeyPairFromSeed(filled(11))`, `C_1` is `filled(12)`, `C_2` is `filled(13)`.)

- `a handover commit moves the controller key for every member and leaves the anchor alone`:
  before, `readHubControllerKey` returns `C_0.publicKey` for all three. The admin signs
  `{ kind: 'controllerHandover', chainID, epoch: Number(group.epoch), controllerKey: C_1, index: 1 }`
  with `C_0` and calls `commitHubHandover`. The other two process the commit. All three read
  `C_1`; anchor extension bytes and `deriveRecoverySecret` output are unchanged; a second handover
  signed by `C_1` with `index: 2` moves all three to `C_2`.
- `members refuse every hub-controller change but one valid append`, in
  `packages/mls/test/policy.test.ts`, which already drives `defaultCommitPolicy` with a literal
  `CommitPolicyContext` and a `groupContextExtensions` proposal. Each of these is rejected: signed
  by `C_1` at index 1; signed by `C_0` with `index: 2`; `epoch` one less and one more than
  `context.epoch`; a `chainID` from a different genesis; a wrong-kind statement (a
  `controllerAdoption`); a container with a flipped signature bit; two entries appended at once;
  the extension removed after one handover; entry 1 replaced after one handover; the anchor bytes
  changed alongside a valid append; two `0xf104` entries in one candidate; a valid 65th entry on a
  64-entry chain (build the 64 entries in the test with seeds `filled(20 + i)`). The valid append
  is accepted.
- `a lapsed leaf cannot hand over`: with the existing lapsed-leaf fixture, a valid handover-only
  commit from the lapsed committer throws `LeafLapsedError`.
- `a non-admin cannot change the hub controller, on send or receive`: for a controlled group and an
  uncontrolled group (both hub-anchored with `initialControllerKey`), with a non-admin member as
  committer: `commitHubHandover` throws `Unauthorised hub controller change`. On receive, build two
  commits with `createEngineCommit` from the non-admin's state, each carrying a valid `C_0`-signed
  append: a handover-only commit, and a commit that also enacts a device entry (so
  `enactsOnlyDeviceEntries` is true). An admin member's `processMessage` rejects both, and its
  epoch and `readHubControllerKey` do not move. The same two commits from an admin are accepted.
  Mutation check: delete the gate rule and confirm this test fails, then restore it.
- `the creator and an external joiner can hand over right away`: right after `createGroup`, the
  creator (sole member, admin) commits the first handover and it succeeds; a second member added by
  Welcome processes the next one. Separately, a member who joined by external commit advertises
  `0xf104` in its leaf capabilities, and an admin's handover commit after that join succeeds and is
  processed by the joiner. Mutation check: drop `0xf104` from `buildLeafCapabilities` and confirm
  the first case fails.
- `a receiving member refuses a bad handover the sender gate would have stopped`: build the commit
  with `createEngineCommit` (`packages/mls/src/engine/commit.ts:56`, the package-local seam
  `test/fixtures/engine.ts` already uses), which skips the sender gate, carrying a chain signed by
  `C_1` at index 1. The receiving member's `processMessage` rejects and its epoch and
  `readHubControllerKey` do not move. This proves the receive path runs the rule. `commitHubHandover`
  with the same bad handover throws before producing a commit.
- `a group without hub controller refuses the extension`: a hub-anchored group created with
  `initialControllerKey: null` and a group without hub keys both refuse a commit adding `0xf104`.
- `a joiner reads the current key and refuses a chain that does not verify`: after one handover, a
  member invited by Welcome and one joined by external commit both read `C_1`.
  `createGroupHandle` with a state whose `0xf104` data is a chain signed by the wrong key throws.
  If the external-join or Welcome fixture cannot inject such a state without internal access, test
  the throw through `verifyHubControllerChain` directly and the funnel through a stored state, and
  say which in the task report.
- `the chain codec refuses malformed bytes`: count 0, count 65, a trailing byte, a truncated
  container.

- [ ] **Step 2: Run to verify they fail**

Run: `rtk proxy pnpm exec turbo run test:types test:unit --filter=@kumiai/mls --force`
Expected: FAIL, `commitHubHandover` is not exported.

- [ ] **Step 3: Implement**

`hub-controller.ts` imports only `@kumiai/hub-chain`, `@sozai/bytes`, `@sozai/codec` and local
mls modules. Keep the append rule synchronous: `evaluateGroupContextExtensions` is synchronous and
`verifyHubStatement` is too.

- [ ] **Step 4: Run to verify they pass**

Same command, then `rtk proxy pnpm exec turbo run test:types test:unit --filter=...@kumiai/mls --force`
(mls and every dependant, since `CommitPolicyContext` gained a field). Expected: PASS, `0 cached`.

- [ ] **Step 5: Lint and commit**

```bash
git add packages tests pnpm-lock.yaml
git commit -m "feat(mls): hold the hub controller key in a GroupContext extension"
```

---

### Task 5: Chain types in rpc and the mls-rpc signers

No port member changes in this task, so nothing outside rpc and mls-rpc needs migrating.

**Files:**
- Modify: `packages/rpc/src/crypto.ts`, `packages/rpc/src/commit.ts`, `packages/rpc/src/index.ts`
  (types only), `packages/rpc/package.json` (add `"@kumiai/hub-chain": "workspace:^"` to
  `dependencies`)
- Create: `packages/mls-rpc/src/hub-signing.ts` (not `hub-chain.ts`, so the module name never reads
  as the `@kumiai/hub-chain` package)
- Modify: `packages/mls-rpc/src/crypto.ts`, `packages/mls-rpc/src/registry-crypto.ts`,
  `packages/mls-rpc/src/index.ts`, `packages/mls-rpc/package.json` (add `"@kumiai/hub-chain":
  "workspace:^"` to `dependencies`; its existing `@kumiai/hub-protocol` dev dependency is
  untouched), then `pnpm install`
- Test: `packages/mls-rpc/test/hub-signing.test.ts`, `packages/mls-rpc/test/registry-crypto.test.ts`

**Interfaces:**
- Consumes: Task 1 `deriveNodeID`; Task 2 `signHubStatement`, `SignedHubStatement`,
  `digestSignedHubStatement`; Task 4 `deriveHubEpochKey`, `HUB_EPOCH_KEY_LABEL`; Task 4A
  `HUB_CONTROLLER_EXTENSION_TYPE`, `decodeHubControllerChain`, `commitHubHandover`.
- Produces, in `packages/rpc/src/crypto.ts` (exported from `@kumiai/rpc`):

```ts
export type HubEpochKey = { epoch: number; publicKey: Uint8Array }
export type HubEpochSignature = { epoch: number; node: Uint8Array; signed: SignedHubStatement }
export type GroupCryptoSignHubProofParams = { audience: string; requesterDID: string; chainID: Uint8Array; issuedAt: number }
export type GroupCryptoSignHubDelegationParams = { chainID: Uint8Array; delegateKey: Uint8Array; requesterDID: string; notAfter: number; nonce: Uint8Array }
```

- In `packages/rpc/src/commit.ts` (exported from `@kumiai/rpc`):

```ts
export type RotationTranscript = { chainID: Uint8Array; committerDID: string; commitTopic: string; expectedHead: string | null; publishID: string }
export type SignedRotation = { epoch: number; parent: Uint8Array; child: Uint8Array; childKey: Uint8Array; signed: SignedHubStatement }
```

`SignedHubStatement` is imported as a type from `@kumiai/hub-chain`.

- In `packages/mls-rpc/src/hub-signing.ts` (all exported from `@kumiai/mls-rpc`):
  - `assertExportLabel(label: string): void`: throws
    `Error(\`exportSecret: label '${label}' is reserved\`)` for `ENTRY_SEAL_LABEL` and
    `HUB_EPOCH_KEY_LABEL`.
  - `readHubEpochKey(handle: GroupHandle): Promise<HubEpochKey>` (zeroes the secret).
  - `type SignHubProofForHandleParams = GroupCryptoSignHubProofParams & { handle: GroupHandle }`;
    `signHubProofForHandle(params): Promise<HubEpochSignature>`: `node = deriveNodeID({ chainID, publicKey })`,
    statement `{ kind: 'proof', audience, requesterDID, chainID, node, issuedAt }`.
  - `type SignHubDelegationForHandleParams = GroupCryptoSignHubDelegationParams & { handle: GroupHandle }`;
    `signHubDelegationForHandle(params): Promise<HubEpochSignature>`: statement
    `{ kind: 'delegation', chainID, parent: node, delegateKey, requesterDID, notAfter, nonce }`.
  - `type CreateRotationSignerParams = { parent: GroupHandle; child: GroupHandle }`;
    `type RotationSigner = { signRotation(transcript: RotationTranscript): Promise<SignedRotation>; close(): void }`;
    `createRotationSigner(params): RotationSigner`. `signRotation` derives both keys on each call,
    throws `Error('signRotation: the commit was already accepted')` once `close()` ran, throws if the
    child epoch is not parent epoch + 1, signs
    `{ kind: 'rotation', chainID, parent: parentNode, epoch: child epoch, childKey, committerDID, commitTopic, expectedHead, publishID, handover }`
    with the parent secret, and zeroes both secrets in a `finally`. `handover` is
    `digestSignedHubStatement` of the entry the child's hub-controller extension gained over the
    parent's (`decodeHubControllerChain` on both, Task 4A), or `null` when the extension did not
    change. It throws if the child's chain is not the parent's plus exactly one entry.
  - `type WithRotationSignerParams = { parent: GroupHandle; child: GroupHandle; pending: Omit<PendingCommit, 'signRotation'> }`;
    `withRotationSigner(params): PendingCommit` returns the pending fields plus `signRotation`, and an
    `onAccepted` that calls `close()` first, then the original `onAccepted`. Task 8 adds
    `signRotation` to `PendingCommit`; until then type the return as
    `Omit<PendingCommit, 'signRotation'> & { signRotation: RotationSigner['signRotation'] }` so this
    task compiles.
- Label refusal wiring:
  - `createGroupCrypto` (`crypto.ts:126-136`) calls `assertExportLabel(label)` in `exportSecret`,
    and throws at construction when `entryLabel === HUB_EPOCH_KEY_LABEL`.
  - `deriveEntryKey` (`crypto.ts:34-44`) throws when `label === HUB_EPOCH_KEY_LABEL`.
  - `createRegistryGroupCrypto` (`registry-crypto.ts:89-92`) replaces its inline check with
    `assertExportLabel(label)`.
  - `createGroupCrypto.exportSecret` still refuses `label === entryLabel` for a custom
    `entryLabel`, with its existing message `exportSecret: label '<label>' is reserved for the
    ledger-entry seal`. Keep that check after `assertExportLabel`. The two literal labels get the
    new `assertExportLabel` message, so `packages/mls-rpc/test/crypto.test.ts:191-193` changes to
    expect `label '${ENTRY_SEAL_LABEL}' is reserved`, and `:199-201` (custom label) stays as it is.
    Check for other pins with `rg "reserved for the ledger-entry seal" packages tests`.

- [ ] **Step 1: Write the failing tests** (`hub-signing.test.ts`; build the group with
  `createRealGroupFactory(createLedgerEntrySlot)` from `@kumiai/mls-rpc-testing`, as
  `commit-builders.test.ts` does)

- `proof and delegation signatures verify under the handle's epoch key`: for a member handle,
  `readHubEpochKey(handle)` gives `{ epoch, publicKey }`; `signHubProofForHandle` returns that
  `epoch`, `node = deriveNodeID({ chainID, publicKey })`, and
  `verifyHubStatement({ signed, publicKey, kind: 'proof' })` equals the expected statement; the same
  for `signHubDelegationForHandle` with `kind: 'delegation'` and `parent` equal to that node.
- `signRotation is deterministic and refused once closed`: with `parent` the committer handle and
  `child` the `newGroup` of `removeMember({ group: parent, leafIndex })`, two `signRotation` calls with
  one transcript return byte-identical `signed.statement` and `signed.signature`; the result
  verifies under `readHubEpochKey(parent).publicKey` with `kind: 'rotation'`; `childKey` equals
  `readHubEpochKey(child).publicKey`, `epoch` equals `Number(child.epoch)`, `parent` and `child`
  equal the two node IDs, `handover` is `null`; after `close()` the call rejects with the message
  above.
- `a rotation carrying a handover signs its digest`: on a hub-anchored group with
  `initialControllerKey` set, `child` is the `newGroup` of `commitHubHandover`; the decoded rotation's
  `handover` equals `digestSignedHubStatement(handover)`. A rotation for a plain `removeMember` child
  of the same group has `handover: null`.
- `withRotationSigner closes the signer before adopting`: an `onAccepted` that records whether
  `signRotation` still resolves sees it reject.
- `every path refuses the hub epoch-key label`: `createGroupCrypto({ access }).exportSecret({ label: HUB_EPOCH_KEY_LABEL })`
  rejects for `length` `undefined`, `16` and `64`; `createGroupCrypto({ access, entryLabel: HUB_EPOCH_KEY_LABEL })`
  throws; `deriveEntryKey({ handle, label: HUB_EPOCH_KEY_LABEL })` rejects. In
  `registry-crypto.test.ts`, add the same `exportSecret` refusal for `createRegistryGroupCrypto`
  using that file's existing world fixture.

- [ ] **Step 2: Run to verify they fail**

Run: `rtk proxy pnpm exec turbo run test:types test:unit --filter=@kumiai/rpc --filter=@kumiai/mls-rpc --force`
Expected: FAIL on the new tests.

- [ ] **Step 3: Implement the rpc types, `hub-signing.ts`, and the label wiring**

`packages/mls-rpc/test/dependency-boundary.test.ts` forbids `crypto.ts` from importing registry
modules. Move `ENTRY_SEAL_LABEL` into `hub-signing.ts` and re-export it from `crypto.ts` unchanged, so
`crypto.ts` imports `hub-signing.ts` and never the reverse. `hub-signing.ts` imports only `@kumiai/mls`,
`@kumiai/hub-chain` and `@kumiai/rpc` types.

- [ ] **Step 4: Run to verify they pass**

Same command. Expected: PASS, `0 cached`.

- [ ] **Step 5: Lint and commit**

```bash
git add packages/rpc packages/mls-rpc pnpm-lock.yaml
git commit -m "feat(mls-rpc): sign hub proofs, delegations and rotations with the epoch key"
```

---

### Task 6: `GroupCrypto` epoch-key port members

**Files:**
- Modify: `packages/rpc/src/crypto.ts` (`GroupCrypto`), `packages/rpc/src/host-boundary.ts`
  (`cryptoHostMembers`)
- Modify: `packages/rpc/test/fixtures/fake-crypto.ts`, `packages/rpc/test/app-lane-own-frames.test.ts`
  (its hand-written `GroupCrypto` literal), `packages/rpc/test/ports-conformance.test.ts`
- Modify: `packages/mls-rpc/src/crypto.ts`, `packages/mls-rpc/src/registry-crypto.ts`
- Modify: `packages/mls-rpc/test/ports-conformance.test.ts`,
  `packages/mls-rpc/test/ports-conformance-transactional.test.ts`,
  `packages/mls-rpc/test/registry-ports-conformance.test.ts` (both `fast` values)
- Modify: `packages/rpc-conformance/src/group-crypto.ts`, `packages/rpc-conformance/src/index.ts`,
  `packages/rpc-conformance/package.json` (add `"@kumiai/hub-chain": "workspace:^"` to
  `dependencies`, then `pnpm install`)

**Interfaces:**
- Consumes: Task 5 types and `readHubEpochKey`, `signHubProofForHandle`,
  `signHubDelegationForHandle`, `createRotationSigner`; Task 2 `verifyHubStatement`; Task 1
  `deriveNodeID`, `deriveChainID`, `hubKeyPairFromSeed`.
- Produces:
  - `GroupCrypto` gains three required members:
    `hubEpochKey(): Promise<HubEpochKey>`,
    `signHubProof(params: GroupCryptoSignHubProofParams): Promise<HubEpochSignature>`,
    `signHubDelegation(params: GroupCryptoSignHubDelegationParams): Promise<HubEpochSignature>`.
    Each reads one handle once and reports that handle's epoch, like `exportSecret`.
  - `cryptoHostMembers` lists all three as `'host'`.
  - rpc-conformance: `ConformanceGroupCrypto` gains the same three members (structural types
    `ConformanceHubEpochKey`, `ConformanceHubEpochSignature`, `ConformanceSignHubProofParams`,
    `ConformanceSignHubDelegationParams`); `ConformanceCryptoGroup` gains
    `rotate: (transcript: ConformanceRotationTranscript) => Promise<ConformanceSignedRotation>`,
    meaning "advance every member by one commit and return the committer's signed rotation for it".
    Export the new types from `index.ts`.
  - Fake double: `fake-crypto.ts` derives its epoch-key seed as
    `fakeEpochSecret({ epoch, label: 'kumiai/hub-epoch-key/v1', length: 32, base: secret })`, signs
    through `hubKeyPairFromSeed` and `signHubStatement`, refuses
    `exportSecret({ label: 'kumiai/hub-epoch-key/v1' })` (the fake is held to the same contract), and
    exports `signFakeRotation(params: { epoch: number; transcript: RotationTranscript; base?: Uint8Array }): SignedRotation`
    for the harness. It signs `handover: null`: the fake has no hub-controller extension, and a
    conformance case asserts that a plain commit's rotation has `handover: null` on every
    implementation.

Harness `rotate` implementations:
- rpc fake (`rpc/test/ports-conformance.test.ts`): `signFakeRotation({ epoch: <members' epoch>, transcript })`,
  then the existing `advance()`.
- mls-rpc harnesses: `const parent = group.committer.handle` (for the registry harness,
  `group.real.committer.handle`), `const commit = await buildRealCommit(group, {})`, then
  `createRotationSigner({ parent, child: <committer handle after the build> }).signRotation(transcript)`,
  then every member processes `commit` exactly as `advance` does.

- [ ] **Step 1: Write the failing contract cases** in `rpc-conformance/src/group-crypto.ts`, a new
  `describe('hub epoch key', ...)` using the suite's `withGroup` and `memberAt`:

```ts
const HUB_EPOCH_KEY_LABEL = 'kumiai/hub-epoch-key/v1'
const CHAIN_ID = deriveChainID(hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey)
const COMMIT_TOPIC = 'LiTQjqTW12dPAFIn-qCKZmdtAsWTVu4hKI6VeJ5-W6c'
```

- `every member at an epoch holds one key, the epoch hint cannot move it, and a removal moves it for survivors only`:
  size 3; `before = await alice.crypto.hubEpochKey()` has a 32-byte `publicKey`; bob and carol equal
  it; for offsets `-1` and `1` via `setEpochHintOffset`, alice still returns `before`; after
  `removeMember(2)`, alice and bob return `after` with `after.epoch === before.epoch + 1` and a
  different `publicKey`, and carol still returns `before`.
- `exportSecret refuses the hub epoch-key label at any length`: for every member and `length` in
  `[undefined, 16, 32, 64]`, `refuses(() => member.crypto.exportSecret({ label: HUB_EPOCH_KEY_LABEL, length }))`.
- `a proof and a delegation verify under the signer's epoch key and stop verifying after a commit`:
  alice's `signHubProof({ audience: 'did:example:hub', requesterDID: alice.did, chainID: CHAIN_ID, issuedAt: 1_700_000_000_000 })`
  has `epoch === key.epoch`, `node` equal to `deriveNodeID({ chainID: CHAIN_ID, publicKey: key.publicKey })`,
  and `verifyHubStatement({ signed, publicKey: key.publicKey, kind: 'proof' })` equals
  `{ kind: 'proof', audience: 'did:example:hub', requesterDID: alice.did, chainID: CHAIN_ID, node, issuedAt: 1_700_000_000_000 }`;
  bob's proof names the same `node`. Alice's
  `signHubDelegation({ chainID: CHAIN_ID, delegateKey: hubKeyPairFromSeed(new Uint8Array(32).fill(8)).publicKey, requesterDID: 'did:example:rejoiner', notAfter: 1_700_000_060_000, nonce: new Uint8Array(32).fill(9) })`
  verifies with `kind: 'delegation'` to the matching statement with `parent: node`. A 16-byte
  `nonce` is refused. After `group.advance()`, verifying the old proof under alice's new
  `hubEpochKey().publicKey` throws.
- `a signed rotation names the parent the members held and the child key they adopt`: `before`
  from alice; `rotation = await group.rotate({ chainID: CHAIN_ID, committerDID: 'did:example:committer', commitTopic: COMMIT_TOPIC, expectedHead: '41', publishID: 'publish-1' })`;
  then every member's `hubEpochKey()` equals `after`, `after.epoch === before.epoch + 1`,
  `rotation.epoch === after.epoch`, `rotation.childKey` equals `after.publicKey`, `rotation.parent`
  and `rotation.child` equal the node IDs of `before` and `after`, and
  `verifyHubStatement({ signed: rotation.signed, publicKey: before.publicKey, kind: 'rotation' })`
  equals the full statement (transcript fields included, `handover: null`). A second `rotate` with
  `expectedHead: null` verifies with `expectedHead: null`.

- [ ] **Step 2: Run to verify they fail**

Run: `rtk proxy pnpm exec turbo run test:types test:unit --filter=@kumiai/rpc-conformance --filter=@kumiai/rpc --filter=@kumiai/mls-rpc --force`
Expected: FAIL. `test:types` fails until every harness implements the new members and `rotate`.

- [ ] **Step 3: Add the port members, the host member entries, the fake double, the mls-rpc
  wiring and every harness `rotate`**

In `createGroupCrypto`, run each new member inside one `access.read`. In
`createRegistryGroupCrypto`, inside one `registry.readHandle({ groupID, fn })`. The harness files
already hold `_cryptoIsAPort` and `_cryptoCoversPort`; they must keep compiling.
`tests/integration/test/peer-drained-wire.test.ts` spies on a fixed key list and needs no change.

- [ ] **Step 4: Run to verify they pass**

Same command. Expected: PASS, `0 cached`, with the new cases reported once per harness: rpc fake,
mls-rpc simple, transactional, registry fast path, registry `createGroupCrypto`.

Then, because a filtered type gate has missed consumer sites in this repo before, request a
heavy-run slot and run `rtk proxy pnpm exec turbo run test:types --force` repo-wide, plus
`rtk proxy pnpm exec turbo run test:unit --filter=@kumiai/hub-conformance --filter=@kumiai/hub-client --filter=@kumiai/hub-server --force`
(the port-change rule: both contract suites). Any further `GroupCrypto` literal the repo-wide gate
reports gets the three members in this commit (`packages/rpc/test/peer-app-cursor.test.ts:362`
casts `as never` and needs nothing).

- [ ] **Step 5: Lint and commit**

```bash
git add packages/rpc packages/rpc-conformance packages/mls-rpc tests/integration pnpm-lock.yaml
git commit -m "feat(rpc): expose hub epoch-key signing on the GroupCrypto port"
```

---

### Task 7: `GroupMLS.hubAnchor`

**Files:**
- Modify: `packages/rpc/src/crypto.ts` (`GroupMLS`, new type), `packages/rpc/src/host-boundary.ts`
  (`mlsHostMembers`), `packages/rpc/src/index.ts`
- Modify: `packages/rpc/test/fixtures/memory-group-mls.ts`, `packages/rpc/test/ports-conformance.test.ts`
- Modify: `packages/mls-rpc/src/mls.ts`
- Modify: `packages/mls-rpc-testing/src/real-group.ts` (`CreateRealGroupFactoryParams.hub`),
  `packages/mls-rpc/test/fixtures/registry-world.ts` (`CreateRegistryGroupParams.hub`), and the
  three mls-rpc conformance files
- Modify: `packages/rpc-conformance/src/group-mls.ts`, `packages/rpc-conformance/src/index.ts`

**Interfaces:**
- Consumes: Task 3 `readHubAnchorKeys`, `HubAnchorKeys`, `CreateGroupParams.hub`.
- Produces:
  - rpc: `type HubAnchorKeys = { genesisKey: Uint8Array; initialControllerKey: Uint8Array | null }`;
    `GroupMLS.hubAnchor(): Promise<HubAnchorKeys | null>` (required); `mlsHostMembers.hubAnchor: 'host'`.
    It reports the anchor's immutable keys only. The current controller key (Task 4A
    `readHubControllerKey`) reaches the port as `GroupMLS.hubController()` in the peer integration
    slice, together with the handover commits its doubles would have to model.
  - mls-rpc: `hubAnchor: () => access.read((group) => readHubAnchorKeys(group.anchor))`.
  - memory double: `MemoryGroupMLSOptions.hubAnchor?: HubAnchorKeys | null`. `createMemoryGroupMLS`
    (`packages/rpc/test/fixtures/memory-group-mls.ts:367`) validates it at construction with
    `assertHubPublicKey` from `@kumiai/hub-chain` (an rpc dependency since Task 5) on `genesisKey` and
    a non-null `initialControllerKey`, and throws `TypeError` on a malformed, non-canonical or
    small-order key, as the real decoder refuses such an anchor. It stores a copy and returns
    copies.
  - `createRealGroupFactory(slot, { hub })` passes `hub` to the creator's `createGroup`;
    `createRegistryGroup({ ..., hub })` passes it to the factory.
  - rpc-conformance: `ConformanceGroupMLS.hubAnchor`, `ConformanceHubAnchorKeys`, and
    `GroupMLSConformanceParamsCreateGroupParams.hub?: ConformanceHubAnchorKeys`.

- [ ] **Step 1: Write the failing contract case** in `rpc-conformance/src/group-mls.ts`:

`describe('hubAnchor', ...)`, test `every member reads the hub keys the creator anchored, across a commit, and an unanchored group reads null`:
with `genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(1)).publicKey` and
`initialControllerKey = hubKeyPairFromSeed(new Uint8Array(32).fill(5)).publicKey`:
- `createGroup({ size: 2, id: 'hub-anchor', hub: { genesisKey, initialControllerKey } })`: every
  member's `hubAnchor()` equals `{ genesisKey, initialControllerKey }`; after
  `const next = await group.buildCommit()` and `processCommit(next)` on every member, still equal.
- `createGroup({ size: 2, id: 'hub-anchor-genesis', hub: { genesisKey, initialControllerKey: null } })`:
  equals `{ genesisKey, initialControllerKey: null }`.
- `createGroup({ size: 2, id: 'hub-anchor-absent' })`: every member's `hubAnchor()` is `null`.
- Dispose each group in a `finally`, as the suite's other cases do.

Second test, `a group cannot be anchored to a malformed hub key`: `test.each` over a 31-byte key,
`Uint8Array.from([0xed, ...new Array(30).fill(0xff), 0x7f])` (non-canonical) and
`Uint8Array.from([1, ...new Array(31).fill(0)])` (small order), each as `genesisKey` (with
`initialControllerKey: null`) and as `initialControllerKey`;
`await expect((async () => await params.createGroup({ size: 2, id: 'hub-anchor-bad', hub }))()).rejects.toThrow()`.
The async wrapper makes a synchronous throw and a rejection count the same. The memory double
passes by its construction check, the real harnesses by `createGroup`'s `hub` check (Task 3).

- [ ] **Step 2: Run to verify it fails**

Run: `rtk proxy pnpm exec turbo run test:types test:unit --filter=@kumiai/rpc-conformance --filter=@kumiai/rpc --filter=@kumiai/mls-rpc-testing --filter=@kumiai/mls-rpc --force`
Expected: FAIL.

- [ ] **Step 3: Implement the port member, the doubles and the harness plumbing**

Every `testGroupMLSConformance` harness (rpc memory, mls-rpc simple, transactional, registry) passes
`hub` through to group creation. The real members join by Welcome, so they read the anchor from
GroupInfo, which this case relies on.

- [ ] **Step 4: Run to verify it passes**

Same command. Expected: PASS, `0 cached`. Then the same repo-wide `test:types` and hub-conformance
runs as Task 6 Step 4. A grep for `exportRecoverySecret` finds `GroupMLS` implemented only by
`createGroupMLS` and `createMemoryGroupMLS`; any literal the repo-wide gate still reports (for
example in `tests/integration/test`) gets `hubAnchor` in this commit.

- [ ] **Step 5: Lint and commit**

```bash
git add packages/rpc packages/rpc-conformance packages/mls-rpc packages/mls-rpc-testing tests/integration
git commit -m "feat(rpc): read the anchored hub keys through the GroupMLS port"
```

---

### Task 8: `PendingCommit.signRotation` on every builder

**Files:**
- Modify: `packages/rpc/src/commit.ts` (`PendingCommit`), `packages/rpc/src/host-boundary.ts`
  (`pendingCommitHostMembers`), `packages/rpc/test/host-boundary.test.ts`
- Modify: `packages/mls-rpc/src/commit-builders.ts` (all five sites: `buildLedgerCommit`,
  `buildInviteCommit`, `buildRemoveCommit`, `publishLeafRenewal`, `publishLapseRemoval`),
  `packages/mls-rpc/src/revoke.ts`, `packages/mls-rpc/src/hub-signing.ts` (drop the temporary return
  type from Task 5)
- Test: `packages/mls-rpc/test/commit-builders.test.ts`, `packages/mls-rpc/test/lifecycle-publishers.test.ts`,
  `tests/integration/test/proven-revoke-run.test.ts`

**Interfaces:**
- Consumes: Task 5 `withRotationSigner`, `RotationTranscript`, `SignedRotation`, `readHubEpochKey`.
- Produces:
  - `PendingCommit.signRotation?: (transcript: RotationTranscript) => Promise<SignedRotation>`.
    Optional in this slice: rpc does not call it yet, and about ninety rpc and integration fixtures
    build `PendingCommit` literals. The peer integration slice makes it required, calls it before
    `slot.put`, and migrates those fixtures.
  - `pendingCommitHostMembers.signRotation: 'host'`.
  - Every mls-rpc producer returns its pending commit through
    `withRotationSigner({ parent: group, child: result.newGroup, pending })`, where `group` is the
    handle the builder's `access.read` gave it. In `revoke.ts`, `parent` is the handle inside the
    `access.read` and `child` is `newGroup`. Return `parent` from that read alongside `result`.
  - `PublishRevokeProofParams.peer` narrows from `GroupPeer<Protocols>` to `CommitDriverPeer`
    (`Pick<GroupPeer, 'commit'>`, already exported by `@kumiai/rpc`, `commit-driver.ts:10`), and the
    unused `Protocols` type parameter is dropped from `PublishRevokeProofParams` and
    `publishRevokeProof`. `publishRevokeProof` only calls `peer.commit` (`revoke.ts:37`), and no
    caller passes the type argument explicitly. This gives the revoke test a typed seam.
  - `mls.ts:399` (recovery) is out of scope.

- [ ] **Step 1: Write the failing tests**

In `commit-builders.test.ts`, inside the existing `for (const kind of ['ledger', 'invite', 'remove'] as const)`
loop, with that file's `fixture()` and the builder construction of
`${kind} forwards exact pending fields and only adopts on acceptance`:
- `${kind} signs a rotation from the live epoch key to the adopted one`: `before = await readHubEpochKey(f.author.handle)`;
  `pending = await build()`; `if (pending.signRotation == null) throw new Error('Missing signRotation')`;
  `rotation = await pending.signRotation(transcript)`, with
  `transcript = { chainID: deriveChainID(hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey), committerDID: f.author.identity.id, commitTopic: 'LiTQjqTW12dPAFIn-qCKZmdtAsWTVu4hKI6VeJ5-W6c', expectedHead: null, publishID: 'p-1' }`;
  `verifyHubStatement({ signed: rotation.signed, publicKey: before.publicKey, kind: 'rotation' })`
  succeeds; after `pending.onAccepted()`, `readHubEpochKey(f.author.handle)` has
  `publicKey` equal to `rotation.childKey` and `epoch === rotation.epoch`.
- `${kind} signRotation is refused after acceptance`: two calls before `onAccepted` are
  byte-identical; after it, `pending.signRotation?.(transcript)` rejects.

In `lifecycle-publishers.test.ts`, for `publishLeafRenewal` and `publishLapseRemoval`, use a `commit`
callback that builds, calls `signRotation` before `onAccepted`, and records the result; assert it is
defined and its `childKey` equals `readHubEpochKey` of the adopted handle. Follow the file's existing
`commit` stubs (for example around line 130).

In `host-boundary.test.ts`, extend
`classifies construction exclusions and named returned members` with
`expect(pendingCommitHostMembers.signRotation).toBe('host')`.

In `tests/integration/test/proven-revoke-run.test.ts`, add
`the revoke commit signs a rotation from the live epoch key to the adopted one`, built on that
file's `setup()` and the first test's `publishRevokeProof` input:
- `before = await readHubEpochKey(s.member.handle())` (`readHubEpochKey` from `@kumiai/mls-rpc`).
- Pass `peer: { commit: async (params) => await s.member.peer.commit({ ...params, build: async () => { const pending = await params.build(); captured = pending; if (pending.signRotation == null) throw new Error('Missing signRotation'); first = await pending.signRotation(transcript); second = await pending.signRotation(transcript); return pending } }) }`,
  with the Task 8 `transcript`.
- After `publishRevokeProof` resolves with `status: 'committed'`: `first.signed` equals
  `second.signed` byte for byte; `verifyHubStatement({ signed: first.signed, publicKey: before.publicKey, kind: 'rotation' })`
  succeeds; `readHubEpochKey(s.member.handle())` has `publicKey` equal to `first.childKey` and
  `epoch === first.epoch`; and `captured.signRotation(transcript)` now rejects, since the peer ran
  `onAccepted`.
Dispose as the file's other tests do. Run it with
`rtk proxy pnpm exec vitest run --root tests/integration proven-revoke-run` in Steps 2 and 4.

- [ ] **Step 2: Run to verify they fail**

Run: `rtk proxy pnpm exec turbo run test:types test:unit --filter=@kumiai/rpc --filter=@kumiai/mls-rpc --force`
Expected: FAIL on the new tests.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run to verify they pass**

Same command. Expected: PASS, `0 cached`.

- [ ] **Step 5: Lint and commit**

```bash
git add packages/rpc packages/mls-rpc tests/integration
git commit -m "feat(mls-rpc): attach a rotation signer to every pending commit"
```

---

### Task 9: Docs, changeset and the final gate

**Files:**
- Modify: `docs/reference/reserved-namespaces.md`, `docs/reference/mls-standards-mapping.md`,
  `docs/reference/mls-lifecycle.md`, `packages/hub-chain/README.md` (check it lists every export),
  `packages/mls/README.md`, `packages/rpc/README.md`, `packages/mls-rpc/README.md`,
  `docs/agents/architecture.md` (the "Packages" paragraph, the band count sentence, and the "What
  a host wires" rows for `GroupCrypto` and `GroupMLS`), `docs/agents/development.md` (the package
  list), `AGENTS.md` (the package list and the "fourteen packages share one version band" count)
- Create: `.changeset/hub-chain-primitives.md`

**Interfaces:**
- Consumes: everything above. Produces: no code.

- [ ] **Step 1: Update the docs**
  - `reserved-namespaces.md`: add `kumiai/hub-epoch-key/v1` to "Exporter labels" (constant
    `HUB_EPOCH_KEY_LABEL`, `packages/mls/src/hub-epoch-key.ts`), add `0xf104` hub-controller to
    the GroupContext extension types (`HUB_CONTROLLER_EXTENSION_TYPE`,
    `packages/mls/src/hub-controller.ts`), and state that both mls-rpc
    crypto paths refuse it along with `kumiai/ledger-entries/v1`. Add `kumiai/hub-chain/v1`,
    `kumiai/hub-node/v1`, `kumiai/hub-topic/v1`, `kumiai/hub-rendezvous/v1`,
    `kumiai/hub-controller/v1` (`packages/hub-chain/src/chain.ts`) and `kumiai/hub-statement/v1`
    (`packages/hub-chain/src/hub-statement.ts`) to "Derivation domain separators".
  - `mls-standards-mapping.md`: extend the "Exporter labels" row with the hub epoch key (RFC 9420
    MLS-Exporter, §8.5, seeding an Ed25519 key), and note that `hubGenesis` / `hubInitialController` sit in
    the `0xf100` anchor extension. Add a row for the `0xf104` hub-controller extension: changed
    only by a commit carrying a GroupContextExtensions proposal (RFC 9420 §12.1.7), append-only,
    verified by every member and joiner.
  - `mls-lifecycle.md`: one paragraph on the optional `hubGenesis` / `hubInitialController` anchor
    fields and their decoder rule. The genesis anchor stays immutable: the current controller key
    is the head of the handover chain in the `0xf104` extension, rooted at `hubInitialController`,
    and a handover is a commit that appends one entry, never an anchor change. State the
    compatibility limits: an implementation older than these fields drops them on decode and
    derives a different recovery secret, commit topic and rendezvous topic, so a group carrying them
    cannot include such members; and leaves whose capabilities predate `0xf104` block handover
    commits in their group.
  - READMEs: list the new exports and port members. Document the surface, not the history.
  - `architecture.md`: add `hubEpochKey`, `signHubProof`, `signHubDelegation` to the `GroupCrypto`
    row and "hub anchor keys" to the `GroupMLS` row. Add `hub-chain` to the "Packages" paragraph:
    the chain identifiers, key derivations and signed statements shared by the hub side and the
    MLS side, which never depend on each other. Correct the band count sentence ("Eleven
    packages", already stale) to "Fifteen packages": 14 publishable today plus hub-chain. Confirm
    with `pnpm run check:versions`, which must print `All 15 publishable packages on band 0.13.`
  - `development.md` and `AGENTS.md`: add `hub-chain` to the package lists. In `AGENTS.md`, change
    "fourteen packages share one version band" to "fifteen packages share one version band".

- [ ] **Step 2: Write the changeset**

Run `pnpm change`. If it cannot run non-interactively, write the file by hand in the same format:

```md
---
"@kumiai/hub-chain": minor
"@kumiai/mls": minor
"@kumiai/mls-rpc": minor
"@kumiai/rpc": minor
"@kumiai/rpc-conformance": minor
---

Add `@kumiai/hub-chain`, the hub chain primitives: chain, node and bound-topic identifiers, rendezvous and controller key derivation, and a strict Ed25519 codec for the seven chain statements. Group anchors may carry `hubGenesis` and `hubInitialController` keys, and the current hub controller key lives in a new `0xf104` GroupContext extension that members change only by appending one verified handover in a commit (`commitHubHandover`, `readHubControllerKey`). `CommitPolicyContext` gains `epoch`. `GroupCrypto` gains `hubEpochKey`, `signHubProof` and `signHubDelegation`, `GroupMLS` gains `hubAnchor`, and every mls-rpc pending commit offers `signRotation`. Both mls-rpc crypto paths refuse the `kumiai/hub-epoch-key/v1` exporter label. Hosts that implement `GroupCrypto` or `GroupMLS` themselves must add the new members. `publishRevokeProof` now takes any peer with `commit`. Groups carrying the hub anchor fields cannot include members on earlier versions, which drop the fields and derive a different recovery secret.
```

`@kumiai/hub-chain` has never been published, so its manifest version is authoritative and the
recorded intent will not move it (`docs/agents/plans/completed/2026-08-10-hub-wake-notifications.complete.md`,
"Release note"). Kumiai is in dev mode until 0.14 with no per-slice publish, so nothing happens
now. At the 0.14 band release, the release owner applies the first-publish fixup from the
`kigu:releasing` skill and `docs/agents/development.md:31-39`: after `pnpm version -r`, set
`packages/hub-chain/package.json` by hand to the band version, then fix the two records
`pnpm version -r` wrote at the pre-bump version - the version heading in hub-chain's generated
`CHANGELOG.md`, and its key in `.changeset/ledger.yaml` (`@kumiai/hub-chain@<version>`). Commit all
three with the bump. `check:versions` catches only the manifest. Record this in the pull request
description so the release owner sees it.

- [ ] **Step 3: Final gate** (request a heavy-run slot from the controller first)

Run: `rtk proxy pnpm exec turbo run test:types test:unit --force`
Expected: every task successful, `0 cached`. This runs rpc-conformance and hub-conformance against
every implementation and double.

Run: `rtk proxy pnpm exec vitest run --root tests/integration`
Expected: PASS.

Run: `rtk proxy pnpm run lint`
Expected: no diagnostics, no file changes.

Run: `rtk proxy pnpm run check:versions`
Expected: one band, `@kumiai/hub-chain` counted.

Run: `rtk proxy grep -rn '"@kumiai/hub-protocol"' packages/mls/package.json packages/hub-chain/package.json; rtk proxy grep -rn '"@kumiai/mls"' packages/hub-protocol/package.json packages/hub-chain/package.json`
Expected: no output (neither side depends on the other, and hub-chain depends on neither).

- [ ] **Step 4: Commit**

```bash
git add docs AGENTS.md packages/hub-chain/README.md packages/mls/README.md packages/rpc/README.md packages/mls-rpc/README.md .changeset/hub-chain-primitives.md
git commit -m "docs: document the hub chain primitives"
```

---

## Later slices

These are not tasks. Each later plan starts from the spec and the interfaces named here.

**PR 2 - Hub enforcement.** Adds `hub/v1/chain/register`, `chain/prove`, `chain/bind`, `chain/info`
and `chain/control`, the inline `proof` and `rotation` params on `publish`, `subscribe` and
`topic/fetch`, and `rotation` on commit-topic frames. It also adds the error codes (`chainExists`,
`topicInUse`, `staleEpoch`, `nodeUnknown`, `superseded`, `controllerStale`, `epochKeyMismatch`),
the `HubStore` chain methods, the hub-store tables, the node-checked `publish` with the section 3
check order, path-scoped fetch, held frames and the pending-frame scan, and new hub-conformance
cases. hub-protocol and hub-server add `@kumiai/hub-chain` as a `"workspace:^"` dependency (never
`@kumiai/mls`). It consumes from `@kumiai/hub-chain`: `SignedHubStatement`, `decodeSignedHubStatement`,
`digestSignedHubStatement` (statements travel as base64 of
`statement` plus `signature`), `verifyHubStatement` with an explicit `kind`, `decodeHubStatement`,
`deriveChainID`, `deriveNodeID`, `deriveBoundTopicID` (the hub recomputes bound topics from genesis
tags), `assertHubPublicKey`, and `HubStatementError` (mapped to a wire error code). Hub-server
verifies rendezvous proofs against the genesis `rendezvousKey`. It stores the genesis
`initialControllerKey` and an index of adopted handovers. A rotation whose `handover` digest is set
must carry the signed handover whose `digestSignedHubStatement` matches, verified under the current
key on the parent's path, with the next `index` and `epoch` equal to the parent epoch. The hub
swaps its current key only when that exact rotation is adopted, and verifies controller adoption
statements against the current key and `controllerSeq`. `chain/info` returns the index as a
convenience, never as a joiner's source of truth (ruling 11). Nothing is bound yet, so no peer
changes.

**PR 3 - Peer integration.** It makes `PendingCommit.signRotation` required, migrates the rpc and
integration fixtures, and calls it after choosing `publishID` and `expectedHead`, storing the
`SignedRotation` in the `JournalEntry` in the same `slot.put`. It derives `chainID` from
`GroupMLS.hubAnchor()` and bound topic IDs with `deriveBoundTopicID` for the four lanes. It
registers genesis (`G` generated and held by the creator until the hub acknowledges, using
`hubKeyPairFromSeed`, and written into the anchor with `createGroup({ hub })`), binds in
`captureAnchor`, and proves with `GroupCrypto.signHubProof`. Rendezvous proofs use
`deriveRendezvousKeyPair(exportRecoverySecret())`. It adds the lone-witness controller adoption with
its durable obligation record, controller keys from `deriveControllerKeyPair`, `staleEpoch`
handling, and host notices. Once the `RecoveryJournal` port lands it adds recovery delegation:
`J` in the recovery request (a change to the `kumiai.recovery-request` token in
`packages/mls/src/recovery.ts`), `GroupCrypto.signHubDelegation` on the responder,
`PendingRecovery` target key and `J`-signed `signRotation`, and the journal fields. It orchestrates
handovers: who holds `C`, when to hand over, signing the handover and publishing it with
`commitHubHandover` through the journaled commit path, with the rotation's `handover` digest from
`createRotationSigner`. It adds `GroupMLS.hubController()` (from `readHubControllerKey`) with its
doubles and conformance case. Members and joiners take the current controller key from their own
MLS state, compare it with the hub's `chain/info` answer and fail closed on mismatch, and check a
commit frame's rotation digest against the handover its commit appended. The anchor never changes.

**PR 4 - Wake, discovery and defaults.** Adds the wake gate (notify only path-visible frames,
trailing-send re-check, counted notifies), the discovery owner rule with per-sender and per-target
quotas, durable key-package counters in the store, and the deny-unless-hook default for unbound
topics. The e2e fixture drops allow-any. It consumes this PR's `deriveBoundTopicID` and
`deriveNodeID` indirectly, through PR 2's store chain state and path view.
