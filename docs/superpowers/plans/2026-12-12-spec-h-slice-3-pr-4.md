# Delegated Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A member of a hub-anchored group that lost its epoch can rejoin with a delegated, hub-accepted rotation, and the attempt survives restart, retry and expiry.

**Architecture:** The recovery request carries a one-use public key `J_pub`. A current member returns a signed delegation for it inside the attested reply. The rejoiner signs the rotation with `J`, journals the exact bytes, publishes to the bound commit topic, and resolves every refusal through one shared function used by the live path and restart. The journal becomes a required port that stores opaque kumiai content.

**Tech Stack:** TypeScript, ts-mls, `@kumiai/hub-chain` statements, `@sozai/codec`, vitest, pnpm, turbo, biome.

**Spec:** `docs/superpowers/specs/2026-12-11-spec-h-slice-3-pr-4-design.md`, including its "Amendments after approval". Decision letters below (A to F) refer to it. The spec wins over this plan.

## Terms

- "Hub-anchored" means `await port.hubAnchor()` is not null. In `peer.ts`, `anchorRecoveryPending` and `anchorPending` refer to the local `AnchorStore`. They are unrelated.
- `J` is the rejoiner's one-use Ed25519 key. `K_p` is the parent epoch key. `K_c` is the candidate epoch key.
- "Record" is a `RecoveryRecord`. "Attempt" is its decoded content.

## Global Constraints

- Every task that changes a type runs the repo-wide typecheck: `rtk proxy pnpm exec turbo run test:types --force`. A per-package filter is not a gate.
- Every task runs the whole unit suite of each package it touches: `rtk proxy pnpm --filter <package> run test:unit`. A single test file is only for the red step.
- Every port change runs both contract suites (`rpc-conformance`, `hub-conformance`) against every implementation and every double, on both mls-rpc crypto paths. A double may be stricter than its port, never more permissive.
- The request and attestation wire change has a stock ts-mls peer test, through `boundAuthor`.
- Groups without a hub anchor behave as today, except that `RecoveryJournal` is required.
- `J` is zeroed after signing and on every other exit: discard, request timeout, failed application, replacement and disposal.
- `notAfter` is the responder's clock plus 600 seconds. The hub accepts `now <= notAfter <= now + 900`.
- `HUB_INVALID_STATEMENT` alone never clears an attempt.
- Reuse `@sozai` utilities. No ad-hoc helpers where one exists.
- No internal-access hacks, no module mocking, no `/testing` subpath exports. Test seams live in owner packages or private `*-testing` packages.
- No code comments and no plan labels in code or test names. `type`, not `interface`. `Array<T>`. `#field`. `ID`, `DID`, `HTTP` casing. Three or more parameters become one params object. No blank lines inside object literals or types.
- Prose uses British spelling and ` - ` as the dash.
- pnpm only. Never edit `lib/`, `package.json` scripts or lint configuration.
- Implementers do not commit. Each "Commit" step is a controller checkpoint after review.
- "Exact bytes" means the MLS commit, the signed rotation and the signed delegation. The outer frame is sealed again on each send with a fresh nonce, so framed payloads may differ. The hub identifies a replay by `publishID` and rotation.
- Scope: stay inside `/Users/paul/dev/yulsi/kumiai.worktrees/delegated-recovery` and `$TMPDIR`. Never scan the home folder.

## Review Focus

1. The responder's handle advances between exporting the GroupInfo and signing the delegation. The reply must not mix two epochs: `sealGroupInfo` fails instead (Task 4).
2. The hub keeps refusing (clock skew beyond the budget, or a busy parent). The peer stops after three refusals in one attempt and backs off, and never loops hot (Task 6).
3. The peer is disposed while the group-info request is in flight or while signing. `J` is zeroed and no publish follows (Tasks 5 and 6).
4. The stored record or intent was written by an unknown codec version. Recovery blocks, catch-up still runs, and nothing is overwritten. The error names the `publishID` for a record, and has `publishID: null` for an intent (Tasks 2 and 7).
5. The hub connection lacks the chain capability on a hub-anchored group. Recovery fails before any group-info request leaves the peer, with an error naming the missing capability. Ledger gathering does not need the capability and still runs (Task 6).

## File Structure

| File | Change |
|---|---|
| `packages/rpc/src/recovery-journal.ts` | Opaque port types. Keeps the intent helpers and `classifyRecordSuccessor`. |
| `packages/rpc/src/recovery-record.ts` | New. Content and intent codecs, envelope validation, `RecoveryRecordError`. |
| `packages/rpc/src/recovery-publication.ts` | New. `publishDelegatedAttempt` and `RecoveryConsistencyError`: publish, classify refusals, replay rule. |
| `packages/rpc/src/peer.ts`, `peer-types.ts`, `host-boundary.ts`, `crypto.ts`, `index.ts` | Wiring and port types. |
| `packages/rpc-conformance/src/recovery-journal.ts`, `group-mls.ts` | Contracts. |
| `packages/rpc-testing/src/memory-recovery-journal.ts` | Byte-based memory implementation. |
| `packages/hub-protocol`, `hub-server`, `hub-store`, `hub-conformance` | Node `head`. |
| `packages/mls/src/recovery.ts`, `packages/mls/src/hub-delegation.ts` (new) | Exchange and delegation signing. |
| `packages/mls-rpc/src/mls.ts`, `hub-signing.ts` | `J` lifecycle, delegated signer. |
| `packages/mls-rpc-testing/src/bound-author.ts`, `packages/rpc/test/fixtures/memory-group-mls.ts` | Doubles. |
| `tests/integration/test/delegated-recovery.test.ts` (new) | Real hub and real handles. |

---

### Task 1: Node commit head in `chain/info`

Controller checkpoint before dispatch: send every port change of this plan to the "Kumiai milestone sync" session: node `head`, the journal shape, the required journal, the `PendingRecovery` members, `discardRecoveryRequest`, and the `purpose` parameter.

**Files:**
- Modify: `packages/hub-protocol/src/types.ts`, `packages/hub-protocol/src/protocol.ts:96-107`, `packages/hub-protocol/README.md`
- Modify: `packages/hub-server/src/chain.ts` (`info`), `packages/hub-server/src/handlers.ts` (chain/info), `packages/hub-server/src/memoryStore.ts` (`getChain`)
- Modify: `packages/hub-store/src/store.ts` (`getChain`)
- Test: `packages/hub-conformance/src/chain.ts`, `packages/hub-server/test/handlers-chain.test.ts`, `packages/hub-protocol/test/protocol-chain.test.ts`
- Update fixtures that build node statuses: `packages/rpc/test/adoption.test.ts`, `packages/rpc/test/fixtures/adoption-coordinator.ts`, `packages/rpc/test/fixtures/adoption-write-ahead.ts`, and any other site the typecheck reports

**Interfaces:**
- Produces: `ChainNodeStatus = { nodeID: string; state: ChainNodeState | null; adoptedChild: string | null; head: string | null }`. `head` is required on the wire schema.
- Produces: chain service `info({ chainID, nodes, did })`.

**Decisions:**
- The store computes `head` with `pathHead` over the chain view read in the same snapshot as the statuses, so state and head agree. The store does not gate it.
- The store builds the view only when `nodes` is non-empty. An unknown node has `head: null`, and `pathHead` is not called for it, because it throws.
- `info` in `chain.ts` gates it. When `nodes` is requested, it calls `store.getProof({ chainID, did })`. Without a recorded `latestNode` or `rendezvous`, every `head` becomes null. State and `adoptedChild` stay visible as today.

- [ ] **Step 1: Write the failing store contract tests** in `packages/hub-conformance/src/chain.ts`. Extend the exact `toEqual` at :493-497 with `head` on every entry, and add:

```ts
test('getChain reports the commit head publication compares', ...)
// root with no child: head null
// after accepting child A under root: root.head === A's sequenceID, A.head === A's acceptedSeq
// after accepting B under A, with A live and adopted by nobody:
//   A.head === B's sequenceID, and it differs from root.head and from the liveHead of the adopted tip
// after accepting sibling B under root with expectedHead = A's sequenceID, neither adopted:
//   root.head === B's sequenceID and root.state === 'live'
// unknown node: { state: null, adoptedChild: null, head: null }
```

- [ ] **Step 2: Write the failing handler tests** in `handlers-chain.test.ts`: `chain/info hides node heads from a caller without a recorded proof`; `chain/info returns node heads to a caller with an epoch proof`; `chain/info returns node heads to a caller with only a rendezvous proof`. Each asserts `state` is unchanged by the gate.
  Also update the schema expectations and validator inputs in `protocol-chain.test.ts` (:289), which omit `head`.
- [ ] **Step 3: Run** `rtk proxy pnpm --filter @kumiai/hub-server run test:unit`. Expected: the new tests fail on missing `head`.
- [ ] **Step 4: Implement** the type, the schema, both stores, the gate and the DID pass-through. The unsupported-chain path keeps skipping these checks.
- [ ] **Step 5: Document** the field and its gate in the hub-protocol README, beside the existing node status text.
- [ ] **Step 6: Verify.** Unit suites for hub-protocol, hub-server, hub-store, hub-client, hub-tunnel and rpc pass. The repo-wide typecheck passes.
- [ ] **Step 7: Commit** `feat(hub-protocol): report each node's commit head in chain info`

---

### Task 2: Opaque recovery journal

The journal stays optional in this task, so behaviour does not change.

**Files:**
- Modify: `packages/rpc/src/recovery-journal.ts`, `packages/rpc/src/peer.ts`, `packages/rpc/src/index.ts`, `packages/rpc/src/host-boundary.ts`
- Create: `packages/rpc/src/recovery-record.ts`, `packages/rpc/test/recovery-record.test.ts`
- Modify: `packages/rpc-conformance/src/recovery-journal.ts`, `packages/rpc-conformance/README.md`, `packages/rpc-testing/src/memory-recovery-journal.ts`
- Migrate record literals and fingerprint assertions: `packages/rpc/test/recovery-journal.test.ts` (:29 compares fingerprints by reference and as text; compare bytes), `recovery-restart.test.ts`, `recovery-journal-conformance.test.ts`, `recovery-crash-boundaries.test.ts`, `recovery-owed-intent.test.ts`, `tests/integration/test/recovery-journal-restore.test.ts`

**Interfaces:**
- Produces, in `recovery-journal.ts`, the `RecoveryRecord`, `AbandonedPublication` and `RecoveryJournal` shapes of spec decision E, verbatim. The host contract never mentions kumiai content.
- Produces, in `recovery-record.ts`:

```ts
export type DelegatedAttempt = {
  chainID: string
  parent: string
  child: string
  rotation: Uint8Array
  delegation: Uint8Array
  notAfter: number
}
export type RecoveryAttempt = {
  expectedHead: string | null
  commit: Uint8Array
  epoch: number
  requestID: string
  request: Uint8Array
  freshIn: string | null
  delegated: DelegatedAttempt | null
}
export type OpenRecoveryRecord = RecoveryRecord & { attempt: RecoveryAttempt }
export function encodeRecoveryAttempt(attempt: RecoveryAttempt): Uint8Array
export function openRecoveryRecord(record: RecoveryRecord): OpenRecoveryRecord
export function encodeOwedIntent(intent: OwedEntriesIntent): Uint8Array
export function decodeOwedIntent(bytes: Uint8Array): OwedEntriesIntent
export function recoveryIdentity(commit: Uint8Array): Uint8Array
export class RecoveryRecordError extends Error { get publishID(): string | null }
```

**Decisions:**
- Both codecs are one version byte, `1`, followed by UTF-8 JSON with byte fields as base64url. Decoding rejects an unknown version, a missing or extra field, a wrong type, a non-integer or negative `epoch` or `notAfter`, and invalid base64url.
- `recoveryIdentity` is the raw SHA-256 of the commit. `digestAppliedCommit` keeps returning base64url text of the same digest.
- `openRecoveryRecord` validates the host envelope before anything branches on it: `publishID` is a non-empty string, `identity` is 32 bytes, `content` is bytes, `position` is null or a non-empty string, `fingerprint` is null or 32 bytes, and `abandoned` is a boolean. A fingerprint without a position, or `abandoned` without a position, is refused.
- `openRecoveryRecord` also rejects a record whose `identity` differs from `recoveryIdentity(attempt.commit)`. Every failure is `RecoveryRecordError` with the record's `publishID` and the cause. A malformed intent throws it with `publishID: null`.
- `recoveryAdoptionFingerprint` returns `Uint8Array`. Fingerprints and identities compare by bytes, never with `===`. This includes the memory journal's duplicate check and its abandoned list.
- Positions compare as plain strings and sort in hub order.
- Reads return copies. Changing a returned array does not change the stored row.
- `host-boundary.ts` copies byte arguments before the host receives them, if it does so for other ports. Follow the existing pattern.

- [ ] **Step 1: Write the failing codec tests**: `an attempt round trips with and without delegated bytes`; `an unknown version is refused with the publishID`; `a record whose identity is not its commit digest is refused`; `a missing, extra or mistyped content field is refused` (table); `a malformed envelope is refused` (table: each field mistyped, a fingerprint without a position, abandoned without a position); `an intent round trips with and without bootstrap entries`; `an unknown intent version is refused`.
- [ ] **Step 2: Restate the journal contract** over bytes, keeping each existing rule. Add: `content and identity are returned byte for byte`, using content that is not valid UTF-8; `an abandoned record stays readable until clear or a put with another publishID`; `markAbandoned remembers the identity with the position`; `forgetAbandonedBefore compares positions as strings`; `a returned array does not alias the stored row`.
- [ ] **Step 3: Run** `rtk proxy pnpm --filter @kumiai/rpc run test:unit`. Expected: the new tests fail.
- [ ] **Step 4: Implement** the types, codecs, memory journal and the `peer.ts` call sites. `peer.ts` opens a record once after `get()` and works on `OpenRecoveryRecord`.
- [ ] **Step 5: Document** the host rules of decision E in the rpc-conformance README: string positions from one hub, abandoned is not closed, atomic and durable writes, no co-commit with the commit journal, and deletion when the group is left or removed.
- [ ] **Step 6: Verify.** rpc, rpc-conformance, rpc-testing and mls-rpc unit suites pass. The repo-wide typecheck passes.
- [ ] **Step 7: Commit** `feat(rpc)!: store recovery records as opaque content`

---

### Task 3: Recovery journal required

**Files:**
- Modify: `packages/rpc/src/peer-types.ts`, `packages/rpc/src/peer.ts`, `packages/rpc/README.md`
- Delete: `packages/rpc/test/recovery-journal-absent.test.ts`
- Modify: `packages/rpc/test/fixtures/peer.ts` (remove the `null` option), and every test or integration fixture the typecheck reports

**Interfaces:**
- Produces: `GroupPeerMLSParams.recoveryJournal: RecoveryJournal`. The variant without MLS keeps `recoveryJournal?: undefined`.

**Decisions:**
- Delete every `recoveryJournal == null` and `!= null` branch reached only with MLS. Expected sites are in `replayJournal`, `finalizeBootstrap`, `attemptBody`, `runRecovery` and the intent load. Keep a check only where the peer may have no MLS port at all.
- The deleted test asserted that retry publishes twice without a journal. That behaviour is removed, and existing restart tests pin the replacement. Any other test that omitted the journal gets a memory journal. Do not weaken an assertion to make it pass. Report any test whose expected outcome changes.

- [ ] **Step 1: Make the field required and run the repo-wide typecheck.** Record each reported site in the task report as "deleted" or "given a memory journal".
- [ ] **Step 2: Delete the branches and migrate the sites.**
- [ ] **Step 3: Check** that `rtk grep -nE "recoveryJournal (==|!=) null|recoveryJournal\\?\\." packages/rpc/src/peer.ts` lists only sites reachable without MLS, and justify each in the report.
- [ ] **Step 4: Update the README** to state that the port is required and what it stores.
- [ ] **Step 5: Verify.** rpc, mls-rpc and integration unit suites pass. The repo-wide typecheck passes.
- [ ] **Step 6: Commit** `feat(rpc)!: require a recovery journal on MLS peers`

---

### Task 4: Delegation in the MLS recovery exchange

**Files:**
- Create: `packages/mls/src/hub-delegation.ts`
- Modify: `packages/mls/src/recovery.ts`, `packages/mls/src/index.ts`, `packages/mls/README.md`
- Modify: `packages/mls-rpc/src/hub-signing.ts` (`signHubDelegationForHandle` delegates to the new function)
- Modify: `packages/mls-rpc-testing/src/bound-author.ts`
- Test: `packages/mls/test/recovery-delegation.test.ts` (new), `packages/mls/test/recovery.test.ts`, `tests/integration/test/bound-author.test.ts`

**Interfaces:**
- Produces:

```ts
export type SignHubDelegationParams = {
  handle: GroupHandle
  chainID: Uint8Array
  delegateKey: Uint8Array
  requesterDID: string
  notAfter: number
  nonce: Uint8Array
}
export type HubDelegation = {
  epoch: number
  parent: Uint8Array
  parentKey: Uint8Array
  signed: SignedHubStatement
}
export function signHubDelegation(params: SignHubDelegationParams): Promise<HubDelegation>

export const RECOVERY_DELEGATION_LIFETIME_SECONDS = 600
export type RecoveryDelegation = {
  chainID: Uint8Array
  parent: Uint8Array
  parentKey: Uint8Array
  delegation: Uint8Array
  notAfter: number
}
```

- `createRecoveryRequest` params gain `delegateKey?: Uint8Array`. `VerifiedRecoveryRequest` gains `delegateKey: Uint8Array | null`.
- `SealGroupInfoParams` gains `now?: () => number`, in milliseconds, default `Date.now`.
- `OpenSealedGroupInfoParams` gains `delegateKey?: Uint8Array`, the rejoiner's `J_pub`. `RecoveryGroupInfo` gains `delegated: RecoveryDelegation | null`.
- `SealedGroupInfoError` gains the reason `'invalid-delegation'`.

**Decisions:**
- `signHubDelegationForHandle` keeps its `HubEpochSignature` result. It maps `epoch`, `parent` to `node`, and `signed`, and drops `parentKey`. The `GroupCrypto` port does not change.
- Wire fields: request payload `delegateKey` (multibase Ed25519). Attestation payload `delegation` (base64url of the encoded signed container) and `parentKey` (multibase).
- `verifyRecoveryRequest` refuses a `delegateKey` that is not a valid 32-byte Ed25519 public key, with reason `malformed`. Use hub-chain's `assertHubPublicKey`.
- `sealGroupInfo` runs the group and membership checks immediately after it verifies the request, before it exports the GroupInfo or signs anything. Extract them from `sealToRequest` into one function that both call. The ledger reply keeps its current `requireMember` behaviour.
- The responder includes both fields exactly when the request has `delegateKey` and its group has a hub anchor. Otherwise it includes neither.
- `sealGroupInfo` compares the exported GroupInfo's epoch with `HubDelegation.epoch` and throws when they differ.
- Opener rules, in order. The attestation signature is verified first, as today. One field without the other is refused. Either field without a local `delegateKey` is refused. A local `delegateKey` without both fields is refused. Then `parent = deriveNodeID({ chainID, publicKey: parentKey })`, with `chainID` from the handle's own hub anchor, and the delegation must verify under `parentKey`, name that `parent`, name that `chainID`, name the rejoiner's normalised DID, and carry its own `J_pub`.
- The nonce is 32 random bytes, through the same random source the module uses for other values.
- `boundAuthor` gains `hub?: { anchor: HubAnchorKeys; epochKey: () => Promise<{ secretKey: Uint8Array; publicKey: Uint8Array }> }`. It builds the two fields itself, without calling `signHubDelegation` or `sealGroupInfo`, so a shared mistake cannot pass.

- [ ] **Step 1: Write the failing tests** in `recovery-delegation.test.ts`, using a hub-anchored group:

```ts
test('a request with a delegate key receives a delegation for the responder epoch')
// delegated.parent equals deriveNodeID over the responder's deriveHubEpochKey
// delegated.notAfter === Math.floor(now / 1000) + 600
test('a request without a delegate key receives neither field')
test('a responder without a hub anchor returns neither field and the requester refuses it')
test.each([...])('refuses a reply with %s')
// only delegation; only parentKey; both without a requested delegate key
test.each([...])('refuses a delegation that %s')
// fails under parentKey; names another node; names another chain; names another DID; carries another key
test('a non-member is refused before anything is signed')
test('a request for another group is refused before anything is signed')
// both: identity.signToken is never called, and the handle's exporter is never asked for the hub epoch key
test('a malformed delegate key is refused')
test('refuses to seal when the group advances between export and signing')
```

- [ ] **Step 2: Write the failing interop test** in `bound-author.test.ts`: `an independent responder's delegated reply opens`, and `a delegated request verifies for an independent responder`.
- [ ] **Step 3: Run** `rtk proxy pnpm --filter @kumiai/mls run test:unit`. Expected: the new tests fail.
- [ ] **Step 4: Implement.** Zero each derived secret key in `finally`.
- [ ] **Step 5: Document** the exchange and the clock budget in the mls README: a responder clock up to 300 seconds ahead of the hub works, or up to 600 seconds behind minus delivery time. Larger skew is refused, and retrying does not repair it.
- [ ] **Step 6: Mutation check.** Remove each of the five opener checks in turn, confirm exactly its test fails, and restore it. Record the result in the report.
- [ ] **Step 7: Verify.** mls, mls-rpc and integration unit suites pass. The repo-wide typecheck passes.
- [ ] **Step 8: Commit** `feat(mls): delegate the recovery rotation to the requester`

---

### Task 5: Rejoiner key, target key and delegated signer

**Files:**
- Modify: `packages/rpc/src/crypto.ts`, `packages/rpc/src/host-boundary.ts`, `packages/rpc/src/index.ts`, `packages/rpc/src/peer.ts` (the two `createRecoveryRequest` calls only)
- Modify: `packages/mls-rpc/src/mls.ts`, `packages/mls-rpc/src/hub-signing.ts`
- Modify: `packages/rpc-conformance/src/group-mls.ts`, `packages/rpc/test/fixtures/memory-group-mls.ts`
- Test: `packages/mls-rpc/test/recovery-delegated-signer.test.ts` (new), `packages/rpc/test/host-boundary.test.ts`

**Interfaces:**
- Consumes: Task 4's `createRecoveryRequest({ delegateKey })`, `openRecoveryGroupInfo({ delegateKey })` and `RecoveryDelegation`.
- Produces, in `crypto.ts`:

```ts
export type PendingRecoveryDelegation = {
  chainID: Uint8Array
  parent: Uint8Array
  child: Uint8Array
  childKey: Uint8Array
  delegation: Uint8Array
  notAfter: number
}
export type PendingRecovery = {
  // existing members unchanged
  delegated: PendingRecoveryDelegation | null
  signRotation(transcript: RotationTranscript): Promise<SignedRotation>
  onDiscarded(): void
}
// GroupMLSCreateRecoveryRequestParams gains:
purpose: 'rejoin' | 'ledger'
// GroupMLS gains:
discardRecoveryRequest(requestID: string): void
```

**Decisions:**
- `signRotation` and `onDiscarded` are top-level members, because the host boundary wraps only top-level members. A function nested inside `delegated` would escape it. Add `signRotation: 'host'`, `onDiscarded: 'host'` and `delegated: 'data'` to `pendingRecoveryHostMembers`, and `discardRecoveryRequest` to `mlsHostMembers`.
- `createRecoveryRequest` generates `J` only for `purpose: 'rejoin'` on a handle with a hub anchor. `ensureLedger` passes `'ledger'`, so a ledger request never carries a delegate key. It keeps `J` beside the ephemeral key in `createRecoveryPending`. Removing the entry zeroes both keys.
- `createRecoveryRequest` owns `J` from generation until the entry is stored, and zeroes it when request signing or storing throws.
- `applyRecovery` takes only `J` out of the store. The ephemeral key stays until its current release point, because `openRecoveryVerdict` still needs it. From then on the delegated signer owns `J`. `applyRecovery` zeroes it when it returns null, returns `renewalRequired`, or throws. The existing recovery-signer checks and join order stay.
- `discardRecoveryRequest` is idempotent, and a no-op for an unknown ID.
- The delegated signer checks, before it signs: not closed; the transcript's `chainID` is the delegation's; the transcript's `committerDID` is the candidate's own normalised DID. It signs with `J`: `parent` from the delegation, `epoch` and `childKey` from the candidate, and `handover: null`. It returns the same `SignedRotation` shape as `createRotationSigner`.
- `signRotation` works once. It claims the key synchronously, before its first `await`, so a concurrent second call rejects. A discard during signing makes the signing call reject. It zeroes `J` in `finally`, whether or not signing succeeds. `onDiscarded` and `onAccepted` close the signer and zero `J`.
- For an unanchored group `delegated` is null, and `signRotation` rejects with an error that names the missing delegation.
- The memory double implements the whole exchange with its fake signatures: the same field presence rules, the same refusals, one-use signing and discard. It must refuse at least what the real port refuses.

- [ ] **Step 1: Write the failing contract cases** in `group-mls.ts`, for a hub-anchored fixture: `a recovery exposes its delegated parent and child`, with the child equal to `deriveNodeID` over the accepted candidate's hub epoch key; `a delegated rotation verifies under the delegate key`; `a delegated rotation signs once`; `a discarded recovery cannot sign`; `a discarded request cannot be applied`; `an unanchored recovery carries no delegation`. A fixture without a hub anchor runs only the last one.
- [ ] **Step 2: Write the failing unit tests** in `recovery-delegated-signer.test.ts` for both crypto paths: the real hub chain service accepts the signed rotation and delegation; `J` bytes are all zero after signing, discard, acceptance, a failed application, a renewal-required application, request discard, replacement by a new request, and a request whose signing fails. Two concurrent `signRotation` calls produce one signature. A discard during signing rejects the call. A ledger request carries no delegate key. Observe the key through an injected key source on the owning module's params, not by reaching into internals.
- [ ] **Step 3: Write the failing boundary test**: after the peer's boundary closes, `signRotation` and `onDiscarded` on a wrapped pending recovery both reject, while `boundary.cleanup(() => raw.onDiscarded())` runs.
- [ ] **Step 4: Run** `rtk proxy pnpm --filter @kumiai/mls-rpc run test:unit`. Expected: the new tests fail.
- [ ] **Step 5: Implement** the port types, real port, signer and double. Migrate every `createRecoveryRequest` caller in the repository to the required `purpose`, including the parameter type and calls in `packages/rpc-conformance/src/group-mls.ts` (:124, :1576, :1652-1709): `'ledger'` only for ledger gathering, `'rejoin'` for recovery.
- [ ] **Step 6: Verify.** mls-rpc, rpc, rpc-conformance and mls-rpc-testing unit suites pass. The repo-wide typecheck passes.
- [ ] **Step 7: Commit** `feat(mls-rpc): sign recovery rotations with a delegated key`

---

### Task 6: Delegated live publication

**Files:**
- Create: `packages/rpc/src/recovery-publication.ts`, `packages/rpc/test/recovery-publication-delegated.test.ts`, `packages/rpc/test/fixtures/delegated-recovery.ts`
- Modify: `packages/rpc/src/peer.ts` (`attemptBody`, `requestGroupInfo` exits, `dispose`), `packages/rpc/src/recovery-record.ts`, `packages/rpc/src/index.ts`

**Interfaces:**
- Consumes: `HubChainCapability.info` with `head` (Task 1), `RecoveryAttempt` (Task 2), `PendingRecovery.delegated`, `signRotation`, `onDiscarded` and `discardRecoveryRequest` (Task 5).
- Produces:

```ts
export type PublishDelegatedAttemptParams = {
  record: OpenRecoveryRecord
  chain: HubChainCapability
  publish: () => Promise<{ sequenceID: string }>
}
export type DelegatedPublication = { kind: 'accepted'; position: string } | { kind: 'refused' }
export function publishDelegatedAttempt(
  params: PublishDelegatedAttemptParams,
): Promise<DelegatedPublication>
export class RecoveryConsistencyError extends Error {
  get publishID(): string
  get child(): string
}
```

**Decisions:**
- `publishDelegatedAttempt` implements decision D, steps 1 to 5, and nothing else. `accepted` is step 2. `refused` means the hub has not accepted this attempt and the spec allows clearing it. Every "keep the record" case throws the original error. The second invalid statement with the child present throws `RecoveryConsistencyError`. It never touches the journal.
- `HUB_INVALID_STATEMENT` triggers `chain.info({ chainID, nodes: [parent, child] })`. A failed lookup throws the lookup error. A reply without an entry for the child counts as a failed lookup, not as a null child. A null child is `refused`. A present child means exactly one more `publish()`. On that second call, success is `accepted`, an invalid statement throws `RecoveryConsistencyError`, and every other failure, including head mismatch and superseded, is thrown so that the record is kept. The next pass classifies it again from the first publish.
- Classify errors with `hubErrorCodeOf`, not by message.
- `publish` is one closure in `peer.ts`, shared with Task 7: the bound topic `deriveBoundTopicID({ chainID, tag: commitTopicID })`, the framed commit, `retain: 'log'`, the saved `expectedHead` and `publishID`, and `transition: { rotation, handover: null, delegation }`.
- Live order in `attemptBody` for a hub-anchored group:
  1. Throw before any group-info request when `mux.chain` is undefined.
  2. Skip `readCommitHead` and both `reconcileCommits` calls. Still set `healRequested = false` where the first call is skipped.
  3. Request and apply the reply as today.
  4. Call `chain.info` for the delegated parent. A parent whose state is not `live` counts as a refusal: discard the pending recovery and continue the loop. Use its `head` as `expectedHead`, including null.
  5. Choose the `publishID` and sign the rotation. The transcript names the bound topic, the local DID, `expectedHead` and `publishID`.
  6. `recoveryJournal.put` with the exact signed bytes, then publish. Nothing is published before `put` resolves.
- On `refused`: await `retainUnadoptedIntent`, then clear the record, discard the pending recovery, set `pendingRecovery = null`, and continue with a fresh request. The existing live `lost` path does not retain the intent itself, so do not copy it.
- The `freshIn` guard does not apply to a hub-anchored group. It allows one fresh publication per session after an abandoned record, which would block recovery for good after two abandoned attempts. A hub-anchored attempt always stores `freshIn: null`, never sets `freshSpent`, and an abandoned record never stops the next attempt. Unanchored groups keep the guard and its tests.
- Refusals, non-live parents and superseded confirmations share one counter per `attemptBody`. The third returns `failed('unconfirmed', { advisory: [] })`, which arms the existing backoff. The limit is per pass: a lasting cause such as clock skew is retried on each later backoff pass, at the backoff cap.
- One function, `blockRecovery(error)`, handles both blocking error types for live publication and, in Task 7, for reconciliation. It stores the error, keeps the durable record, sets `pendingRecovery` and `openRecoveryRecord` to null, and clears the recovery timer. `attemptBody` then throws the stored error and emits `failed` with reason `error`, without calling `retryRecovery()`. Automatic recovery does not start while blocked. `recover()` lifts a consistency block before it runs.
- The live path of a hub-anchored group never calls `lookupRecordSuccessor`. Task 7 replaces the call in reconciliation. No production group is hub-anchored in between. A group without a hub anchor keeps its current code path unchanged.
- Every exit between creating the request and applying it calls `port.discardRecoveryRequest(requestID)`: timeout, publish failure, disposal and throw. Every exit after applying and before signing discards the pending recovery.
- Cleanup must not go through wrapped objects: a wrapped member rejects once the boundary is closed, even inside `boundary.cleanup`. Follow the commit path (`pendingCommitDiscards`): capture the raw MLS port before `wrapPeerHost` and the raw pending recovery before `wrapPendingRecovery`, register one idempotent discard per owner, and run it as `boundary.cleanup(() => raw.onDiscarded())`. `dispose` runs every registered discard.
- When request creation or application settles after disposal, its late result is discarded the same way.

- [ ] **Step 1: Write the fixture**: a scripted hub with a chain capability whose `publish` and `info` results are queued per call, and which records every call in order. It is stricter than the real hub: an unscripted call throws.
- [ ] **Step 2: Write the failing classification tests** against `publishDelegatedAttempt`:

```ts
test('accepts and returns the position')
test.each(['HUB_HEAD_MISMATCH', 'HUB_SUPERSEDED'])('%s refuses without a lookup')
test('an invalid statement with an unknown child refuses')
test('an invalid statement with a known child replays the same bytes once')     // publish called twice, info once
test('a second invalid statement with a known child raises a consistency error')
test('a failed lookup keeps the attempt')
test('a lookup reply without the child keeps the attempt')
test.each(['HUB_HEAD_MISMATCH', 'HUB_SUPERSEDED'])('%s on the second replay keeps the attempt')
test.each(['HUB_NODE_UNKNOWN', 'HUB_RATE_LIMITED'])('%s keeps the attempt')
test('a transport failure keeps the attempt')
```

- [ ] **Step 3: Write the failing live tests** through a peer:

```ts
test('a delegated recovery reads no commit frame before it publishes')
// recorded hub calls on the commit topic contain no fetch before the publish
test('the record is durable before the publish and holds the published bytes')
test('the rotation names the bound commit topic and the parent head')
test('a parent that is not live starts a fresh request without publishing')
test('a head mismatch clears the attempt, keeps the intent and uses a fresh delegation')
test('three refusals end the attempt with backoff')
test('two accepted and abandoned attempts do not stop a third')
test('superseded confirmations count towards the refusal limit')
test('a live consistency error blocks recovery, arms no timer and lets commits apply')
test('a hub-anchored group without a chain capability sends no group-info request')
// also with an incomplete ledger: the ledger request is sent, the group-info request is not
test.each([...])('%s discards the delegate key')
// request timeout; request publish failure; failed application; non-live parent; failed lookup;
// disposal while creating the request, waiting for the reply, applying it, looking up the parent, and signing
test('disposal while signing never publishes')
test('a group without a hub anchor publishes without a transition')
```

- [ ] **Step 4: Run** `rtk proxy pnpm --filter @kumiai/rpc run test:unit`. Expected: the new tests fail.
- [ ] **Step 5: Implement** `publishDelegatedAttempt`, then the live path.
- [ ] **Step 6: Verify.** rpc, mls-rpc and rpc-conformance unit suites pass. The repo-wide typecheck passes.
- [ ] **Step 7: Commit** `feat(rpc): publish delegated recovery commits`

---

### Task 7: Restart, expiry and blocked records

**Files:**
- Modify: `packages/rpc/src/peer.ts` (`reconcileRecoveryRecord`, intent load, `attemptBody`), `packages/rpc/README.md`
- Test: `packages/rpc/test/recovery-restart-delegated.test.ts` (new), `packages/rpc/test/recovery-crash-boundaries.test.ts`

**Interfaces:**
- Consumes: `publishDelegatedAttempt` and the shared `publish` closure (Task 6), `openRecoveryRecord` and `RecoveryRecordError` (Task 2).

**Decisions:**
- For a hub-anchored group, `reconcileRecoveryRecord` replaces `lookupRecordSuccessor` with replay. A record that already has a position skips the replay and uses it. Everything after the position is known is unchanged: a matching fingerprint completes adoption, and anything else is decision C, abandoned at that position.
- A hub-anchored group whose record has `delegated: null`, or an unanchored group whose record has `delegated` set, is a `RecoveryRecordError`.
- On `refused`: `retainUnadoptedIntent`, then clear the record. The next recovery starts with a fresh request and delegation.
- Errors that keep the record propagate as they do today from a failed replay publish, so the existing retry applies.
- `RecoveryRecordError` and `RecoveryConsistencyError` do not propagate from reconciliation. It calls `blockRecovery` (Task 6) and returns false, so commits and catch-up continue.
- A malformed record is read again on each reconciliation, so a host that repairs or removes the row lifts the block without a restart. A consistency block lifts when the consumer calls `recover()`, or on restart. While it holds, reconciliation does not replay the record or call the hub for it. Neither block ever clears, replaces or overwrites the row.
- A malformed intent blocks recovery the same way. The startup load catches only `RecoveryRecordError`, so `ready` still resolves and the lanes start. A storage failure still rejects, as today. While blocked, each reconciliation reads the intent again, and a successful read or a removed row fills the in-memory mirror and lifts the block. Until then `updateIntent` rejects without writing, and `drainOwed` returns an empty list.
- Blocks are kept per source: record, intent and consistency. Repairing one source clears only its own block, and recovery runs only when none is set. The record block is thrown first, then consistency, then intent.
- The classifier's open-record check compares commit digests. A blocked record supplies no digest, so frames are classified as if no record were open.

- [ ] **Step 1: Write the failing restart tests**, each starting a new peer over a stored record:

```ts
test('restart replays the exact signed bytes before any other hub call')
test('restart after notAfter completes the replay of an accepted attempt')
test('an accepted attempt without a matching fingerprint is abandoned at its position')
test('an accepted attempt with a matching fingerprint completes adoption')
test('an expired attempt the hub never accepted is cleared and recovery starts fresh')  // intent kept
test('a superseded parent clears the attempt and keeps the intent')
test('a failed lookup keeps the record')
test('an invalid statement whose child is this attempt resolves on the second replay')
test('a record with a position is not published again')
test('a consistency error blocks recovery, keeps the record and lets commits apply')
test('recover() retries after a consistency error')
test('an unknown content version blocks recovery with the publishID and lets commits apply')
test('removing a malformed record lifts the block without a restart')
test('a malformed intent blocks recovery, is never overwritten and lets commits apply')
test('repairing a malformed intent on the same peer lifts the block and restores the owed entries')
test('a malformed envelope blocks recovery without a publish or an abandonment')
test('with a malformed record and a malformed intent, repairing one keeps the other block')
test('a blocked recovery arms no timer')
```

- [ ] **Step 2: Extend the crash tests** for a hub-anchored group with a crash after `put` and before publish, after the hub accepts and before `markPublished`, and after `markPublished` and before local adoption. Each restart ends with exactly one accepted child for that `publishID`.
- [ ] **Step 3: Run** `rtk proxy pnpm --filter @kumiai/rpc run test:unit`. Expected: the new tests fail.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Mutation check.** Remove, in turn, the null-child condition, the single-replay limit and the record-position skip. Confirm a test fails for each, and restore it. Record the result in the report.
- [ ] **Step 6: Document** in the rpc README both blocking errors, what the host may do about each, and that a refused attempt is retried with a fresh delegation.
- [ ] **Step 7: Verify.** rpc unit suite passes. The repo-wide typecheck passes.
- [ ] **Step 8: Commit** `feat(rpc): resolve delegated recovery attempts after restart`

---

### Task 8: Real hub integration and release notes

**Files:**
- Create: `tests/integration/test/delegated-recovery.test.ts`, `tests/integration/test/fixtures/delegated-recovery.ts`
- Modify: `tests/integration/test/recovery-journal-restore.test.ts`, `docs/agents/architecture.md`
- Create: `.changeset/delegated-recovery.md`, following the format of `.changeset/durable-controller-adoption.md`
- Commit with this task: `docs/agents/plans/backlog/2026-12-11-topic-fetch-store-byte-limit.md` and the PR 5 additions in `docs/agents/plans/next/2026-12-09-spec-h-slice-3-peer-integration.md`

**Decisions:**
- Genesis `commitTag` equals `commitTopic(recoverySecret)`, `rendezvousTag` equals the current rendezvous topic, and `rendezvousKey` is the derived rendezvous key.
- The fixture's hub wrapper maps local and bound topic IDs both ways, as `peerFixture` does in `chain-transport.test.ts`, including `transition.topicID` in `processCommit`. A publish already addressed to a bound ID passes through unmapped. Extract the mapping into the fixture file instead of copying it.
- The rejoiner proves only at rendezvous. The test asserts that the hub refuses its commit-topic fetch, so the authority limit is real.
- PR 4 does not prove after rejoin. The harness proves at the child and then calls `peer.reauthorize()`.
- The hub clock is injected for skew tests.

- [ ] **Step 1: Write the tests** against the real hub and real MLS handles:

```ts
test('a rejoiner with only rendezvous authority recovers')
test('the rejoiner receives the next commit after it proves and reauthorises')
test('a rejoiner recovers from a live unadopted parent that has an abandoned child')
// root -> A, where A is live and adopted by nobody; the abandoned child is under A
// the second attempt's expectedHead is the abandoned child's sequenceID
test('a rejoiner recovers again after another member adopted its abandoned child')
test('a late landing nobody adopted is followed by a sibling')
test('a late landing another member adopted is followed by recovery from the new epoch')
test('restored real handles replay an accepted attempt after notAfter')
test.each([...])('a responder clock %s is accepted')          // 300 s ahead; 600 s behind, with immediate delivery
test.each([...])('a responder clock %s is refused and backs off')   // 301 s ahead; 601 s behind
test('a refused rejoin leaves the other members able to commit')
```

- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/integration-tests run test:unit`. A failure here is a defect in an earlier task. Diagnose it and fix it in the owning package, with a test there.
- [ ] **Step 3: Update** `docs/agents/architecture.md` where it describes recovery and the journal port. Write the change intent: patch entries for every published package changed, naming the required `RecoveryJournal` and its opaque shape as breaking.
- [ ] **Step 4: Check** that no file this branch adds or changes mentions `docs/superpowers`, apart from files in `docs/superpowers` itself.
- [ ] **Step 5: Commit** `test(integration): recover through a delegated rotation`

---

## Final gate

Request the heavy-run slot and wait for the go before the first two commands.

1. `rtk proxy pnpm run build`, then `rtk proxy pnpm exec turbo run test:types test:unit --force`. The summary shows `Cached: 0`. Known timing failures on main are compared by name with a main run. Any other failure blocks.
2. `rtk proxy pnpm run lint` leaves no diff.
3. Whole-branch review for hacks, escapes and shortcuts, plus one blind review briefed with questions only.
4. Ask the user before any push or pull request.

## Not in this plan

PR 5 owns registration, binding, the four bound lanes, proving after rejoin, and the two mux changes listed in the slice 3 plan. Kubun implements the journal port through the milestone sync session.
