# Spec H slice 3: peer integration - design

Date: 2026-12-09. Base: kumiai main `0ae64632`. Parent design: `docs/agents/plans/next/2026-12-08-spec-h-hub-authorization.md` (Spec H). Section numbers below refer to Spec H. This document decides what Spec H left open for slice 3 and fixes the PR split. Spec H stays authoritative for everything this document does not change.

## Intent

Slices 1, 2a, 2b and the hot-path pass gave the hub chain authority: chains, nodes, proofs, bound topics, path-scoped reads and controller adoption. No peer uses it yet. Every group still runs on unbound topics, which the hub authorises only through the host hook.

Slice 3 makes a group created with hub anchor fields run entirely on bound topics. Its members register, prove, bind, sign rotations, recover and adopt through the chain, and every failure mode in section 10 has a tested path. Slice 4 (wake, discovery, defaults) and the Kubun relay wiring follow.

## Goals

- A hub-anchored group uses bound topic IDs on the commit, rendezvous, protocol and inbox lanes, including historical anchors.
- The creator registers the chain before first topic use, and the registration survives a crash.
- Members prove after every adopted rotation, and on reconnect.
- Members bind new protocol and inbox topics before retaining them.
- Every bound commit carries a signed rotation. Crash replay republishes the exact signed bytes.
- A commit that no non-committer can witness is adopted by the controller. The obligation survives restart, for local and external controllers.
- Recovery publishes a delegated rotation, durably, and survives restart.
- Chain conditions (stale epoch, unknown node, stale controller, superseded, fork, mismatch) have bounded retry or a host notice. None loops indefinitely, and none strands a group silently.
- All nine section 10 integration scenarios pass through real peers.

## Non-goals

- Wake gate, discovery quotas, key-package counters and the unbound default (slice 4).
- Kubun relay wiring, and the Kubun hub store's chain methods (Kubun, after this slice).
- Retrofitting hub anchors into existing groups. Anchor fields are immutable (Spec H constraint 16), so only new groups become hub-anchored.
- Expiring subscriptions whose proof is older than retention. Current behaviour stays, documented (decision 11).
- Post-quantum signatures for chain statements (ruling 8).

## Anti-goals

- A bound group that can run but cannot remove its last witness, restart with a pending obligation, or recover. Activation waits until all of these work (PR split).
- Any change in behaviour for groups without hub anchor fields, apart from the required recovery journal (decision 4).
- Secret material crossing into kumiai that the host could keep (decision 3).
- Classifying ordinary propagation lag as an insider attack.

## Constraints

- Both contract suites run against every implementation and every double in every PR, including both mls-rpc crypto paths (section 10 gate).
- Doubles may be stricter than their port, never more permissive.
- No internal-access hacks, no module mocking, no `/testing` subpath exports. Prefer `@sozai` utilities.
- Dev mode until 0.14: breaking changes are allowed. Kubun adopts each PR through the "Kumiai milestone sync" session, which is told every port shape before code fixes it.
- Each PR leaves main green, with groups without hub anchors unchanged. One deliberate exception: PR 4 makes `RecoveryJournal` required for every group (ruling 4), so hosts and fixtures that omit it migrate in that PR.

## Approaches to the split

Three splits were considered (user ruling 2026-12-09):

- **Five PRs, activation last (chosen).** Four foundation PRs, then one activation PR. Each diff stays reviewable, and no bound group runs half-supported. The cost is that end-to-end feedback comes only at activation. PR 2 mitigates this with a test that drives a real bound commit through the transport.
- **Three PRs.** Fewer cycles, but each diff mixes mls, mls-rpc, rpc, hub-protocol and hub-client.
- **Vertical slices behind an opt-in flag.** Earlier end-to-end feedback, but main could create bound groups that strand, and the flag is temporary code.

## User rulings (2026-12-09)

1. **Five-PR split**, as above.
2. **Genesis is signed at creation.** The genesis statement has no timestamp, audience or nonce, and registration is idempotent for identical bytes. The creator signs it once at group creation and zeroes `G` immediately. This amends section "Keys and statements", which deleted `G` only after acknowledgement. Kumiai owns the registration retry, backed by a host storage port that holds only the signed public bytes. Creation ordering is fixed below ("Group creation").
3. **Controller key custody is a host signer port.** The controller secret never enters kumiai. The host signs locally or relays to another device or user. Kumiai re-asks from its durable obligation until the adoption settles.
4. **`RecoveryJournal` is required for every group.** The no-journal path is deleted. This lands in PR 4, with the delegation fields, and kumiai-owned record content becomes opaque bytes so hosts implement the port once.

## Decisions (controller calls, open to review)

1. **Node status.** `hub/v1/chain/info` gains an optional `nodes` param (at most 2 node IDs). Its reply adds, per requested node, `{ state: ChainNodeState | null, adoptedChild: string | null }`, using the existing states `live | superseded | dead`; `null` means the hub has no such node. Adoption marks the parent `superseded` with `adoptedChild` set, so the winner is read from the parent. Chosen over a new procedure because it reuses the rate-limited, authenticated chain/info path. Chosen over a prove-based query because prove needs a live proof and answers only for the caller's own position.
2. **Obligation durability and reconciliation.** Write-ahead: the obligation record is written before the commit journal entry, in the same pre-publication step. This avoids requiring hosts to write two stores atomically. Restart reconciles each obligation `(p, c)` with one `chain/info` call for `[p, c]`:

   | Parent `p` | Child `c` | Journal entry | Action |
   |---|---|---|---|
   | `superseded`, `adoptedChild = c` | any | any | Adopted. Verify the hub controller against the record (decision 3), then clear. |
   | `superseded`, other child, or `dead` | any | any | `c` lost. Clear. The journal path handles the commit itself. |
   | `live` | `live` | any | Adoption owed. Sign or re-ask (decision 12). |
   | `live` | `superseded` or `dead` | any | Adoption still owed: a descendant of `c` moving on does not adopt `p -> c` (witness adoption checks only the immediate parent). Sign or re-ask. |
   | `live` | `null` | present | Not yet accepted. Journal replay publishes first, then adoption is owed. |
   | `live` | `null` | absent | Read persisted proof for this audience and chain. Clear only if proof is absent, older than the child, or names a known different node. If proof is at or beyond the child, look up the proved node. An unknown proved node raises rollback and retains the duty. A newly visible child waits for fresh classification. |
   | `null` | any | any | Keep the obligation. Compare the unknown parent epoch with persisted proof. When the child is also unknown, test its epoch too. An unknown position at or after proof raises rollback. Otherwise retry. |
   | unknown chain | any | any | Any proof for the same audience and chain raises rollback, even without duties. Without proof, block and retry registration. |

   Only the committer writes obligations. The proved child position must be saved before the journal is cleared. A crash must not erase that evidence. A lookup that fails (network, rate limit) never discharges an obligation. Before every signature, the coordinator reads the hub's current controller key and `controllerSeq` and signs only if that key is one the host holds. `HeadMismatch` clears the journal before the obligation. Group controller comparison precedes every clear. Loss notices follow durable clearance.
3. **Controller consistency.** The hub and MLS both track the controller as an ordered handover list. `chain/info` already returns the hub's current controller key; slice 3 adds its handover index. The peer compares by index, never by key alone, using `hubController()` history (decision 9):
   - hub index equal to the local index: keys must match.
   - hub index below the local index: legitimate lag (a handover applied in MLS, not yet adopted on the hub). The hub key must equal local history at the hub's index.
   - hub index above the local index: this peer is behind. It catches up through authenticated commits, then compares again.

   Catch-up is bounded (3 rounds). If the peer stays behind because it authenticatedly refused the handover commit, or was removed, that is not a mismatch: it is the existing strand outcome (`onStrand`, recovery or group replacement), raised once. Any other result fails closed: keys that differ at the same index, or history that does not contain the hub's key. The peer stops bound publication for the group and raises `controllerMismatch` (decision 6). During reconciliation the peer blocks new bound publication but keeps catching up. The MLS controller key is never replaced by the hub's value.
4. **Lone-witness classification.** `PendingCommit` exposes `hubWitness: { needsController: boolean }`, computed by mls-rpc from the candidate tree (section 3: every leaf in the child is the committer's own or added by this commit, counted by DID, not by leaf). Only mls-rpc sees the candidate tree, so it decides. The peer only reads the flag. A double must compute it the same way, or be stricter (always true).
5. **Recovery delegation exchange.** Two schema changes in mls, both inside existing authentication:
   - The signed `RecoveryRequest` token payload gains an optional `delegateKey` (`J_pub`, multibase). The requester's DID signature binds `J` to the requester, the group and the request ID. Requests without it keep today's behaviour (unanchored groups).
   - The sealed reply keeps its attested payload and recovery ledger unchanged in role. `delegation` and `pathHead` become fields of the signed attestation, so the same signature that authenticates the responder (verified against the GroupInfo signer) covers them. The seal only encrypts to the requester's ephemeral key. The responder issues the delegation only after the existing requester checks pass, with `delegateKey` from the verified request.

   `J`'s secret lives only until the rotation is signed. The recovery journal keeps the signed rotation bytes, never `J`. A restart before signing discards `J` and starts a fresh request.
6. **Host notices.** Chain conditions surface as typed errors (for callers) and one `onSecurityNotice` callback (for the host), with a discriminated `kind`: `forkDetected`, `superseded`, `controllerMismatch`, `epochKeyMismatch`, `rollbackSuspected`, `controllerAdoptionPending`. Notices are not durable. Restart reconciliation regenerates every actionable condition from durable state.
7. **Retry bounds.** `staleEpoch` uses at most three catch-up/prove rounds per operation. Unknown nodes use 2, 4, 8 and 16 second delays, then normal backoff. Unknown positions at or after persisted proof raise rollback without timer retry. An unknown chain with any matching proof also raises rollback. Without proof, an unknown chain blocks and keeps retrying, even with no duties. Normal adoption backoff starts at one minute and doubles to one hour. Only fired timers advance it. New or settled duties reset it. A running check never cancels or re-arms a timer.

   Each record receives at most one signer request and one control call per pass. `controllerStale` waits for a later pass with fresh info and bytes. No three-round signing loop exists. Duties run in parent-epoch order, then publishID order, with one open signer request per group. After adoption, immediately check the next duty. After null, throws or signer faults, continue the same pass. A check finding a changed statement or key aborts the open request. If still owed, queue one replacement after it closes without waiting for the timer. Each observed change permits at most one replacement. Submission rechecks cannot create an automatic signing loop.

   `state()` blocks publication for AdoptionProtocolError from the hub, stores or MLS history, ControllerMismatchError, RollbackSuspectedError, epochKeyMismatch and missing capability. These security blocks require a successful startup, reconnect or adoptedRotation check. A different duty cannot lift them. A malformed stored record blocks the whole group. Its error names publishID when that field is a string, so the host can repair or remove the row in its own storage, then restart or run a lifecycle check. Kumiai never clears malformed rows. Store decoding failures share lifecycle recovery with other security blocks; hostRequest cannot reopen them. Removing the row means this device never asks for the adoption again; unless something else adopts the child, the parent epoch stays live on the hub, including for a member the rotation removed.

   All other failures are transient, including rate limits, timeouts and ordinary store, replay and catch-up failures. Timer or submission recheck failures restore the preceding state, retain retry and reach onError once. Lifecycle failures reject, leave publication blocked and arm retry even without records. The next successful check reopens publication. Transient lifecycle recovery preserves its recovery intent across timer retries, including after a security block. Signer faults report failed and onError without changing state. Timers do not retry the same faulty record, statement and key. A lifecycle trigger, hostRequest or changed statement or key permits another request. A malformed control reply remains blocking if its recheck fails. onError receives the protocol error with the recheck failure as cause. Host requests follow the timer rule for transient failures: restore the preceding state, reject to the caller and retain retry; they never lift security blocks. Before any successful initial check, a transient hostRequest leaves publication blocked and arms retry even without duties. An authenticated strand uses the existing recovery path. Disposal resolves with disposed.

   "Proved at" is an `AnchorSlot` field `proved: { audience: string; chainID: string; nodeID: string; epoch: number } | null`. Save it after a successful proof and before clearing the commit journal or relying on proof. Every slot save preserves it across restart. Rollback comparisons use epochs on the same audience and chain.
8. **Incoming transition metadata.** Spec H's on-frame contract stands. Fetch and receive results carry `rotation`, `handover` and `delegation` bytes for commit frames. `StoredMessage` gains them, projected from the node record in the same snapshot. `GroupMLS.processCommit` gains an optional `transition` param carrying those bytes. mls-rpc verifies them against the candidate transition before it persists anything: the rotation names the parent and child exporter keys, and its handover digest matches the handover the commit appended (or both are absent). For a hub-anchored group the metadata is mandatory: a commit frame without it is refused. A mismatch refuses the commit with a typed refusal and an `epochKeyMismatch` notice (Spec H: "a mismatch is refused by the hub, and by members"). The member then neither applies nor proves at that child.
9. **`GroupMLS.hubController()`** returns `{ key: Uint8Array; index: number; history: Array<Uint8Array> } | null`. `index` is the handover count (0 means `C_0`), so the next handover's position is `index + 1`, matching the hub's 1-based handover positions. `history[i]` is the verified key at index `i`. Null means the group has no hub anchor.
10. **Remove with handover.** The caller decides whether a removal needs a handover. `C` possession is not a roster fact, so the host's custody policy decides. `RemoveMemberParams` and the prepared remove builder accept an optional signed handover, the same shape as `commitHubHandover`.
11. **Expired proofs.** Out of scope, as stated in non-goals. The hub-protocol README documents current behaviour.
12. **Controller signing lifecycle.** One port for local and external controllers. `ControllerSigner.signController(request)` returns a signature, or `null` for deferred. Kumiai fills the request with the current `controllerSeq` and the key that must sign (the old key during a handover). A local controller signs and kumiai submits. An external controller returns `null`: the host relays the request, and the controller device fetches `controllerSeq`, signs and submits through `chain/control` itself (any DID may relay). Kumiai re-asks on each reconciliation trigger: startup, reconnect, adopted rotation, and a backoff timer (default 1 min, doubling to 1 h). It stops when reconciliation clears the obligation. A duplicate submission after its own adoption succeeds as a no-op, but one signed by an old key after a handover fails verification. Every `chain/control` failure therefore re-runs reconciliation before any new signature, and never re-signs with a key the hub no longer holds as current. An external controller checks the commit against its own copy of the group before signing (Spec H section 3). A host without a controller omits the port, and kumiai raises `controllerAdoptionPending` on each trigger instead.
13. **Recovery delegation expiry.** A journalled recovery attempt may outlive its delegation's `notAfter`. On restart, accepted-operation replay runs first with the exact signed bytes, so an accepted attempt completes. If the hub refuses the expired delegation and `chain/info` shows no child, the attempt was never accepted and has no sequence position. The peer clears the record (`clear`, not `markAbandoned`, which needs a position), keeps the intent (`putIntent`), and starts a fresh request, delegation and commit. A failed lookup retains the attempt.

## Ports and host surface

All names are proposals until the PR that introduces them.

- **`PendingCommit`** (rpc): `onDiscarded()`, called on definite rejection or abandon, which closes the rotation signer. `hubWitness` (decision 4). `signRotation` result gains the separate signed handover bytes, because hub publication takes the handover as its own field.
- **`GroupMLS`** (rpc): `hubController()` (decision 9). `processCommit` gains the optional `transition` param (decision 8).
- **`AnchorSlot`** (rpc): `proved` field (decision 7).
- **`JournalEntry`** (rpc): exact signed rotation and handover bytes, and the node IDs needed for replay. Kumiai-owned parts become opaque bytes, as for the recovery record.
- **`RegistrationStore`** (rpc, new, per group): `get()`, `put(signedGenesis)`, `clear()`. A stored record on startup means this peer created the group and registration is pending.
- **`AdoptionObligations`** (rpc, new, per group): `put(record)`, `list()`, `clear(publishID)`. The record holds `publishID`, normalised hub `audience`, parent and child node IDs, `parentEpoch`, verified parent `signerKey` and `signerIndex`. Optional handover evidence holds `{ index, successorKey }`. The recorded signer proves transition history. Current verified hub authority chooses the signing key. After the journal clears, that evidence is what decision 3 checks the hub against.
- **`ControllerSigner`** (rpc, new, host-wide, optional): `controllerKey({ genesisKey })` durably persists its secret before returning the public key for group creation. Repeated calls return the same key, including after restart. The host keeps every controller key for the group lifetime. `signController({ groupID, publishID, genesisKey, controllerKey, statement, signal })` returns a signature, or `null` when deferred to an external controller (decision 12). Keys and signatures are algorithm-tagged (`{ alg: 'Ed25519'; bytes: Uint8Array }`) from the start, so a later post-quantum controller needs no port change. The union has one member for now. Kumiai rejects any other `alg`, because chain statements carry raw Ed25519 keys until a chain wire change adds another algorithm (Spec H ruling 8).
- **`RecoveryJournal`** (rpc): required (ruling 4). The record gains delegation and exact rotation bytes inside opaque kumiai-owned content.
- **`LogHub`** (hub-tunnel transport) and the hub mux: an optional chain capability (register, bind, prove, info, control, `liveHead`), the authenticated server DID used as proof audience, publish fields (rotation, handover, delegation, proof), fetch `proof`, and incoming transition metadata. An endpoint URL cannot supply the audience, so the capability carries it. Recovery reads the commit head through `liveHead`, because rendezvous-only authority grants the live-head view, not commit-frame reads.
- **Host callback:** `onSecurityNotice` (decision 6). Pending adoption notices carry the requested `controllerKey`, or null. `otherHub` reports retained duties belonging to another audience. Other-hub duties do not affect state, lookups, clearance or timers. Statement bytes may change between requests for the same `publishID`.

## Group creation

A new kumiai creation function in mls-rpc owns the hub-anchored sequence. It takes the `ControllerSigner` and the group's `RegistrationStore`:

1. Generate `G`. Ask `controllerKey({ genesisKey })` for `C_0`.
2. Create the MLS group in memory with the hub anchor fields.
3. Derive `K_0`, the rendezvous key and the lane tags. Assemble and sign the genesis statement.
4. `RegistrationStore.put(signedGenesis)`.
5. Zero `G`.
6. Persist the MLS group state and return the group.

A failure before step 4 rejects creation with nothing persisted. A crash between steps 4 and 6 leaves an orphan record of public bytes and no group. It is harmless, and the host may discard records whose group does not exist. After step 6, the registration coordinator registers before first topic use, retries on restart, and clears the record on acknowledgement. The group sends no invite or Welcome before registration succeeds, so its bound topics stay undistributed while the chain is unregistered.

The milestone sync session receives each shape before the PR that fixes it.

## The five PRs

### PR 1: commit lifecycle gaps

mls, mls-rpc, rpc, rpc-conformance. No peer behaviour change.

- `PendingCommit.onDiscarded`. The peer calls it on `HeadMismatch` and on abandon. `withRotationSigner` closes the signer on discard as well as acceptance.
- Remove commit carrying a handover (decision 10), including revoke and lapse-removal routes.
- `GroupMLS.hubController()` (decision 9), `hubWitness` (decision 4), and the `processCommit` transition check (decision 8).
- Tests: a retained rejected pending commit whose `signRotation` refuses; a real MLS removal carrying a handover that the controller then adopts through the direct `HubClient`; contract cases for `hubController` and `hubWitness`, including two leaves sharing a DID and a Welcome addition; a commit whose frame handover digest does not match is refused before persistence.

### PR 2: chain transport

Status (2026-12-11): complete. See `docs/agents/plans/completed/2026-12-10-spec-h-slice-3-chain-transport.complete.md`.

hub-protocol, hub-store, hub-server, hub-client, hub-tunnel, rpc mux.

- The `LogHub` chain capability (including `liveHead`) and authenticated audience. Publish and fetch fields. Proof refresh on reconnect, re-signing timestamped proofs.
- `JournalEntry` signed rotation and handover bytes, with exact-byte replay at the transport level.
- Bound fetch takes one pacer token. Unbound fetch stays at zero.
- Incoming transition metadata on fetch and receive (decision 8).
- Bind the rotation's `committerDID` to the MLS committer (or to the delegation requester for an external commit) and to the frame's stamped sender. Compare `commitTopic` with the arrival topic once the transport supplies it.
- `chain/info` node status (decision 1) and controller handover index (decision 3).
- Retryable codes exposed, and `superseded` surfaced.
- Tests: a real bound commit published and received through the wire fixtures, with metadata verified; Welcome admission proof and subscription over the wire; crash replay after another member adopted the child, with a journal-backed harness.

### PR 3: durable controller adoption

Status (2026-12-11): complete. See `docs/agents/plans/completed/2026-12-11-spec-h-slice-3-controller-adoption.complete.md`.

rpc, mls-rpc.

An adoption coordinator, tested on its own with real MLS handles and a real hub; the peer wires it in PR 5.

- `AdoptionObligations`, `ControllerSigner`, the `onSecurityNotice` contract and its notice kinds.
- Write-ahead ordering and the reconciliation table (decision 2), controller consistency (decision 3), signing lifecycle (decision 12), `controllerStale` refresh on a later pass, and old-key signing during a handover.
- Tests: two-member removal adopted by the controller; every row of the reconciliation table; local and deferred external controllers; a crash after the journal clear; a returning member behind a legitimate handover is not flagged.

### PR 4: delegated recovery

Status (2026-12-12): complete. See `docs/agents/plans/completed/2026-12-12-spec-h-slice-3-delegated-recovery.complete.md`.

mls, rpc, mls-rpc, rpc-conformance.

- Recovery delegation exchange (decision 5), target hub key, the `J`-signed rotation, a fresh delegation on `HeadMismatch` retry, and expiry handling (decision 13).
- `RecoveryJournal` required, opaque record, no-journal path deleted (ruling 4).
- Tests: recovery restart from the journal, including restart after `notAfter`; a refused rejoin that does not strand the group; real-handle restore with bound authority and accepted-operation replay.

### PR 5: activation

mls-rpc, rpc, integration tests.

- The creation function ("Group creation"), `RegistrationStore` and the registration coordinator (ruling 2). Genesis verification for joiners.
- Bound topic IDs on four lanes and historical anchors. Bind before retaining a topic.
- For bound topics, trust only explicit fetch `gap` for retention loss. Test a reader whose first proof starts at a child.
- Sign before journal and before `slot.put`, with exact-byte replay.
- Prove after adoption and on restart, with the `proved` slot field. Retry bounds (decision 7). Security notices (decision 6).
- Wire PRs 3 and 4 into normal and restart execution.
- Expose peer `reconcileAdoptions()` to run the coordinator's `hostRequest` trigger after host approval. It retries signing with fresh statement bytes, coalesces requests during a signing pass and never lifts a security block.
- Supply the existing whole `runSerial` operation as `runInLane`. Replay and catch-up share that operation and its replay marker.
- Call `checkInLane` when already in that operation. Await the check before releasing foreground publication.
- Start background signing after a no-op lane barrier. Foreground operations never await that barrier or a signer.
- Run the startup check before `initControlLanes` or `buildEpoch` opens bound publication. Check coordinator state inside later publication operations.
- Persist `AnchorSlot.proved` after successful proof and before relying on it. Carry it through every slot save and restart.
- Write obligations before the journal, publication and anchor adoption. A rejected journal write retains the duty until reconciliation proves non-publication.
- On definite `HeadMismatch`, clear the journal before its obligation and call `onDiscarded`. Apply this ordering during replay too.
- Preserve unknown publication outcomes. Disposal aborts signer requests, ignores late signatures and drains started lane, store, replay, catch-up and hub work.
- `CommitTransition` becomes mandatory for anchored groups: refuse an anchored commit frame that arrives without one (decision 8).
- Journal replay on a hub refusal other than a head mismatch, such as `SupersededError`: clear or recover the entry using `hubRetryKind`. Today the entry is kept and replay repeats the refusal.
- Delegated recovery publish on a refused topic: once the peer subscribes to the bound commit topic, the hub refuses that subscription for a rejoiner with rendezvous-only authority, and the mux then refuses publishes on it. A delegated publish must not require a working subscription.
- After the rejoiner proves at the child, re-arm its refused commit topic, as `reauthorize()` does today, before relying on live delivery.
- Tests: all nine section 10 scenarios through `createGroupPeer`: removal on every lane; two-member removal adopted by the controller; restart with a pending obligation, local and external; insider fork reported to the host; recovery restart; refused rejoin; Welcome admission; crash replay after another member adopted the child; the returning-member walk.

## Left to the planner

- Exact field names, error class names and wire encodings for the new fields.
- The `nodeUnknown` backoff schedule within the bound in decision 7.
- Test fixture shape for the external controller (a host double that queues requests).
- Docs: `reserved-namespaces.md`, `mls-standards-mapping.md`, `app-lane.md`, `wake-notifications.md` (Spec H "Left to the planner"), and the `G` lifetime amendment in Spec H.
