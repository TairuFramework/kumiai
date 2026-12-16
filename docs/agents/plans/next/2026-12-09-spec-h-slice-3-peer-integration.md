# Spec H slice 3: peer integration - design

Date: 2026-12-09. Base: kumiai main `0ae64632`. Parent design: `docs/agents/plans/next/2026-12-08-spec-h-hub-authorization.md` (Spec H). Section numbers below refer to Spec H. This document decides what Spec H left open for slice 3 and fixes the PR split. Spec H stays authoritative for everything this document does not change.

Status, 2026-12-15: PR 5 (activation) is implemented on branch `feat/spec-h-activation`.
This plan remains in `next/` for final acceptance and integration. Implementation status does
not claim that the branch has merged or that its final checks have passed.

## Intent

Slices 1, 2a, 2b and the hot-path pass gave the hub chain authority: chains, nodes, proofs, bound topics and controller adoption. The approved exact-node possession amendment replaces the read policy with cumulative proved-node authority, explicit sealing nodes, retained pending rows and permanent removal maxima. Ordinary anchored peers now activate bound topics on the activation branch. Unanchored groups retain their existing topic and wire behaviour.

Slice 3 makes a group created with hub anchor fields run entirely on bound topics. Its members register, prove, bind, sign rotations, recover and adopt through the chain, and every failure mode in section 10 has a tested path. Slice 4 (wake, discovery, defaults) and the Kubun relay wiring follow.

## Goals

- A hub-anchored group uses bound topic IDs on the commit, rendezvous, protocol and inbox lanes, including historical anchors.
- The creator registers the chain before first topic use, and the registration survives a crash.
- Members prove after every adopted rotation, and on reconnect.
- Members bind new protocol and inbox topics before retaining them.
- Every bound commit carries a signed rotation. Crash replay republishes the exact signed bytes.
- A commit that no non-committer can witness is adopted by the controller. The obligation survives restart, for local and external controllers.
- Recovery publishes a delegated rotation, durably, and survives restart.
- Chain conditions (stale epoch, unknown node, stale controller, superseded, fork, mismatch) have bounded foreground retry or a host notice. A separate background status watcher continues while a non-root anchored handle remains healthy, so silent adoption cannot strand it unnoticed.
- Publications retain their sealing node; app and commit positions identify their log source, with audience/chain/node isolation for anchored groups. Exact-node drains preserve coverage across handle changes.
- Anchored sibling effects follow authenticated node status and verified frame identity; sequence order alone never establishes branch loss.
- All nine section 10 integration scenarios pass through real peers.

## Non-goals

- Wake gate, discovery quotas, key-package counters and the unbound default (slice 4).
- Kubun relay wiring, and the Kubun hub store's chain methods (Kubun, after this slice).
- Retrofitting hub anchors into existing groups. Anchor fields are immutable (Spec H constraint 16), so only new groups become hub-anchored.
- Expiring subscriptions whose proof is older than retention. Current behaviour stays, documented.
- Post-quantum signatures for chain statements.

## Anti-goals

- A bound group that can run but cannot remove its last witness, restart with a pending obligation, or recover. Activation waits until all of these work (PR split).
- Unrelated changes for groups without hub anchor fields. The required recovery journal and source-qualified app/commit cursors are deliberate exceptions. Unanchored fork classification stays unchanged.
- Secret material crossing into kumiai that the host could keep.
- Classifying ordinary propagation lag as an insider attack.

## Constraints

- Both contract suites run against every implementation and every double in every PR, including both mls-rpc crypto paths (section 10 gate).
- Doubles may be stricter than their port, never more permissive.
- No internal-access hacks, no module mocking, no `/testing` subpath exports. Prefer `@sozai` utilities.
- Dev mode until 0.14: breaking changes are allowed. Kubun adopts each PR through the "Kumiai milestone sync" session, which is told every port shape before code fixes it.
- Each PR leaves main green. PR 4 makes `RecoveryJournal` required for every group, so hosts and fixtures that omit it migrate in that PR. PR 5 also qualifies every app/commit cursor by log source, including for unanchored groups. No topic-only compatibility branch remains.

## Approaches to the split

The five-PR split keeps activation after the foundations:

- **Five PRs, activation last (chosen).** Four foundation PRs, then one activation PR. Each diff stays reviewable, and no bound group runs half-supported. The cost is that end-to-end feedback comes only at activation. PR 2 mitigates this with a test that drives a real bound commit through the transport.
- **Three PRs.** Fewer cycles, but each diff mixes mls, mls-rpc, rpc, hub-protocol and hub-client.
- **Vertical slices behind an opt-in flag.** Earlier end-to-end feedback, but main could create bound groups that strand, and the flag is temporary code.

## Creation and custody contracts

1. **Five-PR split**, as above.
2. **Genesis is signed at creation.** The genesis statement has no timestamp, audience or nonce, and registration is idempotent for identical bytes. The creator signs it once at group creation and zeroes `G` immediately. This amends section "Keys and statements", which deleted `G` only after acknowledgement. Kumiai owns the registration retry, backed by a host storage port that holds only the signed public bytes. Creation ordering is fixed below ("Group creation").
3. **Controller key custody is a host signer port.** The controller secret never enters kumiai. The host signs locally or relays to another device or user. Kumiai re-asks from its durable obligation until the adoption settles.
4. **`RecoveryJournal` is required for every group.** The no-journal path is deleted. This lands in PR 4, with the delegation fields, and kumiai-owned record content becomes opaque bytes so hosts implement the port once.

## Controller and recovery contracts

1. **Node status.** `hub/v1/chain/info` gains an optional `nodes` param (at most 2 node IDs). Its reply adds, per requested node, `{ state: ChainNodeState | null, adoptedChild: string | null }`, using the existing states `live | superseded | dead`; `null` means the hub has no such node. Adoption marks the parent `superseded` with `adoptedChild` set, so the winner is read from the parent. Chosen over a new procedure because it reuses the rate-limited, authenticated chain/info path. Chosen over a prove-based query because a proof establishes possession of its requested node, including dead or superseded nodes, rather than querying arbitrary installed/candidate status.
2. **Obligation durability and reconciliation.** Write-ahead: the obligation record is written before the commit journal entry, in the same pre-publication step. This avoids requiring hosts to write two stores atomically. Restart reconciles each obligation `(p, c)` with one `chain/info` call for `[p, c]`:

   | Parent `p` | Child `c` | Journal entry | Action |
   |---|---|---|---|
   | `superseded`, `adoptedChild = c` | any | any | Adopted. Verify the hub controller against the record, then clear. |
   | `superseded`, other child, or `dead` | any | any | `c` lost. Clear. The journal path handles the commit itself. |
   | `live` | `live` | any | Adoption owed. Sign or re-ask. |
   | `live` | `superseded` or `dead` | any | Adoption still owed: a descendant of `c` moving on does not adopt `p -> c` (witness adoption checks only the immediate parent). Sign or re-ask. |
   | `live` | `null` | present | Not yet accepted. Journal replay publishes first, then adoption is owed. |
   | `live` | `null` | absent | Read persisted proof for this audience and chain. Clear only if proof is absent, older than the child, or names a known different node. If proof is at or beyond the child, look up the proved node. An unknown proved node raises rollback and retains the duty. A newly visible child waits for fresh classification. |
   | `null` | any | any | Keep the obligation. Compare the unknown parent epoch with persisted proof. When the child is also unknown, test its epoch too. An unknown position at or after proof raises rollback. Otherwise retry. |
   | unknown chain | any | any | Any proof for the same audience and chain raises rollback, even without duties. Without proof, block and retry registration. |

   Only the committer writes obligations. The proved child position must be saved before the journal is cleared. A crash must not erase that evidence. A lookup that fails (network, rate limit) never discharges an obligation. Before every signature, the coordinator reads the hub's current controller key and `controllerSeq` and signs only if that key is one the host holds. `HeadMismatch` clears the journal before the obligation. Group controller comparison precedes every clear. Loss notices follow durable clearance.
3. **Controller consistency.** The hub and MLS both track the controller as an ordered handover list. `chain/info` already returns the hub's current controller key. Slice 3 adds its handover index. The peer compares by index, never by key alone, using `hubController()` history:
   - hub index equal to the local index: keys must match.
   - hub index below the local index: legitimate lag (a handover applied in MLS, not yet adopted on the hub). The hub key must equal local history at the hub's index.
   - hub index above the local index: this peer is behind. It catches up through authenticated commits, then compares again.

   Catch-up is bounded (3 rounds). If the peer stays behind because it authenticatedly refused the handover commit, or was removed, that is not a mismatch: it is the existing strand outcome (`onStrand`, recovery or group replacement), raised once. Any other result fails closed: keys that differ at the same index, or history that does not contain the hub's key. The peer stops bound publication for the group and raises `controllerMismatch`. During reconciliation the peer blocks new bound publication but keeps catching up. The MLS controller key is never replaced by the hub's value.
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

## Exact-node possession activation requirements

The read-authority amendment was approved on 2026-12-12. These nine requirements form part of
PR 5's scope and block activation until its implementation and integration tests satisfy them.
They replace proof-selection and minimum-floor proposals: hub authority is the cumulative set H
of exactly proved nodes for one audience, chain and DID. The hub work forwards caller nodes and
provides filtered reads; it does not implement these peer behaviours.

### 1. Installed proofs and lifecycle ordering

Prove each epoch that the peer installs. After proof succeeds, durably write
`proved: {audience, chainID, nodeID, epoch}` before depending on that authority or clearing the
associated journal. Preserve the field through all slot writes and restart. It records rollback
evidence, not a selected hub read position. Keep installed-node status gates, per-epoch proofs,
registration and preparation of historical topics. Do not prove a candidate or speculative
recovery handle. Recovery confirmation gates installed-child adoption and proof according to the
recovery lifecycle. Preserve exact signed accepted-operation replay and all controller duties.

Guarded binding reads and confirmation-before-adoption recovery ordering are approved and
implemented. Vanished-binding checks use in-memory known success and surviving trusted
same-audience records. Hosts isolate imported cursors and external opens from peer evidence.
Restart loses in-memory success. Untouched cursor-only topics cannot be enumerated. Missing
historical topics are guarded as empty without binding them. No durable inbox receipt or
general post-restart binding-loss detector is promised.

### 2. Sealing-node capture and parent heads

For every protocol, inbox, reply and durable-outbox publication, capture the node from the handle
that seals the payload. Store and retry that node with the exact ciphertext. If the peer rebuilds
or reseals the payload, capture a new node with the new bytes. An inline proof only adds authority;
it cannot choose the publication node. An app anchor can remain unchanged across roster-stable
MLS epochs and cannot identify the sealing epoch.

Rotations continue to name their parent explicitly. Read an ordinary rotation's CAS head from
`chain.info({chainID, nodes: [P]})` for that parent P. Delegated recovery takes the head for the
authenticated parent in its delegation. Neither union fetch metadata nor `liveHead` is a rotation
CAS head. Keep the existing signed rotation bytes and replay identity.

### 3. App coverage by log source and node

Every `AppCursorStore.load` and `save` key must include the log source and topic, whether the group
has a hub anchor or not. Replace the plain topic-string branch. For anchored groups, additionally
qualify by chain and node, preserving audience isolation. Treat a loopback log as a separate source.
Changing from loopback to a hub, back to loopback, or between distinct hub logs must never reuse a
position. Persist host-owned `hub:<storeID>` or `loopback:<id>` source identity before
construction or source-dependent journal writes. Supply matching `hubStoreID` to hub adapters
and peers. Use the same qualification for in-memory `position` and `fetched` state.

Every anchored member or commit log drain requests `node = installedNode`. At N, start without
`after` unless durable coverage exists for that exact key. Drain N before leaving it; never copy
another node's scalar position into N's coverage. Keep durable pending records and delivery
deduplication, with at-least-once opening and delivery.

### 4. Commit positions and page boundaries

Qualify `CommitCursor` by log source for all groups, including unanchored ones. Add chain/node
authority only for anchored groups, with audience isolation. A saved position is usable only for
the current source; anchored peers also require matching installed node, audience, chain and the
existing epoch checks. No topic-only fallback may remain at activation.

As soon as a commit advances the handle, stop processing its parent page. Fetch under the child's
node filter using that child's own cursor; do not persist the remainder of the parent page as
child coverage. A new node may begin with no saved cursor. Persist cursor identity with each
position and retain the existing durable strand flag. Explicit union consumers may retain scalar
positions within one source, but those positions cover only the view previously read.

### 5. Coverage traces and delivery limits

Test the ordinary returning-member case on an unchanged app topic: accept P-to-C at position 10,
then publish C20 and P30 while P remains live. A returning peer with P alone drains P30 before
applying the commit and proving C; it must still receive C20 through C's independent coverage.
Repeat with commit pages containing a child-creating commit, a later parent sibling and a hidden
intermediate child-tagged commit. Include restart between proof and cursor writes, a saved
future-node cursor, two devices sharing a DID, and a restored P handle when C already has a later
saved position. Exercise ten epoch advances and five advances while offline, using both real
crypto paths.

For app and commit cursors, test identical-topic positions from distinct hub logs and
hub-to-loopback-to-hub changes in both anchored and unanchored groups. Each source keeps separate
coverage. A Welcome child gains no unproved parent history. Cursor qualification cannot restore
expired payloads, erased MLS keys or mailbox rows explicitly acknowledged by another device of
the same DID. Delivery rows identify the DID, not each device.

### 6. Sibling identity and verification boundaries

Intercept anchored sibling processing before the sequence classifier can persist a strand or
produce a recovery outcome. A commit the peer intends to apply still passes full MLS, exporter-key
and handover verification. For a commit it will not apply, do not roll back or apply a candidate
to recover old parent keys. Instead check that the frame arrived on this chain's commit topic,
its envelope node equals the signed rotation's parent, and the rotation bytes derive its child
node ID. Compare that identity with the installed node from local state. Use the authenticated
accepting hub as the authority for node status, as adoption already does.

Ignore and report malformed identity without writing a strand or returning a recovery verdict.
Retain the existing confirmation-key checks for the exact applied candidate. Groups without hub
anchors keep their existing classifier behaviour.

### 7. Effects follow adopted status

Before applying a current-parent candidate, skip a child that is dead or excluded by the parent's
adopted child, and keep draining P towards the winner. An installed ancestor being superseded is
normal catch-up. Observing another commit does not make a live or superseded installed branch
lose. Only authenticated dead status for the installed node stops publication, notifies the host
and invokes the existing group-replacement rule. Never rewind the handle or switch branches
automatically.

Neither equal epochs nor relative log positions establish loss for an old differing sibling.
If the winner remains unresolved, retry classification within the existing bounds without
persisting a losing strand or issuing a sequence-derived superseded recovery verdict. Confirm
only the exact applied candidate. A dead candidate may receive the superseded outcome; an MLS
refusal remains a refusal. A failed status lookup parks the dependent action. Unknown nodes keep
the existing propagation and rollback rules.

### 8. Installed-node checks, silent adoption and watcher lifetime

Query the installed node through authenticated `chain.info` at startup, reconnect, a stale or
superseded publication/binding refusal, and a commit-topic delivery tagged with a different node.
Such a delivery must not advance the commit cursor. Run follow-up checks after 2, 4, 8 and 16
seconds, then after one minute with doubling intervals capped at one hour.

Continue checking hourly while the peer holds a non-root anchored handle whose node is not dead,
even after healthy results and without any further traffic. Adoption of the parent does not make
the branch permanently safe: a controller can later adopt a sibling of an older ancestor and
kill the whole branch, including an already superseded installed node. The root has no siblings
and needs no periodic watcher. A new handle, reconnect or another listed trigger restarts the
schedule at two seconds. Failed lookups establish nothing and retry on that same schedule.
Dead status, disposal, a hub change or handle replacement stops the old schedule. These ongoing
checks are separate from retries a foreground action waits for, the controller adoption retry
policy and its reconnect backoff. A live or superseded result permits publication; only an
authenticated dead installed node produces this lockout block and notice.

Keep exactly one watcher for the current audience, chain and handle. Coalesce overlapping triggers
so reconnect and handle replacement cannot leave two timers or two lookups in flight. Disregard
a result from a disposed watcher or old hub/handle: it must create no block, notice or timer.
A replacement handle starts its own watcher.

Test the ancestor case: G has children P and Q, P has child A, A is adopted at P, then the
controller adopts Q at G without publishing another frame. A continuously connected, idle A
holder must discover its loss, including if A was already superseded or a lookup failed. With
fake time, reach hourly cadence, observe at least two healthy hourly checks without other
triggers, silently adopt Q, and detect loss on the next scheduled check. Repeat for superseded A
and a transient lookup failure. Hold a lookup open across disposal, hub change and handle
replacement; releasing it must have no stale effects, while the replacement gets its own schedule.
Verify that a root handle schedules no periodic check and overlapping triggers coalesce.

Also test connected A10/B20 siblings with adoption before and after delivery, controller adoption
without publication, an earlier dead A replayed to installed winner B and the inverse position
ordering. Cover dead-candidate skipping, healthy superseded catch-up, malformed topic/parent/child
identity, unknown/missing/failed status and both crypto paths. No case may create a false loss,
confirmation or recovery outcome.

### 9. Mailbox guarantee and retained-row costs

The mailbox contract remains live completion or expiry. A recipient can lose a mailbox message
by advancing past its sealing epoch before opening it, including with only one device. If a
future-node message reaches a device before that epoch is installed, leave it unacknowledged so
it can return on the next connection. Repeating proof need not resend an already transmitted
frame on the same channel. Node-qualified cursors protect app and commit logs only. Neither the
hub amendment nor PR 5 adds a mailbox drain barrier or same-channel early-delivery retry.

The hub keeps valid unproved pending rows until explicit acknowledgement, unsubscribe cleanup,
log trim/depth eviction or retention deletion removes them. A later proof releases only rows
still present. While held, rows consume storage but no receive credit or in-memory receive buffer.
Each accepted frame on a subscribed topic can create one row per recipient DID, and a mailbox
payload remains while any recipient row remains. Removed and dead-branch DIDs can keep accumulating
rows for nodes they will never prove; offline DIDs accumulate both readable and unproved rows.

Both stores default to log depth 1,000 and a maximum requested retention of 30 days; hosts can
configure them. Depth bounds retained log payloads per topic, not mailbox rows or total recipient
bytes. Purge uses the greatest of requested age, store default and subscriber retention.
`createHub` defaults to hourly purge with a seven-day age floor, and hosts can disable it.
SQL defaults to idle subscription reaping after 90 days, which stops new fan-out but keeps queued
rows deliverable under proof without subscribing again until their payloads expire. Memory has
no idle reaper.

Subscription caps and per-DID/per-topic request rates restrict inputs, not pending bytes. Channel
credit bounds only transmitted unacknowledged data. There is no hard recipient row/byte quota;
without timely purge, finite retention and bounded input, storage has no finite bound. Quotas and
proof-age subscription policy remain separate work.

## Ports and host surface

The activation branch exposes the creator and ordinary-peer reconciliation described in the
[MLS adapter README](../../../../packages/mls-rpc/README.md#hub-anchored-creation) and
[peer README](../../../../packages/rpc/README.md#hub-anchored-peers).

- **`PendingCommit`** (rpc): `onDiscarded()`, called on definite rejection or abandon, which closes the rotation signer. `hubWitness`. `signRotation` result gains the separate signed handover bytes, because hub publication takes the handover as its own field.
- **`GroupMLS`** (rpc): `hubController()`. `processCommit` gains the optional `transition` param.
- **`AnchorSlot`** (rpc): `proved` field.
- **`JournalEntry`** (rpc): exact signed rotation and handover bytes, and the node IDs needed for replay. Kumiai-owned parts become opaque bytes, as for the recovery record.
- **`RegistrationStore`** (rpc, new, per group): `get()`, `put(signedGenesis)`, `clear()`. A stored record on startup means this peer created the group and registration is pending.
- **`AdoptionObligations`** (rpc, new, per group): `put(record)`, `list()`, `clear(publishID)`. The record holds `publishID`, normalised hub `audience`, parent and child node IDs, `parentEpoch`, verified parent `signerKey` and `signerIndex`. Optional handover evidence holds `{ index, successorKey }`. The recorded signer proves transition history. Current verified hub authority chooses the signing key. After the journal clears, reconciliation compares the hub controller key and handover index against that evidence.
- **`ControllerSigner`** (rpc, new, host-wide, optional): `controllerKey({ genesisKey })` durably persists its secret before returning the public key for group creation. Repeated calls return the same key, including after restart. The host keeps every controller key for the group lifetime. `signController({ groupID, publishID, genesisKey, controllerKey, statement, signal })` returns a signature, or `null` when deferred to an external controller. Keys and signatures are algorithm-tagged (`{ alg: 'Ed25519'; bytes: Uint8Array }`) from the start, so a later post-quantum controller needs no port change. The union has one member for now. Kumiai rejects any other `alg`, because chain statements carry raw Ed25519 keys until a chain wire change adds another algorithm.
- **`RecoveryJournal`** (rpc): required. The record gains delegation and exact rotation bytes inside opaque kumiai-owned content.
- **`LogHub`** (hub-tunnel transport) and the hub mux: an optional chain capability (register, bind, prove, info, control, `liveHead`), the authenticated server DID used as proof audience, publish fields (rotation, handover, delegation, proof, node), fetch `proof` and `node`, and incoming transition/node metadata. An endpoint URL cannot supply the audience, so the capability carries it. Rendezvous-only recovery may inspect frame-free `liveHead` for discovery, but rotation CAS uses the authenticated delegated parent's head, never that live-head value or a normal fetch head.
- **App and commit cursor stores:** log-source qualification for all groups and additional audience/chain/node qualification for anchored groups, as requirements 3 and 4 specify. Hosts persist `hub:<storeID>` or `loopback:<id>` before peer construction or source-dependent journal writes. Hub adapters and peers receive matching `hubStoreID` expectations. In-memory coverage uses the same key.
- **Member publication records:** the sealing node accompanies exact protocol, inbox, reply and durable-outbox bytes through retries (requirement 2). A rebuilt ciphertext records its new sealing node.
- **Host callback:** `onSecurityNotice`. Pending adoption notices carry the requested `controllerKey`, or null. `otherHub` reports retained duties belonging to another audience. Other-hub duties do not affect state, lookups, clearance or timers. Statement bytes may change between requests for the same `publishID`.

## Group creation

A new kumiai creation function in mls-rpc owns the hub-anchored sequence. It takes the `ControllerSigner` and the group's `RegistrationStore`:

1. Generate `G`. Ask `controllerKey({ genesisKey })` for `C_0`.
2. Create the MLS group in memory with the hub anchor fields.
3. Derive `K_0`, the rendezvous key and the lane tags. Assemble and sign the genesis statement.
4. `RegistrationStore.put(signedGenesis)`.
5. Zero `G`.
6. Persist the MLS group state and return the group.

A failure before the registration write leaves no persisted MLS group. A host controller key may exist. A rejected registration write may have landed. A crash before MLS persistence can leave an orphan public record. Discard it only after durable inspection establishes that no group exists. An uncertain MLS persistence result must not cause a second group creation. After step 6, the registration coordinator registers before first topic use, retries on restart, and clears the record on acknowledgement. The group sends no invite or Welcome before registration succeeds, so its bound topics stay undistributed while the chain is unregistered.

The milestone sync session receives each shape before the PR that fixes it.

## The five PRs

### PR 1: commit lifecycle gaps

mls, mls-rpc, rpc, rpc-conformance. No peer behaviour change.

- `PendingCommit.onDiscarded`. The peer calls it on `HeadMismatch` and on abandon. `withRotationSigner` closes the signer on discard as well as acceptance.
- Remove commit carrying a handover, including revoke and lapse-removal routes.
- `GroupMLS.hubController()`, `hubWitness`, and the `processCommit` transition check.
- Tests: a retained rejected pending commit whose `signRotation` refuses; a real MLS removal carrying a handover that the controller then adopts through the direct `HubClient`; contract cases for `hubController` and `hubWitness`, including two leaves sharing a DID and a Welcome addition; a commit whose frame handover digest does not match is refused before persistence.

### PR 2: chain transport

Status (2026-12-11): complete. See `docs/agents/plans/completed/2026-12-10-spec-h-slice-3-chain-transport.complete.md`.

hub-protocol, hub-store, hub-server, hub-client, hub-tunnel, rpc mux.

- The `LogHub` chain capability (including `liveHead`) and authenticated audience. Publish and fetch fields. Proof refresh on reconnect, re-signing timestamped proofs.
- `JournalEntry` signed rotation and handover bytes, with exact-byte replay at the transport level.
- Bound fetch takes one pacer token. Unbound fetch stays at zero.
- Incoming transition metadata on fetch and receive.
- Bind the rotation's `committerDID` to the MLS committer (or to the delegation requester for an external commit) and to the frame's stamped sender. Compare `commitTopic` with the arrival topic once the transport supplies it.
- `chain/info` node status and controller handover index.
- Retryable codes exposed, and `superseded` surfaced.
- Tests: a real bound commit published and received through the wire fixtures, with metadata verified; Welcome admission proof and subscription over the wire; crash replay after another member adopted the child, with a journal-backed harness.

### PR 3: durable controller adoption

Status (2026-12-11): complete. See `docs/agents/plans/completed/2026-12-11-spec-h-slice-3-controller-adoption.complete.md`.

rpc, mls-rpc.

An adoption coordinator, tested on its own with real MLS handles and a real hub; the peer wires it in PR 5.

- `AdoptionObligations`, `ControllerSigner`, the `onSecurityNotice` contract and its notice kinds.
- Write-ahead ordering and the reconciliation table, controller consistency, signing lifecycle, `controllerStale` refresh on a later pass, and old-key signing during a handover.
- Tests: two-member removal adopted by the controller; every row of the reconciliation table; local and deferred external controllers; a crash after the journal clear; a returning member behind a legitimate handover is not flagged.

### PR 4: delegated recovery

Status (2026-12-12): complete. See `docs/agents/plans/completed/2026-12-12-spec-h-slice-3-delegated-recovery.complete.md`.

mls, rpc, mls-rpc, rpc-conformance.

- Recovery delegation exchange, target hub key, the `J`-signed rotation, a fresh delegation on `HeadMismatch` retry, and expiry handling.
- `RecoveryJournal` required, opaque record, no-journal path deleted.
- Tests: recovery restart from the journal, including restart after `notAfter`; a refused rejoin that does not strand the group; real-handle restore with bound authority and accepted-operation replay.

### PR 5: activation

Implemented on branch `feat/spec-h-activation` as of 2026-12-15. Final acceptance remains open.
The requirements below define the implemented scope and its acceptance matrix.

mls-rpc, rpc, integration tests.

Activation implements all nine exact-node possession requirements above. These include
sealing-node capture, source-qualified cursors, node-filtered drains, page switching and
status-based sibling handling with a continuous installed-node watcher. Hosts persist `hub:<storeID>` or `loopback:<id>`
source identity before peer construction and supply matching `hubStoreID` to hub adapters and peers.
Guarded binding reads and confirmation-before-adoption recovery ordering are settled contracts.
Vanished-binding checks use in-memory known success and surviving trusted same-audience records.
Hosts isolate imported cursors and external opens from peer evidence. Missing historical topics
are guarded as empty without binding them. Restart loses in-memory success, untouched cursor-only
topics cannot be enumerated, and no durable inbox receipt or general post-restart binding-loss
detector is promised. Final acceptance and the per-connection receive follow-up remain open.

- Implement all nine exact-node possession requirements as part of this PR's scope and integration gate.
- The creation function ("Group creation"), `RegistrationStore` and the registration coordinator. Genesis verification for joiners.
- Bound topic IDs on four lanes and historical anchors. Bind before retaining a topic.
- For bound topics, trust only explicit fetch `gap` for retention loss. Test a reader whose first proof starts at a child.
- Sign before journal and before `slot.put`, with exact-byte replay.
- Prove after adoption and on restart, with the `proved` slot field. Retry bounds. Security notices.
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
- `CommitTransition` becomes mandatory for anchored groups: refuse an anchored commit frame that arrives without one.
- Journal replay on a hub refusal other than a head mismatch, such as `SupersededError`: clear or recover the entry using `hubRetryKind`. Today the entry is kept and replay repeats the refusal.
- Delegated recovery publish on a refused topic: once the peer subscribes to the bound commit topic, the hub refuses that subscription for a rejoiner with rendezvous-only authority, and the mux then refuses publishes on it. A delegated publish must not require a working subscription.
- After the rejoiner proves at the child, re-arm its refused commit topic, as `reauthorize()` does today, before relying on live delivery.
- Tests: all nine section 10 scenarios through `createGroupPeer`: removal on every lane; two-member removal adopted by the controller; restart with a pending obligation, local and external; insider fork reported to the host; recovery restart; refused rejoin; Welcome admission; crash replay after another member adopted the child; the returning-member walk. Add the activation matrix below; the original scenarios remain required.

### PR 5 activation test matrix

Run both contract suites against real implementations and every double, including both real
mls-rpc crypto paths. Cursor ports and peer fixtures must cover the new qualification rules.
Unsupported-chain doubles must reject node-bearing operations rather than silently treating
them as unbound. Preserve all witness/self-committer, delegation, rendezvous-only, unproved,
guard and accepted-replay negative cases.

| Requirement | Integration and contract assertions |
| --- | --- |
| 1 - proof and lifecycle | Each installed epoch is proved and saved durably before reliance or journal clearance; restart preserves rollback evidence. No candidate recovery proof. Registration, historical topic preparation, confirmation gating, exact replay and controller duties retain their ordering. Guarded reads and confirmation before adoption are settled. Vanished-binding checks use in-memory known success and surviving trusted same-audience records, with host-isolated provenance. Missing historical topics are empty without binding; no durable inbox receipt or general post-restart binding-loss detector is promised. |
| 2 - sealing and CAS | Protocol, inbox, replies and durable outbox keep the sealing node with exact retry bytes, including two devices on one DID and an app anchor spanning epochs. Rebuild captures a new node; inline proof never selects it. Ordinary and delegated rotations use their explicit parent's head, independent of union/live-head metadata. |
| 3 and 4 - cursor identity | App and commit positions are source-qualified for every group and audience/chain/node-qualified for anchored groups, with existing commit epoch checks. Exact-key coverage alone supplies `after`; old-node drain precedes advance. Stop parent pages immediately, write child identity with child coverage and retain the durable strand flag. Union positions certify only their former view. No topic-only fallback. |
| 5 - reachable skips | P-to-C10/C20/P30 on an unchanged app topic delivers P30 and then C20 under separate coverage. Repeat with multi-epoch commit pages, restart between proof/cursor writes, future-node coverage, two same-DID devices, restored P with later C coverage, ten advances and five offline advances, on both real crypto paths. |
| 5 - source switches and limits | For app/commit stores in anchored and unanchored groups, same-topic positions from different hubs and hub-loopback-hub changes never reuse another source's position. Welcome children gain no unproved ancestors. Expired payloads, erased keys and another device's explicit mailbox ack remain unrecoverable. |
| 6 and 7 - sibling identity/effects | Intercept before strand/recovery effects. Applied commits retain full MLS/exporter/handover checks; non-applied commits validate arrival topic, envelope parent and derived child identity without rolling back. Earlier dead A10 versus installed winner B20 and reversed positions produce no false loss or confirmation. Skip excluded/dead candidates, catch up healthy superseded ancestors, replace only authentically dead installed branches. Unresolved/failed status parks the action without a losing strand; unknown nodes keep propagation/rollback handling. Malformed identity is ignored and reported. Exact applied-candidate confirmation keys remain mandatory. Unanchored classification stays unchanged. |
| 8 - triggers and silent adoption | Startup, reconnect, stale/superseded publish/bind refusal and another-node commit delivery query installed status; that delivery advances no commit cursor. Cover adoption before/after connected delivery and controller adoption with no publication. G/P/Q/A ancestor loss is detected while idle, including superseded A and failed lookup. |
| 8 - watcher cadence/lifetime | With fake time, verify 2/4/8/16-second then minute-to-hour retries, at least two healthy hourly checks, then silent adoption and loss at the next scheduled check. Repeat for superseded A and transient lookup failure. Coalesced triggers keep one watcher/lookup per audience/chain/handle. Hold a lookup across disposal, hub change and replacement: its late result creates no block, notice or timer; replacement starts afresh. A root schedules no periodic check. Keep this schedule separate from foreground/adoption/reconnect retries. |
| 9 - mailbox and storage | A future-node delivery remains unacked and can return on reconnect; duplicate proof need not resend it on the same channel. Retain live completion or expiry, including single-device epoch loss; add no drain barrier. Proof releases only surviving rows, held rows use no receive credit/buffer, unsubscribe/deletion retain their effects, and idle-reaped SQL rows deliver without re-subscription. Document per-DID receipts, defaults and the absence of a hard recipient quota. |

## Activation decisions

The public creator is `createHubAnchoredGroup(params): Promise<CreateGroupResult>` from the
mls-rpc root. It requires a signer, registration store and durable `persist` callback.
Ordinary anchored peers require authenticated chain capability and adoption obligations,
including controllerless anchors. Joiners may omit registration storage. Host secrets remain
host-owned. Signer requests route by genesis key and deferred requests return null promptly.
Approval calls `peer.reconcileAdoptions(): Promise<AdoptionResult>`. Notice/request `groupID`
is the final commit topic ID. Notices resolve through the host's local chain context.

Receive starts after asynchronous configuration preflight for all peer kinds. Configuration
failure or disposal before start makes no receive call. Unknown installed nodes allow exact
journal repair under rendezvous authority but no unarmed member walk. Explicit delegated
recovery publication and replay use rendezvous proof. Confirmation gates durable adoption.
Installed proof/save precedes targeted re-arm, which retries hub and local factory refusals.

Registry hosts pass the same ledger-entry slot to `createRegistryHandleAccess` and
`createGroupMLS`, so restored working handles receive the resolver. Same-DID commits from
another authenticated leaf apply normally. The own leaf is refused before resolver effects.
No leaf index is added to the RPC header port.

Non-root lifecycle checks continue hourly while live or superseded. Superseded status schedules
single-flight catch-up without a security notice. Failed lookups decide nothing. Stale-epoch
journal replay gets at most three catch-up/prove rounds per replay, then a typed failure retains
the exact journal and duty. No migration, anchored source switch or controller reset/reopen is
supported. Authenticated insider lockout requires a new group. Mailbox live completion or expiry
and the retention/storage bounds above remain unchanged.

The hub still permits one receive connection per DID. Same-DID devices alternate real online
connections. The newly connected device evicts the previous receiver. Reconnect coverage uses
outbox resealing with new bytes and a new node. Identical-byte retries retain their sealing node
within the connection generation. Simultaneous same-DID device rows wait for the
[per-connection receive follow-up](2026-12-15-hub-per-connection-receive.md), after PR 5.
Mailbox acknowledgement remains per DID.

## Left to the planner

- Final branch acceptance and host adoption of the published contracts.
- Per-connection receive ownership and concurrent same-DID device coverage in the linked follow-up.
- A general durable binding-loss receipt, if later required. The bounded evidence contract above is implemented.
- Docs: `reserved-namespaces.md`, `mls-standards-mapping.md`, `app-lane.md`, `wake-notifications.md` (Spec H "Left to the planner"), and the `G` lifetime amendment in Spec H.
