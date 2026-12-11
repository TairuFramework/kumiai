# Spec H slice 3 PR 3 - durable controller adoption

Date: 2026-12-11. Design only. The slice 3 user rulings and decisions remain authoritative.
Premise audit: `.superpowers/adoption-premises.md`. Paths below are repository-relative.

## Goal and boundary

Provide a standalone, per-group adoption coordinator in `@kumiai/rpc`, exercised with real MLS handles and a real hub. An adoption obligation survives commit-journal clearance and process restart; reconciliation establishes whether it is owed before requesting any signature. Controller secrets stay with the host.

PR 3 exports the host ports, notices and coordinator. It does not construct or wire a coordinator in `createGroupPeer`, activate bound topics, change commit execution, add registration, or alter unanchored groups. Existing MLS controller reading, witness classification, handover builders and rotation signing are reused. No new MLS cryptography is required in mls-rpc.

PR 4 owns delegated recovery, required opaque `RecoveryJournal` records and delegation expiry. PR 5 owns creation and registration, bound lanes and binding, signing before journal/anchor writes, proof persistence in `AnchorSlot.proved`, anchored-frame metadata enforcement, peer publication gating, journal refusal handling, strand/recovery integration and all nine peer scenarios. PR 3 defines the seams and tests their ordering in a harness, without pretending those peer changes already exist.

## Exact public surface

All new types below and `createAdoptionCoordinator` belong to `@kumiai/rpc`; export them from its ordinary entry point. `CommitJournal`, `GroupMLS` and `HubController` already belong there. `HubChainCapability` stays in hub-tunnel; `HubStatement` and its codecs stay in hub-chain. No dependency from rpc to mls-rpc is introduced.

```ts
export type ControllerKey = { alg: 'Ed25519'; bytes: Uint8Array }
export type ControllerSignature = { alg: 'Ed25519'; bytes: Uint8Array }
export type AdoptionRecord = {
  publishID: string
  audience: string
  parentNodeID: string
  childNodeID: string
  parentEpoch: number
  signerKey: ControllerKey | null
  signerIndex: number
  handover: { index: number; successorKey: ControllerKey } | null
}
export type AdoptionObligations = {
  put(record: AdoptionRecord): Promise<void>
  list(): Promise<Array<AdoptionRecord>>
  clear(publishID: string): Promise<void>
}
export type ControllerSignRequest = {
  groupID: string
  publishID: string
  genesisKey: ControllerKey
  controllerKey: ControllerKey
  statement: Uint8Array
  signal?: AbortSignal
}
export type ControllerSigner = {
  controllerKey(params: { genesisKey: ControllerKey }): Promise<ControllerKey>
  signController(request: ControllerSignRequest): Promise<ControllerSignature | null>
}
export type SecurityNoticeContext = {
  groupID: string
  chainID: string
  audience: string
}
export type SecurityNotice = SecurityNoticeContext & (
  | { kind: 'forkDetected'; parentNodeID: string; childNodeID: string;
      adoptedChildNodeID: string | null }
  | { kind: 'superseded'; nodeID: string }
  | { kind: 'controllerMismatch'; hubIndex: number; localIndex: number;
      hubKey: ControllerKey | null; localKey: ControllerKey | null }
  | { kind: 'epochKeyMismatch'; nodeID: string | null }
  | { kind: 'rollbackSuspected'; nodeID: string; epoch: number }
  | { kind: 'controllerAdoptionPending'; publishID: string;
      parentNodeID: string; childNodeID: string;
      controllerKey: ControllerKey | null;
      reason: 'noSigner' | 'noController' | 'deferred' | 'failed' | 'otherHub' }
)
export type OnSecurityNotice = (notice: SecurityNotice) => void | Promise<void>
export type ProvedPosition = {
  audience: string; chainID: string; nodeID: string; epoch: number
}
export type AdoptionTrigger = 'startup' | 'reconnect' | 'adoptedRotation' | 'hostRequest' | 'timer'
export type AdoptionState = 'reconciling' | 'ready' | 'blocked' | 'stranded' | 'disposed'
export type AdoptionResult = { state: AdoptionState; pending: number }
export type CreateAdoptionCoordinatorParams = {
  groupID: string
  genesisKey: ControllerKey
  obligations: AdoptionObligations
  journal: CommitJournal
  mls: Pick<GroupMLS, 'hubController'>
  chain: () => HubChainCapability | undefined
  runInLane: <T>(work: () => Promise<T>) => Promise<T>
  replayJournal: (params: { signal: AbortSignal }) => Promise<void>
  catchUp: (params: { signal: AbortSignal }) => Promise<'complete' | 'stranded'>
  readProved: () => Promise<ProvedPosition | null>
  signer?: ControllerSigner
  onSecurityNotice?: OnSecurityNotice
  onError?: (params: { error: unknown; trigger: AdoptionTrigger }) => void
  signal?: AbortSignal
}
export type AdoptionCoordinator = {
  reconcile(params: { trigger: AdoptionTrigger }): Promise<AdoptionResult>
  checkInLane(params: { trigger: AdoptionTrigger }): Promise<AdoptionResult>
  state(): AdoptionState
  dispose(): void
  drained(): Promise<void>
}
export declare function createAdoptionCoordinator(
  params: CreateAdoptionCoordinatorParams,
): AdoptionCoordinator
```

Keys and signatures are algorithm-tagged from the start. Reject unknown algorithms at runtime, invalid Ed25519 public keys and signatures other than 64 bytes. A genesis public key uses the same tag but never authorises controller signing. `controllerKey` is reserved for PR 5 creation; reconciliation never calls it to discover or replace authority. A host unable to sign the requested controller returns `null`.

IDs are canonical base64url node/chain IDs, with `deriveChainID`, `deriveNodeID`, `toB64U` and `fromB64U`; key bytes are raw Ed25519 public keys. A record is per group; the coordinator derives its chain from the immutable genesis key. `signerIndex` is the verified parent controller index, not `controllerSeq`; for a controller-less anchor use `signerKey: null`, `signerIndex: 0`, `handover: null`. `parentEpoch` supports rollback comparisons without decoding a cleared journal; the child epoch is `parentEpoch + 1` (enforced by `packages/hub-server/src/chain.ts:298`). Validate both as safe non-negative integers.

`put` is durable, insert-or-identical for a publish ID; conflicting content rejects. `list` returns isolated records with no ordering promise; `clear` is durable, idempotent and scoped to its publish ID. Copy arrays and all nested bytes on both boundaries. The store never retains secret keys, signer closures, signatures, retry counters or notices. One designated peer owns the group's stores; independent peers must not share them concurrently. The host retains every controller key for the life of the group.
`controllerKey` persists its secret before returning and returns the same key for a repeated genesis key, including after restart.

`SecurityNotice` is a host-wide contract, not a promise that this coordinator detects all six kinds. PR 5 supplies fork, superseded and epoch-key notices from its other paths. Use existing `notifyHost` for callback safety; thrown or rejected callbacks cannot affect durable work. Notices are ephemeral; compare again after restart. Deduplicate blocking notices by condition, bounded by the records currently present; emit pending once per record per trigger, including timer triggers. No notices contain controller secrets.

## Write-ahead and crash windows

The PR 5 lane serialises this sequence with journal replay and obligation reconciliation; PR 3's harness must implement that same exclusion. Reconciliation must never see a transient record-only stage and classify it as never published.

1. Choose `publishID` and `expectedHead`, call the pending commit's `signRotation`, and snapshot verified parent controller/history plus the returned handover. Only the committer creates obligations, only when `hubWitness?.needsController === true`.
2. Durably `obligations.put(record)` before `journal.put(entry)`. Put encoded rotation, separate handover and delegation bytes in the existing `entry.transition`. Both writes precede publication and any anchor `slot.put`/save or handle adoption. Do not require a cross-store transaction.
3. Publish, `journal.markAccepted`, run `onAccepted`/`adoptJournalled` through anchor repair, persist the proved child position, then clear the journal. Trigger adoption immediately after local acceptance in the same foreground operation. Adoption-store clearance is independent and follows reconciliation, not journal clearance.
4. Definite `HeadMismatch`: clear journal first, then the matching obligation; discard the pending signer using existing `onDiscarded`. Unknown publication outcomes retain both. PR 5 must apply this cleanup to normal and replay paths.

| Crash window | Durable remainder and restart |
| --- | --- |
| Before obligation put | No obligation or publication. |
| After obligation, before journal | Record only; live parent/missing child and no matching journal clears only after the proved-position check below. |
| After journal, before publish acknowledgement | Both survive; replay identical signed transition bytes before adoption. A lost acknowledgement may mean the hub already has the child. |
| After acceptance marker, before local adoption | Both survive; accepted journal branch repairs local MLS/anchor without signing a replacement rotation. |
| After journal clear, before controller submission | Record survives; reconcile, including proved-node lookup if the hub lost the child, then ask the current authorised signer if owed. |
| Control accepted, reply lost or record clear interrupted | Record survives; parent reports adopted child; consistency-check and clear without another signature. |
| HeadMismatch cleanup between the two clears | Record survives; missing child/no journal row applies the same proved-position check before clearing. |

If the obligation write fails, do not write the journal or publish. If journal writing fails, do not publish; retain the orphan until reconciliation. A failed store clear retains the obligation and reports an error. Failed or ambiguous observations never justify clearance; the hub status trust limit is stated below.

## Peer lane and three phases

The coordinator uses the peer lane for checks and submissions. It adds no mutex of its own. `runInLane(work)` enters the peer's existing whole serial operation, not a lock around selected callbacks. The harness supplies the same exclusion as PR 5's `runSerial`. Replay and catch-up run inside that **one** operation: separate `runSerial` calls reset `journalReplayed` (`packages/rpc/src/peer.ts:835`) and break catch-up's precondition.

- **Check, inside the lane:** compare controllers, replay the journal before catch-up, classify the table and perform safe clears. Produce immutable candidates for the records still owed, ordered by parentEpoch then publishID. `reconcile` enters through `runInLane`; a caller already in the lane calls `checkInLane`, which performs only this phase and schedules background continuation. Both resolve with the check result, without awaiting signing, submission or another queued pass. The requests are internal, not another host port.
- **Sign, outside the lane:** call the host once per record per pass, with at most one open request per group. Track it until settlement or disposal; ignore every late outcome. Give each request its own abort signal. Abort and ignore it when a check finds its record gone or its statement or key changed. If still owed, queue one replacement after the old request closes, without waiting for the timer. Each observed change permits at most one replacement; submission rechecks never start an automatic signing loop. Keep a reservation through submission. Later triggers still run checks but never start another signer for a reserved record; they emit pending with reason `deferred`. A signer may await a peer lane operation. Start signing only after the originating lane operation has exited; scheduling a microtask inside `checkInLane` alone does not establish that boundary. The background continuation awaits a no-op `runInLane` barrier, then invokes the signer outside it; no foreground entry waits for that barrier.
- **Submit, inside the lane:** re-enter with `runInLane`, reload the record, fetch fresh group info and repeat controller, history and that record’s row checks. Read the journal only when classification needs it. Use a constant number of hub calls, without replaying or scanning other duties. Discard the signature if record content, audience, current key/index, sequence or row changed; request fresh bytes on a later pass if still owed. After observed adoption, check the next owed record immediately. After null, throws or signer faults, continue the remaining records in the same pass. If unchanged, validate the signature, submit, then fetch fresh info and verify the adopted row and controller evidence before clearing. Every failed control also gets fresh reconciliation before any new signature. A malformed control reply remains a blocking AdoptionProtocolError when that reconciliation fails; report its recheck failure as the cause.

Store, replay, catch-up, MLS and proved-position callbacks execute in the lane and must not re-enter it. Replay and catch-up take the coordinator signal and must finish unwinding before the lane is released; never race a timeout against them or store writes. Existing store ports have no signal argument: wait for their promises to settle. Host notices use existing `notifyHost` safety and run outside the lane; never await a host callback while holding it.

State starts as `reconciling`, with no constructor I/O. Each check enters `reconciling`; `ready` permits publication and may include pending external adoption. `blocked`, `reconciling`, `stranded` and `disposed` prohibit new bound publication. PR 5 runs and awaits the startup check **before** `initControlLanes`/`buildEpoch` opens bound publication; it reads `state()` inside its lane before later publication. A failed comparison leaves `blocked`; authenticated refusal/removal yields `stranded` once to the peer's existing recovery path. A signer waiting outside the lane alone does not block publication after a successful check.

## Check and submission rules

1. Capture the live chain capability and normalised audience; missing capability is a configuration error, never unbound fallback. List records and read the journal. Startup, reconnect, adoptedRotation and hostRequest each make one group-level controller comparison even with no records (`info({ chainID })`); record lookups cannot substitute for that requirement. Unknown chain retains duties and follows unknown handling below.
2. Replay any journal with its exact signed bytes and accepted marker before ordinary catch-up, even with no obligation. For a matching accepted/adopted child, settle replay before validating its handover evidence. Reload records and info after replay or any callback that can change them. Replay once per lane operation; catch-up must reuse that operation, not enter a second lane. Never adopt local MLS from hub node status alone. HeadMismatch uses the ordered two-store cleanup above.
3. For each record fetch `info({ chainID, nodes: [p, c] })`, matching results by nodeID, not position. Missing/duplicate requested statuses, malformed indices or unsafe sequence numbers are protocol failures, not null statuses. Classify the row first: lost rows may clear without trusting the losing record's controller path. Complete the required group-level comparison before returning, even if all duties cleared; its failure blocks publication independently. Unknown-node handling ends work on that record for this pass, without skipping that comparison when group info is available.
4. Compare `info.controllerIndex` and key with `await mls.hubController()`. Equal indices require equal keys; lower hub index must match `local.history[hubIndex]`. Higher hub index requires authenticated catch-up, fresh info and a fresh local snapshot, at most 3 rounds per pass. If still higher, or an entry is absent or differs, emit `controllerMismatch` and fail closed. Authenticated refusal/removal is stranded, not mismatch. Both controller-less is consistent; only one controller-less is mismatch. Never install a hub key in MLS or compare recurring keys without their indices.
5. Before adopted-row clearance or signing, also check the record's signer key at signerIndex and any successor at `handover.index === signerIndex + 1` against authenticated MLS history. A successor beyond local history is pending evidence until replay completes; afterwards it must match. Do not demand that the hub remain at the record's successor index after later handovers.

| Parent | Child | Matching journal | Action |
| --- | --- | --- | --- |
| superseded, adoptedChild = c | any | any | Verify controller/history and record handover evidence, then clear. |
| superseded, another child; or dead | any | any | Clear lost obligation; lane repairs the journal. Winning sibling emits forkDetected and superseded once; dead ancestor emits superseded. |
| live | live | any | Adoption owed; settle matching journal, then sign or defer. |
| live | superseded or dead | any | Still owed; descendants do not adopt p -> c. Recheck before submission; a dead target's superseded refusal never starts a hot loop. |
| live | null | present | Replay, then re-read. If still missing, apply general unknown-node handling at the child's epoch. |
| live | null | absent | Apply the special missing-child proof check below; clear only if it permits. Another publish ID's journal is absent here. |
| null | any | any | Keep; test the parent epoch and, when also unknown, the child epoch. |
| unknown chain | any | any | Any proof for this audience and chain is rollback. Otherwise block and retry, including without duties. |

**Missing child without a journal:** read persisted proved position on the same audience and chain. If absent or its epoch is below the child's epoch, clear as never published. Otherwise ask the hub for the **proved node** in a separate info request (the port allows only two requested nodes). If that node is unknown, keep the duty, emit `rollbackSuspected` at the proved node/epoch and block publication and timer. If known and different from the child, clear: proof may name a sibling of a child that was never published.
A child becoming visible in this separate lookup is retained for fresh classification. Epoch alone cannot decide this row. A failed/malformed proof lookup retains the duty. These checks also govern record-only crash and HeadMismatch cleanup remainders.

**Other unknown nodes:** use the missing node's own epoch (parentEpoch for p, parentEpoch + 1 for c), never always parentEpoch. With persisted proof on the same audience/chain, an unknown node at or after the proved epoch raises `rollbackSuspected`, keeps the duty and blocks publication and timer. Otherwise retain the duty, report pending with reason `failed`, arm the short retry and continue the remaining records; an unknown chain without proof blocks publication and keeps retrying because registration may still be in progress. Report failed per record, or onError for a timer with no records. Never hold the lane during backoff.

For an owed record, obtain fresh info before producing each sign request; repeat controller/history and row checks, require a safe `controllerSeq + 1`, and encode `controllerAdoption { chainID, parent, child, seq }` with `encodeHubStatement`. Keep an internal immutable snapshot and give the host separate copies of its bytes. After submission-phase revalidation, verify the tagged signature with `verifyHubStatement`, wrap with `encodeSignedHubStatement`, and call `control({ statement })`; the control parameter has no chainID or audience field. Successful replies alone do not discharge duties.

## Current signing authority and trust limits

The recorded signer is transition evidence, never signing authority. Sign only with the hub's current controller **after** matching it against authenticated MLS history at the reported index. For a pending handover this is the old key, not K_c, the DID key or the successor merely because local MLS advanced. The handover was signed by the old key over parent MLS epoch and next list index; the rotation signed by K_p binds its digest. A descendant handover may already have changed the current controller while an ancestor is live (`packages/hub-conformance/src/chain.ts:1530`); that current verified key signs the ancestor adoption. A host lacking it returns null. Matching indexed history never constitutes controllerMismatch.

### Trust limits

Hub status is trusted for settling duties. A lying hub can cause a duty to be dropped; this gives it no more than refusing the adoption would. It can also request an adoption signature from an earlier controller key, but only for this peer's own commit on this chain. The peer still never takes a controller key from the hub: authority comes from authenticated MLS history. Authenticated transport does not prove truthful or fresh status; this design adds no settlement tombstones or independent adoption proof.

## Scheduling, errors and disposal

Startup, reconnect, adoptedRotation, hostRequest and timer triggers enter the same check phase. Foreground checks never join a background promise queued behind their own lane. The lane serialises checks and submissions; per-record reservations prevent duplicate signing. One outside-lane continuation serialises signing. The coordinator adds no lane mutex. Check errors reject their caller; background signing/submission/timer errors go to `onError`. Notify pending once per record per trigger, including in-flight requests; callback rejection is contained.

Unresolved node observations permit publication after successful group comparison, without starving other records.
Unknown chains, rollback, mismatch and malformed replies still block.
Unknown-node retries arm timers at 2, 4, 8, 16 seconds (five observations including the first), then use the normal schedule. Other actionable pending work uses 60, 120, 240 seconds, doubling to 3,600 seconds, then hourly. Use `getBackoffDelay` from `@sozai/async` and cancellable timers, with no sleeping lane operation. Reset backoff on durable progress (clear or new duty), not manual triggers; lifecycle triggers still run fresh checks. Remove timers with no duties and no pending recovery, or after a security/configuration block. A later explicit lifecycle trigger can compare again; no reset/reopen API.

One signed candidate permits one coordinator control call per record per pass; controllerStale or other refresh retries happen on later passes with fresh checks and signatures. There is no inner signing/control retry loop or multiplied budget. The unchanged adapter may retry identical bytes up to three times on RateLimitedError: the rejected attempts were never executed by the hub. Budgets count **control calls, not wire attempts**. Rate-limit/transport failure retains the duty; failed control is reconciled before another signature. Superseded needs fresh reconciliation to identify the winner; only evidence of a different winning child emits forkDetected. Malformed hub replies block. Signer signature and algorithm faults leave publication unchanged and suppress retry for the same record, statement and key. Epoch-key mismatch blocks and preserves duties for PR 5 recovery.

Use `hubErrorCodeOf` and preserve typed hub causes. Add `ControllerMismatchError`, `RollbackSuspectedError` and `AdoptionProtocolError` with params objects; no duplicate retry classifier or retry-exhaustion error. The catch-up ceiling already ends in mismatch or authenticated strand. Uncertainty and all failed lookups preserve duties.

An external signer relays the immutable request and returns null promptly. Later triggers re-ask only after that request settles and emit pending (`deferred`); missing signer or controller emits `noSigner` or `noController`. Signer failure emits `failed` and retains the duty. An external controller authenticates this commit against its own group and indexed controller history, fetches fresh info/sequence, signs and submits through any authenticated relay DID. It never trusts an old queued sequence. Its next attempt reconciles first. The origin discovers completion through ordinary triggers; no signature-delivery API. Controller-less chains retain duties as the accepted stopgap.

There are no coordinator await timeouts. Propagate its AbortSignal to signer/replay/catch-up. Wait for started lane, store, replay, catch-up and hub work to settle.
Open signer requests do not hold drainage after disposal. Check disposal before each new side effect. Disposal aborts signals/timers, prevents new signing/submission/clears and ignores late outcomes; a write already started may complete. A control call already queued in the adapter's pacer may still be **sent after disposal**: this is harmless, the duty stays, and `drained()` waits for it, as for an already-sent call. Drainage includes queued lane work and every started network, replay, catch-up and store operation; delayed cancellation cleanup keeps it pending.
Disposal aborts the signer signal. Drainage never waits for an open signer request, and its late result has no side effects. No store ownership transfers before drainage.

Read `chain()` anew for each phase. The adapter rejects requests on connection replacement even after server acceptance; do not replay them on the replacement. Capability identity can stay unchanged across connections, so it is insufficient evidence of freshness. After failure discard signature/snapshot and reconcile with fresh info; same-DID reconnect is safe, changed DID uses existing host approval. If audience changes across awaits, discard and recheck; never clear using mixed audiences. Controller adoption bytes themselves contain no audience.

## Contracts, tests and implementation order

Use barriers and fake clocks, not sleep-based tests. Drive the coordinator's actual timer callback, not a manual stand-in. Every host store and double runs the structural adoption-store conformance suite. Chain-capable doubles enforce sequences, current-key verification, immediate-parent adoption, handover-at-adoption and stale connections; other LogHub doubles refuse unsupported chain calls. Real-handle/hub tests cover ordinary and registry mls-rpc paths, with different holders of old/new controller keys. Implementation verification covers both contract suites, package suites, type checks and real-hub integration.

1. **Ports and validation:** `packages/rpc/src/adoption.ts`, `packages/rpc/src/index.ts`, `packages/rpc/test/adoption.test.ts`. Add the exact surface and errors. Test tagged algorithms/lengths, exact statement bytes, unknown-key refusal, null deferral, wrong signatures and callback rejection; no convenient default signing key. Build MLS controller history from public `commitHubHandover` and removal handover builders.
`tests/integration/test/fixtures/controller-chain.ts` holds DID controller logs, not MLS hub controller history.
2. **Durable contract and write-ahead harness:** `packages/rpc-conformance/src/adoption-obligations.ts`, `packages/rpc-conformance/src/index.ts` and `packages/rpc/test/adoption.test.ts` (including restarting store fixtures). Test restart, nested-byte isolation, multiple records, insert-or-identical/conflict, scoped idempotent clear, failed writes/clears, every crash window, ordered HeadMismatch cleanup, acceptedAs replay and exact-byte replay after witness adoption. Harness uses the peer lane and pauses journal.put after obligation.put.
3. **Check phase and proof reconciliation:** `packages/rpc/src/adoption.ts`, `packages/rpc/test/adoption.test.ts`. Test every table row (both child terminal states, both lost-parent forms and unknown chain), hub rollback after journal clear with proof at c, a known proved sibling permitting orphan clearance, and a forgotten proved sibling retaining the duty, audience/chain scope and restart, empty-store startup/reconnect mismatch, equal-index mismatch, absent history, recurring keys at different indices, three-round catch-up and authenticated strand. Verify replay and catch-up share a single lane operation.
4. **Signing and submission:** `packages/rpc/src/adoption.ts`, `packages/rpc/test/adoption.test.ts`, `tests/integration/test/controller-adoption.test.ts`. Test two-member removal, old-key handover, descendant/current-key ancestor adoption, later handovers after journal clear, legitimate lag, lost acknowledgement, stale key/sequence/row discard, local/external completion, missing/no-controller cases and dishonest settlement/earlier-key status with matching history (including recurring keys).
5. **Timers, lane races and lifetime:** `packages/rpc/src/adoption.ts`, `packages/rpc/test/adoption.test.ts`, `tests/integration/test/controller-adoption.test.ts` and `tests/integration/test/log-hub-over-wire.ts`. Fire the real timer while journal.put is paused, then trigger checkInLane in that foreground operation; prove no deadlock or orphan clear. Test a signer awaiting a peer lane operation, a second trigger while it is in flight (one request plus pending notice), abort-aware replay/catch-up with delayed cleanup, backoff outside the lane, timer progression, disposal/drainage and replacement during info/sign/control. Dispose before granting a control pacer token; show later send retains the duty and delays drainage. Count real wire handler invocations under rate limits, with identical bytes and one budgeted control call.
6. **Contract/integration verification and PR 5 seams:** `packages/rpc-conformance/src/adoption-obligations.ts`, `packages/hub-conformance/src/chain.ts` if needed for regression coverage, `tests/integration/test/controller-adoption.test.ts`, `docs/agents/plans/next/2026-12-09-spec-h-slice-3-peer-integration.md`. At implementation time run both contract suites against real implementations and every double and both mls-rpc crypto paths. Document runSerial lane/barrier wiring, startup-before-bound-publication and proved persistence; PR 5 separately implements peer wiring and runs all nine real-peer scenarios. Leave the adapter unchanged.

## Agreed consuming-repository rulings

Each record carries a normalised hub DID in `audience`. Skip other-hub records before lookup, proof, signature, clearance or scheduling.
They have no effect on state. Each startup, reconnect, adoptedRotation and hostRequest check reports pending with reason `otherHub`.
They become active when the audience matches again.
Group controller comparison completes before any durable clearance, including losing duties.
Pending notices carry the requested controller key, or null when there is no key to ask.
Sign requests carry `groupID` and `publishID`. Statement bytes may change between requests for the same publish ID.
Rejected journal writes retain the obligation until a later check proves it was never published, without requesting a signature.
ControllerSigner conformance covers durable and idempotent key creation across restart, exact bytes, unknown keys and unknown algorithms.
The check, signing/submission and scheduling phases use separate files with explicit inputs and results.

Hub `info.genesis` contains the encoded signed genesis statement. Verify it against the immutable genesis public key and derived chain ID.

## Review rulings

Blocking failures are AdoptionProtocolError from hub, stores or MLS history, ControllerMismatchError, RollbackSuspectedError, epochKeyMismatch and missing capability.
These security blocks are sticky until a successful startup, reconnect or adoptedRotation check. Other-duty checks cannot reopen publication.
All other failures are transient, including rate limits, timeouts and ordinary store, replay and catch-up errors.
Transient timer and submission recheck failures restore the preceding state, retain retry and reach onError once.
Transient lifecycle failures reject, leave publication blocked and arm retry even without records. The next successful check reopens publication.
Unknown chains without proof remain blocked with retry and report failed for every record. Timer checks without records report through onError.
Only fired timers advance backoff. Running checks do not cancel or re-arm timers. A settled or new duty resets backoff.
Signer faults report failed and onError without changing state. Timers do not retry the same faulty record, statement and key.
Lifecycle triggers or changed statement or key permit another request. A signer must return null when it cannot answer soon.
An open signer request delays the group's other adoption duties. A throw or null permits the next duty in that pass.
Pending notices occur once per record per trigger. Submission rechecks suppress pending notices. Loss notices follow durable clearance.
A malformed stored record blocks the whole group by decision. Its error identifies publishID whenever that field is a string.
AdoptionSignerError and its params type are exported for hosts to identify unusable signer results. Typed mismatch and rollback errors expose their data through private fields and getters. Disposal always resolves checks with disposed.
Recheck the durable store and reservation after the lane barrier, before asking the signer.
The chain callback returns a stable capability object while the connection's capability remains the same.

A transient lifecycle recovery retains its recovery intent across timer retries. A successful retry completes that lifecycle recovery and clears the previous security block.

## Host-requested checks and settlement

`hostRequest` runs the normal check and asks the signer again with fresh statement bytes after host approval, including after a signer fault. It never clears a security block. Its transient failures restore the preceding state, reject to the caller and retain retry, as timer checks do. Before any successful initial check, transient failure leaves publication blocked and arms retry even without duties. A host request arriving during a signing pass or open request queues one further host-requested pass after the current pass; concurrent requests coalesce. Disposal drops that queued pass.

`AdoptionObligations.clear(publishID)` means the duty is settled or lost. The host drops any prompt or relay it holds for that publishID. After `signController` returns null, its signal no longer reports anything; a later request with the same publishID replaces the earlier request.

`list()` returns rows as stored and rejects with AdoptionProtocolError if a row cannot be decoded. Kumiai never clears a malformed row. The host repairs or removes it in its own storage, then restarts or runs a lifecycle check (startup, reconnect or adoptedRotation). Store decoding failures cannot reliably be distinguished from other protocol failures, so malformed-record blocks use the same lifecycle recovery as all security blocks; hostRequest cannot reopen them. Removing a row means this device never asks for that adoption again. Unless something else adopts the child, the parent epoch stays live on the hub, including for a member the rotation removed.

A hostRequest preserves any retry already authorised by a transient lifecycle recovery. Only that lifecycle recovery or its timer retry may lift the security block.
