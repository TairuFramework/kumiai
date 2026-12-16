# @kumiai/rpc

High-level, MLS-aware group RPC for Enkaku. Wraps the pub/sub hub and the
broadcast primitives so a group is a first-class messaging substrate: address
the whole group (events), a subgroup, anycast a request, gather replies, or run
directed 1:1 RPC (request/stream/channel) to a single member - all over
epoch-rotating opaque topics, with an authenticated sender on every surface.

`peer.protocol(name).gather(prc, { param, quorum?, timeoutMs?, onReply?, signal? })` resolves with
the collected replies. `onReply` runs once per accepted reply as it arrives, with its authenticated
`senderDID` and the same object stored in the result array. Treat that object as read-only. A
throwing callback is ignored. Aborting `signal` resolves with replies collected so far. A signal
already aborted resolves `[]` without sending, including while the peer waits for initial readiness.

## The two consumer ports

group-rpc never imports MLS. It owns transport and orchestration; the consumer supplies the crypto
half through two ports:
- **`GroupCrypto`** - a synchronous epoch hint, `exportSecret(label, length?)` for as many epoch-bound,
  domain-separated exported secrets as there are labels, `wrap`/`unwrap` for app traffic,
  `frameEpoch` and `frameAAD` to read a sealed frame's cleartext metadata, optional `pending`
  storage for durable app delivery, and `sealEntries`/`openEntries` for a commit's ledger-entry blob.
- **`GroupMLS`** - the lifecycle half: read a Commit's own claims before touching it, apply the ones
  this member is in a position to apply, report the roster the apply left behind, and drive the
  recovery/ledger rendezvous.

`@kumiai/mls-rpc` implements both over a live `@kumiai/mls` handle. `@kumiai/rpc-conformance` is the
contract every implementation and every double must pass.

**Taking these ports means running that suite against your implementation.** A host that uses
`@kumiai/mls-rpc` gets both ports right by construction and inherits its conformance run. A host
that writes its own does not, and one method makes that most expensive: `exportSecret` is the member
of either port whose MOST CONSEQUENTIAL failure mode is silent. Derive its bytes from anything a
removed member keeps and nothing breaks - the group works, removals remove, the health monitor is
quiet - while an evicted member can still name and read the app topic, which derives from it.
`sealEntries`/`openEntries` rest on the same per-epoch removal boundary and fail the same way: a
hand-rolled seal keyed off anything but the epoch secret round-trips, throws nothing, and lets a
removed member open the ledger-entry blobs of commits enacted after its removal.

Four constraints a port implementation is most likely to get wrong, all of which the suite pins:
- **`epoch()` is a hint; decisions use the epoch a result reports.** A host's published epoch can
  lag its handle or, after a rolled-back transaction, run ahead of it. So every port result that
  acted on the handle carries the epoch it acted at, read under the host's handle lock:
  `exportSecret` returns `{ secret, epoch }`, `sealEntries` returns `{ sealed, epoch }`, `unwrap`
  returns `epoch`, `processCommit` returns `{ advanced, epochBefore, epochAfter }`, and
  `GroupMLS.readEpoch()` answers when no operation runs. The suite's epoch clauses set the hint one
  behind and one ahead and expect the same answers.
- **`unwrap` throwing is ordinary control flow**, not an error: it is how a retained frame says "not
  my epoch". A readable frame at another epoch must throw `FrameEpochError { frameEpoch,
  handleEpoch }` before anything is decrypted. The lane retains a frame only on that error's
  "ahead" answer; any other refusal marks it dead.
- **`readCommitHeader` returning `null` means "these bytes are not a Commit at all"** - never "a
  Commit I could not read". The lane files `null` as poison and steps over it, so a port answering
  `null` for every commit framed away from its own epoch makes a peer that fell behind read the
  group's entire future as garbage, walk to the end of the log, and report itself fully reconciled at
  a dead epoch.
- **`processCommit` returns `advanced: false` for anything it cannot apply, and throws only for a
  Commit it may yet apply**: one whose named ledger entries will not resolve from the Commit's own
  frame (a `MissingLedgerEntriesError`), or a fault that says nothing about the Commit, such as a
  resolver or store failure. A commit at another epoch, including one the handle moved past while
  entries resolved, is `advanced: false` with the handle's epoch. A fault makes the lane re-read
  the frame, so a port that throws on a commit it was never in a position to apply wedges the lane
  there forever - a late joiner would wedge on its own add-commit, the first frame it reads.

`sealEntries`/`openEntries` are deliberately not `wrap`/`unwrap`. The entry blob is opened from
inside the apply of the commit that carries it, and a ratchet-backed open mutates the handle, which
is unsound there however it is scheduled. Derived-key sealing makes opening pure, so the question of
when it is safe to open stops existing rather than being managed.

## The app lane: logged events

### Durable delivery (opt-in)

Supplying `GroupCrypto.pending` enables acknowledged delivery for events declared `retain: 'log'`.
For a conforming hub that appends and retains the frame until it is durably opened, the peer
delivers these events **at least once**, in log order per protocol, across process restarts and
handler failures. A successful handler return acknowledges the event; a thrown handler or failed
`pending.complete` retries the same record with backoff, holding later events in that protocol.
An event handler that never settles holds its protocol indefinitely. Disposing the peer does not
cancel an active handler; the host must settle its work or restart the peer to retry the record.
The handler context's `frame: AppFrameRef` identifies a logged delivery. Store a deduplication
entry keyed by `frame.id` in the same transaction as the handler's effect before returning.
External effects must be idempotent or reconciled by that id. A record may be delivered again if
the process crashes after the effect but before completion.

`AppFrameRef` includes `id`, `topicID`, `protocol`, anchor `segment`, and log `position`. The id
is derived from the topic and ciphertext, so it stays stable across replay. `pending.list()`
restores records at startup in `(segment, position)` order; `pending.complete(id)` is idempotent.
The port's `unwrap(bytes, { expectedAAD, frame })` must atomically save the consumed-key handle
state and the pending record before resolving. A failed save must leave the handle openable and
throw an error recognized by `isAppFrameStorageError`; the app lane retries without advancing
past that frame. `onAppDeliveryStalled` reports a persistent storage block, a missing protocol on
restore, or a future-epoch frame once per blocking frame. A missing-protocol record stays
pending and can be delivered after that protocol is registered on a later start. An operator can
call `retryAppDelivery(topicID?)` to reset backoff and schedule an immediate retained pull and
matching delivery workers without replacing the peer. It returns when the attempt is scheduled.
`onAppDeliveryResumed` reports the same group, protocol, topic, position, and optional reason once
the reported block clears through delivery, drop, dead-frame handling, or segment rotation.
Disposal does not report a resume. An operator can
accept a frame's loss with `dropAppFrame(topicID, position)`; it can explicitly discard a
missing-protocol record, but refuses a pending frame under a registered protocol. It also refuses
to drop a sealed frame behind an earlier pending or sealed frame, because the durable cursor cannot
record that drop until the earlier frame is settled.

Durable delivery is off when `GroupCrypto.pending` is absent. Ephemeral events remain best effort;
directed traffic and anycast requests and replies keep their existing live completion or expiry
semantics. Log-intent pushes only wake a retained fetch: pushed bytes and positions never become
pending records. The hub must have appended the frame to the topic log before pushing it.
Frames pruned before a read, or lost after a failed durable open followed by retention expiry,
cannot be recovered; `onAppWindowPruned` reports a visible gap. A hub that only sends a log frame
by mailbox also gives no durable guarantee. A frame published at epoch E and first fetched after
this peer has moved past E is refused: the peer cannot authenticate its sender after that move.
A hub can withhold or omit frames. A frame claiming an epoch above this peer's current epoch remains
retained with the cursor behind it even if a commit fetch omits the matching commit. It opens when the
peer reaches that epoch, or an operator can explicitly discard it with `dropAppFrame`. A forged
far-future claim can hold delivery until that drop; `onAppDeliveryStalled` reports the wait once with
`reason: 'future-epoch'`. A frame below the current epoch remains refused.
The existing commit-applied-before-anchor-saved crash window can still leave a restarted peer on
a stale app topic.

App-frame AAD is `[0x01, intent, ...UTF8(topicID)]`, where intent is `0x01` for log and `0x00`
for ephemeral. `frameAAD` reads this cleartext routing hint; only `unwrap` with the full expected
AAD authenticates it. Old bare-topic AAD fails to open, so mixed 0.9/0.10 app peers are
incompatible. Use `encodeAppAAD` and `decodeAppAAD` for the shared format.

An `event` procedure in a group protocol may declare `retain: 'log'`, which makes every dispatch of
it retained by the hub and pullable later, whatever the call site:

```ts
const chat = defineGroupProtocol({
  message: { type: 'event', data: { type: 'object' }, retain: 'log' },
})
```

Only `event` procedures may. `defineGroupProtocol` throws for a `retain` on anything else, and the
type rejects it too, so an erased type cannot slip one past. Correlation traffic
(`request`/`stream`/`channel`) is always ephemeral, and retaining it would be unsafe: a re-pulled
request re-fires its responder, and the rid/timeout/quorum machinery has no meaning outside its
original round.

Retention is the _protocol's_ word, never the frame's. A retained frame naming an ephemeral
procedure was published `retain: 'log'` by a member whose dispatch would not do that, and the drain
drops it.

### The anchor

App-lane topics are derived from an **anchor** - a secret and the epoch it was exported at - that
sits at the last commit which changed the roster, not at the live epoch. Both constraints meet only
there: a Remove must move it, because an evicted member keeps every topic ID it derived; an Add must
move it too, because MLS ratchets forward and a member added at epoch E cannot export any earlier
epoch's secret. `max(last add, last remove)` is the only epoch that is both after every removal and
holdable by every current member, and every member reaches it by applying the same commit, so they
agree natively. A rejoin rotates it as well, on the applied commit's own external flag - a rejoining
member's effective join is its rejoin epoch, and nothing a roster diff can see moves. So does a
stale-leaf replacement (a Remove and an Add of the same DID in one commit): the DID set is unchanged,
so the peer reads it from `RosterEntry.admission` - an admission present after the commit and absent
before it is an Add.

`GroupPeer.anchorEpoch()` exposes where it sits.

### The returning-member drain

A peer that was away pulls each app topic's retained segment and delivers it through the _same_
handlers the live bus server is built from, so a drained frame and a pushed one reach the host by the
same door. Its own frames are not delivered - the live fan-out never echoes a publisher its own
broadcast, and a drain that did would make a returning member the only one to see its own messages
arrive.

The rule that makes the durable cursor safe: **a cursor may only pass a frame that is DELIVERED or
DEAD.** A frame sealed below the handle's epoch is dead (MLS ratchets forward - those bytes are
ciphertext forever), as is one that claims this epoch and will not open, as are bytes that are not a
sealed frame at all. A frame sealed _ahead_ of the walk is neither: it opens once the walk gets
there, so the cursor stops behind it and the frame stays buffered. That distinction is what
`GroupCrypto.frameEpoch` exists for - `unwrap` throwing says "not my epoch" and cannot say which.

When the hub's retention floor has passed the position a peer had read to, the frames between them
aged out unread and the optional `onAppWindowPruned` callback says so. It is a notice, not an error:
the frames that survived are delivered either way. It over-reports (a peer whose own cursor frame has
aged out cannot prove nothing was published between it and the floor) and never stays quiet about a
real gap.

## Hub chain ports

`GroupCrypto` requires `hubEpochKey()`, `signHubProof(params)` and `signHubDelegation(params)`.
`HubEpochKey` carries the public key and its paired epoch, without exposing the signing seed.
`HubEpochSignature` carries the paired epoch, node identifier and signed statement.
`GroupCryptoSignHubProofParams` supplies `audience`, `requesterDID`, `chainID` and `issuedAt`.
`GroupCryptoSignHubDelegationParams` supplies `chainID`, `delegateKey`, `requesterDID`, `notAfter` and `nonce`.

`GroupMLS.hubAnchor()` returns `HubAnchorKeys | null`: a `genesisKey` and nullable `initialControllerKey`.
Hosts implementing either port must supply these members and pass the contract suites.

`PendingCommit.signRotation` is optional in the port and takes a `RotationTranscript`, returning `SignedRotation`.
The transcript binds `chainID`, `committerDID`, `commitTopic`, `expectedHead` and `publishID`.
The result carries `epoch`, `parent`, `child`, `childKey`, `signed` and nullable signed `handover`.
Every pending commit built by `@kumiai/mls-rpc` supplies this signer.
Proof, delegation and rotation signing require a hub anchor and a `chainID` equal to
`deriveChainID` of its genesis key. Rotation signing refuses after acceptance or discard and requires the
child epoch to be the parent epoch plus one; the parent epoch key signs the statement.
`exportRecoverySecret` must return at least 32 bytes.

`PendingCommit.onDiscarded()` means this in-memory pending commit will never see `onAccepted`.
It is not a hub refusal: a hub-accepted commit may still be discarded and later adopted through
journal replay. Never attach durable cleanup to `onDiscarded`.
`PendingCommit.hubWitness` is `null` for an unanchored group, otherwise `{ needsController }`.
It requires controller adoption when the child has no surviving parent DID other than the
committer; multiple leaves sharing a DID count once and new Welcome members do not count.

`GroupMLS.hubController()` returns `{ key, index, history }` for the verified controller chain,
or `null` without a hub anchor. The index starts at zero and `history[index]` is the current key.
`processCommit` accepts optional `CommitTransition` metadata: signed `rotation` bytes and nullable
`handover` and `delegation` bytes. A mismatch refuses with `refusal: 'transition'` before persistence.
The MLS removal builders accept optional `hubHandover`, including lapse removal and proof
revocation, and carry its digest in the rotation. A removal with a handover still requires an admin.


## Commit transitions

`JournalEntry.transition?: HubPublishTransition` stores byte `rotation` and nullable byte `handover` and `delegation`.
Commit journals must preserve this optional field through `put` and `get` for publication replay.
Commit replay republishes the journalled transition bytes unchanged.

## What a host must supply for the commit lane

`mls`, `journal`, `anchorStore`, `appCursorStore` and `adoptJournalled` arrive **together or not at
all** - the params type is a union, so a host cannot wire a subset. Each missing piece is a silent
failure:

|                                                                                         | Without it                                                                                                                                                                            |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `journal` - durable single slot, written before every publish, cleared on both outcomes | every commit whose process died in the acceptance window is silently lost                                                                                                             |
| `anchorStore` - one slot, overwritten on every rotation, read once at construction      | the peer re-seeds the anchor at its live epoch on the next restart and silently partitions from its own group, deriving topics no member that stayed up is on                         |
| `appCursorStore` - a read position per topic, written as each drain finishes            | the peer re-reads its app history from the hub's oldest retained frame every restart, re-delivers what it already delivered, and has nowhere to notice the retention floor passing it |

Neither the anchor nor the cursor can be re-derived. The anchor sits at an epoch the live handle then
runs past, and MLS ratchets forward, so a rebooted handle can never re-export it.

MLS peers require the per-group `recoveryJournal: RecoveryJournal` peer parameter.
It stores opaque recovery content and owed re-enact intent, commit identities, publication positions,
adoption fingerprints, and abandoned publication identities.
Recovery content includes commit bytes and publication and request metadata.
It stores no secrets: no private keys, MLS pending state, or confirmation keys.
Hosts must atomically persist each journal operation across its record, intent and abandoned identities.
The peer persists the commit cursor before pruning identities strictly behind it.
Hosts must pass `testRecoveryJournalConformance` from `@kumiai/rpc-conformance`.

`adoptJournalled` is the restart half of a pending commit's `onAccepted`, and must be idempotent: the
peer cannot tell an entry whose `onAccepted` already ran from one whose process died before it, so a
Welcome goes out again - at-least-once, by design. For an accepted unanchored commit,
an installed epoch greater than the journal's framing epoch establishes that adoption already ran.
Replay saves the cursor and settles the journal without calling `adoptJournalled` again. Anchored
accepted replay checks the authenticated installed child identity before avoiding another advance.

The hub is asked to retain both the commit log and the app log for **28 days** by default. Two days
below the reference hub ceiling, deliberately, so an upward override has somewhere to go: a hub
refuses a retention above its ceiling rather than clamping it, and a default sitting exactly on the
ceiling would make every upward override an outright refusal - leaving the peer not a subscriber of
its own commit topic. The two windows are aligned so there is no span in which a returning member can
rebuild its membership but not its messages.

## Host notices for commit strands and recovery

`GroupPeerParams.onStrand` reports when the commit walk finds evidence that this peer is stranded.
One observation marks one stranded episode; further frames stay silent unless they provide strictly
stronger evidence. A successful recovery, including a bootstrap completed later, ends the episode.
The next strand starts a new one. A failed attempt leaves the episode open. The state is in memory,
so restarting a peer can produce a new observation for the same strand.

Each `StrandObservation` names the stable commit-topic `groupID`, the frame's log `position`, the
peer's `localEpoch`, a `kind`, and a `confidence`. `claimedEpoch` comes from the cleartext header;
`commitDigest` identifies the commit bytes. Both are `null` for an unreadable future version.

| Kind              | Confidence      | What the evidence establishes                                                                                                                                                                          |
| ----------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `own-unmerged`    | `authenticated` | Sender data proves this device sealed a commit at this epoch that the hub now places in the log. Commit content is unverified; a hub can tamper beyond the ciphertext sample or fake acceptance. Heal. |
| `fork-losing`     | `observed`      | This peer enacted different commit bytes at that epoch and is on the branch that loses the log-position tiebreak. The other commit is not authenticated.                                               |
| `ahead`           | `claimed`       | A frame's cleartext epoch is ahead of this peer. A commit-topic publisher can forge that claim.                                                                                                        |
| `unknown-version` | `claimed`       | A frame's handshake or commit-frame version cannot be read by this build. Its epoch and commit bytes are unavailable.                                                                                  |

`GroupPeerParams.onRecovery` reports `started` and exactly one terminal event (`succeeded` or
`failed`) for each attempt. The event's `attemptID`, `groupID` and `trigger` (`automatic` or
`consumer`) stay the same. A failure has reason `no-responder`, `deadline`, `bootstrap-failed`,
`disposed` or `error`; `error` includes the thrown value. Success means both the rejoin and ledger
bootstrap completed. If a rejoin landed but bootstrap failed, a later lane operation can finish it
and emit `bootstrapped` with that failed attempt's ID. This closes the stranded episode.

`started` is dispatched asynchronously as the attempt begins, before any rendezvous reply or
terminal event is required. It can arrive while the attempt is waiting on a port call; an observer
that disposes the peer then ends the attempt with `failed` (`disposed`).

An unconfirmed recovery retries confirmation of the same commit while its request key lives.
The key is retained for 120 seconds, or the recovery deadline if longer. After expiry, an
unconfirmed candidate with a known publication position is durably abandoned before a later
attempt requests fresh GroupInfo and publishes a replacement. Without a responding member no
replacement is published. A candidate whose local adoption has started is retained. Owed entries survive
replacement. For groups without a hub anchor, superseded and refused confirmations retain the
one-fresh-publication session limit.

Automatic healing and calls to `recover()` share one in-flight attempt. Joiners get its result or
error. They do not start another attempt. Owed `reenact` entries stay durably owed until the
applied MLS ledger holds them. `recover()`, `commit()` and `replay()` hand each entry out at most
once per peer instance. A direct `recover()` can therefore return entries retained by an earlier
automatic heal. A fresh peer hands out every entry still owed - hosts may receive the same entries
again after a restart and must re-enact them idempotently.

`onStrand` and terminal `onRecovery` notices run after the producing commit-lane operation settles.
`started` is dispatched earlier. None is awaited; throws and rejections are swallowed. `onAppWindowPruned`
retains its existing behaviour.

## Recovery journal abandoned publications

`RecoveryJournal.abandoned()` returns an isolated snapshot of abandoned publication identities: opaque `position` and `identity` fields.
`markAbandoned` atomically marks the matching record and remembers its identity before allowing replacement.
Repeated markers are idempotent. Markers for other publications change nothing.
The list survives record replacement and `clear(publishID)`, independently of records and owed intent.
The walk skips work only when both `position` and opaque `identity` match a listed publication.
`forgetAbandonedBefore({ position })` idempotently removes identities strictly before the supplied durable commit cursor.
The peer calls it only after persisting that cursor, or after loading it on restart.
Entries at or ahead of the cursor remain recognisable. Failed pruning safely retains extra entries.
A stranded cursor advances through abandoned work only when the peer was not already stranded.
Earlier unresolved commits therefore remain available after restart.

`put` accepts only unpublished records, without `position`, `fingerprint` or `abandoned`.
Reusing a stored `publishID` requires identical opaque `identity` and `content` bytes.
An identical re-put preserves existing outcome fields. A different payload rejects without changing journal state.
`markPublished` rejects abandoned records. For an open record, the first successful publication marker wins.
`markAbandoned` rejects a position different from the record's published position without changing the record or identities.
Markers for another publication remain no-ops. Identical repeated markers remain idempotent.
Positions use the peer walk's lexicographic string ordering. The abandoned snapshot has no specified ordering.

Bootstrap intents name their recovery `publishID`.
A restart finalises bootstrap only for an adopted or already cleared publication.
An unresolved successor lookup preserves `awaitingBootstrap` until reconciliation proves the outcome.
Only a lost, abandoned or proven unadopted publication moves its entries into `inFlight` for a later heal.

Malformed recovery envelopes, unsupported content versions and malformed intents raise
`RecoveryRecordError`. For a record the error names its `publishID`; for an intent it has
`publishID: null`. Recovery is blocked without changing that row. The host may repair or remove
it; reconciliation reads it again and lifts that source's block without a restart. Intent writes
are refused while the intent is blocked, and owed entries remain stored until it is readable.

`RecoveryConsistencyError` means a delegated child exists but the hub refused both exact-byte
replays. It names the publication and child and keeps the record. The host should investigate the
hub and journal before calling `recover()` to retry, or restarting. Removing the row or replacing
it under another publication ID also lifts this block. Record, intent and consistency blocks are
independent; repairing one does not clear another. Blocked recovery schedules no retry timer,
while commit application and catch-up continue. Each block reaches `onRecovery` once as a
`failed` event with `reason: 'error'`, `trigger: 'automatic'` and the blocking error. An attempt's
own failure event counts as that notice. A block notice raised outside an attempt has no preceding
`started` event. Repeated reconciliations do not repeat it; a lifted block
that returns, a different source or a different `publishID` produces another notice.
Startup, `replay()`, commit reconciliation and recovery attempts read the journal.
The intent is read at startup and while it blocks recovery. Between those reads the peer owns it.
A heal requested before or during the block survives it. After an operation lifts the last block,
recovery resumes by itself once that operation settles. A failed `recover()` with a retryable outcome,
including a block, counts as a recovery request. Repair without a recovery request starts nothing.
The resumed attempt reports `trigger: 'automatic'`, and its owed entries come back from a later
operation, not from the failed `recover()` call.

After a restart, a delegated attempt without a stored position is replayed before any chain lookup,
even after its delegation expires. A record with a stored position is not sent again.
An accepted attempt without a matching local adoption fingerprint is abandoned at its original position.
A refused attempt keeps the owed-entry intent and is retried with a fresh request and delegation
against the parent's current head.

In a hub-anchored group the peer establishes installed epoch or rendezvous authority before
recovery. Rendezvous-only authority reads the delegated parent head through chain information.
It does not authorise ordinary commit-topic fetches.

Delegations live for 600 seconds on the responder's clock.
The hub accepts `now <= notAfter <= now + 900` seconds.
This allows a responder clock up to 300 seconds ahead, or 600 seconds behind minus delivery time.
Larger skew causes refusal and is not repaired by retrying.

## Hub-anchored peers

Create a controlled anchored group with `createHubAnchoredGroup` from the
`@kumiai/mls-rpc` root. Its public signature is
`createHubAnchoredGroup(params: CreateHubAnchoredGroupParams): Promise<CreateGroupResult>`.
The [MLS adapter README](../mls-rpc/README.md#hub-anchored-creation) describes the parameters
and durable creation order. Use ordinary `createGroupPeer(params)` for the resulting group.

Activation follows the immutable `hubAnchor()`, including controllerless anchors.
Anchored peers require the MLS port, durable `adoptionObligations` and authenticated
`hub.chain`, in addition to the normal peer stores. These fields are optional in the shared
parameter type but required at runtime for anchors. `registrationStore` is optional on existing
peers and joiners. Only the creator requires it. With a pending public record, startup registers
its exact signed genesis and clears it only after acknowledgement. Otherwise it verifies genesis
through chain information. A crashed, unregistered creator without its record receives
`HUB_NODE_UNKNOWN`. The peer cannot reconstruct genesis.

The peer verifies genesis and controller history, proves each installed epoch, saves
`AnchorSlot.proved`, and prepares bound topics before opening member publication.
Commit, rendezvous, protocol and inbox lanes use `deriveBoundTopicID` once on their original
tags. Historical anchors use the same rule. Live member topics bind before retain or send.
Historical reads use guarded bindings and installed-node filters. The peer drains each node
before advancing, then discards the parent page and uses the child's own cursor coverage.
Saved proof is rollback evidence. A missing matching saved node or chain blocks with
`RollbackSuspectedError`, retains journals and reports `rollbackSuspected`.

Every peer defers mux receive startup until asynchronous anchor configuration and expected-store
capability checks succeed. An anchored crypto-only configuration rejects through `ready` before
capture, retention, runtime activation or hub calls. Disposing before startup never opens receive.
Listeners registered before startup are retained. A supplied `hubStoreID` also requires matching
adapter `info` and connection-gate support. The adapter checks each authenticated connection
before receive, acknowledgements or requests.

### Controller custody and host approval

The host owns controller secrets for the group's lifetime. Kumiai receives public keys and
signatures only. `controllerKey({ genesisKey })` persists the secret before returning and
repeats the same lookup after restart. Keep previous keys for pending handover duties.
Both signer methods route by algorithm-tagged `genesisKey`, never the application's MLS ID.
`signController({ groupID, publishID, genesisKey, controllerKey, statement, signal })`
returns a signature or `null` promptly when approval or an external controller is needed.
Do not leave the request open while waiting for a person.

After approval, call `peer.reconcileAdoptions(): Promise<AdoptionResult>`. The exported
`GroupPeerAdoptionMethods` adds this method to `GroupPeer`. `AdoptionResult` contains `state`
and `pending`. It requests fresh evidence and statement bytes through a host-request reconciliation.
An external controller may instead verify its own group copy and submit the approved statement.
The peer owns reconciliation on its serial lane. Hosts need not wire a separate coordinator.
Foreground operations do not wait for controller approval. Unanchored reconciliation returns
`{ state: 'ready', pending: 0 }` without store or hub work.

`onSecurityNotice` reports forks, dead installed branches, controller/epoch-key mismatch,
rollback suspicion and pending adoption. Its `groupID`, like the signer's, is the final commit
topic ID, not the MLS group identifier. Route notices through a local `chainID` context map.
Notices carry no genesis key. They are observational and may be regenerated after restart.
Lifecycle background failures reach `onError({ error, trigger })`.

### Lifecycle checks and replay

Startup, reconnect, off-node commit delivery and stale or superseded publish/bind refusal check
authenticated installed-node status. Off-node delivery never advances commit coverage.
A non-root anchored handle also checks after 2, 4, 8 and 16 seconds, then doubles from one minute
to one hour. Checks continue hourly while live or superseded, even with no adoption duties.
A superseded result schedules catch-up without a security notice. Catch-up is single-flight
per lifecycle generation. Overlapping statuses are dropped and the next trigger can retry.
A failed lookup decides nothing. Only authenticated dead installed status establishes branch loss.
Root handles need no periodic check. Disposal, connection change or handle replacement invalidates
old results. `drained()` waits for started work. A healthy watcher result alone cannot reopen
publication or lift a security block.

An unknown installed node closes ordinary publication. Rendezvous authority permits exact journal
repair and recovery, but no installed-proof member walk starts until that proof succeeds.
Unknown-node retries use 2, 4, 8 and 16 seconds, then minute doubling capped at one hour.
Explicit delegated recovery publications and exact replay use rendezvous proof on the final
commit topic. Other commit publications use installed epoch proof. Confirmation precedes durable
recovery adoption and installed-child proof. Saved proof precedes targeted subscription re-arm.
Both hub and local proof-factory refusals are retried as the lifecycle re-arms.

Journal replay classifies refusals. A stale epoch gets at most three catch-up/prove rounds per
replay operation, then a typed failure with the exact journal and duty retained. Refresh retries
the same signed bytes and publication ID. Accepted replay retains the original position and
completes adoption/proof before clearance. Definite head loss follows journal clearance and
lost-intent reconciliation. Terminal invalid or security refusals retain evidence for host repair.
Ambiguous outcomes never justify clearance.

Commits from another leaf of the same DID are accepted through normal MLS validation.
Only this handle's own leaf is refused as a self-commit when the authenticated leaf index is
available. The leaf index is local MLS metadata and is not added to the RPC header port.
The hub currently binds one receive connection per DID. Same-DID devices must be online one
at a time. A newly connected device takes over and evicts the previous receive connection.
Mailbox rows and acknowledgements remain per DID, so either device can acknowledge a row.

### Delivery and deployment limits

Mailbox delivery remains live completion or expiry. Advancing past a message's epoch before
opening it can lose it. Future-epoch frames stay unacknowledged for redelivery on reconnect.
Repeating proof need not resend a transmitted frame on the same channel. There is no mailbox
drain barrier. Node-qualified cursors protect logs only. Proof cannot restore expired frames,
erased keys or acknowledged mailbox rows.

Unproved recipient rows remain until acknowledgement, unsubscribe cleanup or payload deletion
through trim, depth eviction or retention. A subscribed topic can add one row per recipient DID
per frame, including removed or dead-branch DIDs. Held rows consume storage without receive
credit or in-memory receive buffering. Both stores default to log depth 1,000 and maximum
requested retention of 30 days. Purge uses the greatest of requested age, store default and
subscriber retention. `createHub` defaults to hourly purge with a seven-day age floor. Hosts can
disable it. SQL defaults to idle subscription reaping after 90 days. Queued rows remain readable
under proof until payload expiry. Memory has no idle reaper. Depth bounds log payloads per topic,
not mailbox rows or recipient bytes. There is no hard recipient row/byte quota or finite total
storage bound without timely purge, finite retention and bounded input.

Deployment requires fresh hub, anchor and cursor stores. There is no legacy migration,
immutable-anchor retrofit, anchored source migration, or controller reset/reopen. Authenticated
insider lockout requires a new group. Groups without a hub anchor keep their wire bytes, topics,
AAD, undelegated recovery and gap handling, and perform no chain, registration, proof or controller
work. Source-qualified cursors and deferred receive startup apply to all peers.

## Controller adoption coordinator

`createAdoptionCoordinator` reconciles durable adoption duties against authenticated MLS controller history and the hub.
Ordinary anchored peers wire it into their lane and gate bound publication on `state() === 'ready'`.
Hosts using the standalone coordinator must provide the same lane and publication gate.

- `AdoptionObligations` - durable insert-or-identical records, isolated nested bytes, scoped idempotent clears. `list()` returns rows as stored and rejects when a row cannot be decoded. Report undecodable rows with `AdoptionProtocolError`. A malformed record blocks the group and identifies its publishID when it is a string. `clear(publishID)` is called only when the duty is settled or lost; the host drops any prompt or relay it still holds for that publishID.
- `ControllerSigner` - persists keys before returning, retains every controller key and repeats genesis-key lookups across restart and concurrent calls.
- `signController` - signs the requested bytes and key, or returns null promptly. One open request delays other duties in the group. After null, its `signal` no longer reports anything. A later request with the same publishID replaces the earlier request.
- `chain()` - returns a stable capability object for as long as the connection's capability is the same. Missing capability blocks publication.
- `runInLane`, journal, replay, catch-up and proof callbacks - share the peer's serial operation. Save proved child position before clearing the journal.

Startup, reconnect and adoptedRotation checks can recover security blocks. Ordinary transient failures retain retry, including without duties.
Signer faults report failed without blocking publication. A lifecycle trigger, hostRequest or changed statement or key permits another request.
After approval following null, call `peer.reconcileAdoptions()` on an ordinary peer.
Standalone users call `reconcile({ trigger: 'hostRequest' })` to request fresh statement bytes.
Requests during a signing pass or open request coalesce into one further pass. Disposal drops that pass.
A transient hostRequest failure restores the preceding state, rejects to the caller and keeps retry armed.
Before any successful initial check, it leaves publication blocked until a retry succeeds. It never lifts a security block.
A check that finds a changed statement or key aborts the open request and queues one replacement after it closes.
Each observed change permits at most one replacement. A changing hub cannot cause an automatic signing loop.
Malformed control replies block and reach onError even when the following recheck fails, with that failure as the cause.
`AdoptionSignerError` identifies unusable signer results through the public entry point.

For a malformed stored record, repair or remove the row in the host's own storage, then restart or run a lifecycle check (startup, reconnect or adoptedRotation).
Kumiai never calls clear for a malformed row. Store decoding errors cannot reliably be separated from other protocol failures, so recovery uses the same lifecycle triggers as other security blocks; hostRequest cannot reopen the group.
Removing the row means this device never asks for that adoption again. Unless something else adopts the child, the parent epoch stays live on the hub, including for a member the rotation removed.
Notices run outside the lane. Dispose the coordinator and await `drained()` before transferring its stores. Checks resolve disposed after disposal.
Hosts and doubles run the adoption-obligations and controller-signer suites from `@kumiai/rpc-conformance`.

## Durable peer stores and log sources

Stores start fresh. Hosts must not reuse old topic-only cursor rows. Each group has its own
`RegistrationStore`: `get(): Promise<Uint8Array | null>`,
`put(signedGenesis: Uint8Array): Promise<void>`, and `clear(): Promise<void>`.
Put is insert-or-identical: conflicting bytes reject without overwriting. Reads and writes own
copies of the signed public genesis bytes. Resolved writes are durable. A rejected write may
have landed, so reload before deciding the outcome. Clear is atomic and idempotent.
Joiners need not supply a registration store.

Every `AnchorSlot` contains `anchor`, required `proved: ProvedPosition | null`, and optional
`pending`, including `admissionsBefore`. Proof records contain `audience`, `chainID`, `nodeID`
and `epoch`. Save the entire merged slot, retaining proof and pending evidence. Stores own
nested byte and array copies. Unanchored peers save `proved: null`.

Every peer requires a host-owned `logSource`, a stable non-empty string of at most 128 printable
ASCII characters. Persist its association before constructing peers or writing source-dependent
journals. Use `hub:<storeID>` for hub logs and `loopback:<id>` for loopback logs. Source equality
is exact. Endpoints and audiences alone do not identify a log. `hubStoreID` is optional.
Invalid sources throw `HubActivationError` in the `configuration` phase before peer side effects.
The error also supports `registration`, `genesis`, `proof` and `binding` phases and retains its cause.

`AppCursorKey` is `{ source: string; topicID: string; authority?: { audience: string;
chainID: string; nodeID: string } }`. `AppCursorStore.load(key)` returns a position or null.
`save({ ...key, position })` atomically persists it. Each field participates in the namespace.
Unanchored keys omit authority. Anchored keys require it. MLS peers require this store.
Crypto-only peers may supply it.

`CommitCursor` is `{ source: string; position: string | null; epoch: number; stranded?: true;
authority?: { audience: string; chainID: string; nodeID: string } }`.
An anchored cursor seeds a fetch position only when source, audience, chain, installed node
and epoch all match. Existing `stranded: true` flags remain blocking even on a mismatch.
Non-stranded ancestors and foreign-source, audience or chain cursors are ignored. Same-source,
audience and chain cursors ahead of the installed epoch, or at the same epoch on another node,
are checked as authenticated saved-node evidence before being discarded. A missing node or
unknown chain raises rollback suspicion and leaves the cursor untouched. After a non-stranded
mismatch, the walker persists and reads back fresh installed-node coverage with a null position
before reading without `after`. Selection uses durable and authenticated state, including on
restart. Source association belongs to host metadata. Recovery journal envelopes are unchanged.

MLS parameters also accept `controllerSigner`, `onSecurityNotice`, and
`onError({ error, trigger })` for the anchored lifecycle. Anchored peers require
`adoptionObligations` at runtime, even without a controller.


## Host source ownership and handoff

Start deployments with fresh hub, anchor and cursor stores. There is no legacy reader or
migration service. The host durably associates each group's stores with its log before peer
construction and before the first source-dependent normal or recovery journal write. A
`logSource` is a non-empty string of at most 128 printable ASCII characters, compared only
for equality. For a new hub association, call authenticated `HubClient.info()` directly and
persist the association with `logSource: "hub:<storeID>"` and `hubStoreID: storeID`. Obtain loopback IDs from the
durable log owner and persist `loopback:<id>` for that log. Endpoint URLs, server DIDs and
absence of cursors cannot establish ownership.

On restart, use the saved association, including when either journal exists without a cursor
or the hub was reset while stopped. Fresh `info()` must never overwrite that association.
Resolve uncertain metadata writes by inspecting durable storage before allowing construction
or journal writes. Construct adapters and peers from saved expectations without awaiting
adapter readiness: offline construction is supported. Supply the same `hubStoreID` to the
adapter and its views. The checked connection gates first use and every reconnect. Conflicting
view expectations fail before topic use. Omitting `hubStoreID` leaves change detection to the
host. Keep the live log, source and adapter expectation immutable.

An unanchored source switch requires idempotent settlement and durable clearance of the
normal `CommitJournal` against its original log. Disposal and `drained()` follow. Durable
cleanup then removes the recovery record and abandoned positions while preserving
owed-entry intent. Disposal and
drain alone do not establish journal clearance. An accepted journal's `acceptedAs` and an
unaccepted journal's exact signed commit and `expectedHead` belong only to the original log.
If that log is unavailable, reset or uncleared, retain the journal and original ownership and
block replacement construction. Retain original ownership metadata through uncertain cleanup
or reassignment writes until durable inspection resolves the outcome. Reassign ownership
only after every obligation completes. Then use the new source namespace with empty pending
stores and no copied commit or app coverage, so initial fetches omit `after`. Anchored source
reassignment is unsupported. Own a group with one peer and complete disposal and drain before
handover. Shared hubs remain host-owned.

Restart the hub whenever replacing or recreating its database. Drop existing connections and
invalidate queued work before serving the new log. Continuously connected replacement is
unsupported. Each server start reads and caches `storeID()` once. SQL `hub_meta` identity
survives reopen. Memory identity lasts one store construction. IDs provide equality and
linkability only: cloning or restoring an ID does not certify unchanged data.


`PendingRecovery.judgeVerdict` may run repeatedly for the same candidate over at least 120
seconds. It must re-read the state it needs and cannot depend on one-time state captured in
`applyRecovery`. Recovery records contain positions from one hub. Clear the open record and
abandoned positions durably during an unanchored handoff while retaining owed-entry intent,
before reassigning the source and constructing its replacement peer.


## Installed proof evidence

An anchor slot's `proved` position records a successful installed-node proof for one
hub audience and chain. It is rollback evidence, independent of obligations and cursor
coverage: it never selects a fetch node or advances a cursor. Check the exact saved
node before replay, catch-up or replacement proof. A missing matching node or chain
blocks activation as suspected rollback. Another audience or chain is not relabelled.
Only a successful proof of the installed MLS handle may replace this evidence,
including after confirmed recovery to a lower or same epoch.

The private slot queue serialises proof and anchor mutations against freshly loaded
storage. Pending, capture, keep and repair updates preserve `proved`. A rejected save may have landed. Retain newly proved evidence in memory. Reload durable
state and persist any missing retained proof before allowing another anchor mutation. A failed
reload parks mutations until an explicit lifecycle `load()` succeeds. Proof factories
remain disarmed until proof persistence succeeds. Reconnect and lifecycle invalidation
must disarm them. Rendezvous signing uses the narrow recovery-secret exporter wired
from `GroupMLS.exportRecoverySecret`, and clears the exported secret and derived R
private key in `finally`. Ordinary anchored peers compose these private helpers during
startup and persist installed proof before arming bound publication. Hosts provide durable
anchor storage and the narrow MLS exporter. The peer owns proof orchestration.

The private anchored app drain prepares every actual walk step, including MLS epochs that
share an app anchor. Historical topics use guarded subscriptions and `requireBound` reads.
Member reads also select the installed node with `bound: true`. A missing historical
binding is empty for that step only when no trusted evidence contradicts it. An explicit
per-node `gap` reports retention loss. Sparse positions and empty pages alone do not.
An anchored first-read gap uses `cursor: ''` in the notice, including for empty pages.
Notice deduplication uses the complete cursor key. Rejected cursor saves retain completed
frames until an exact-key durable reload resolves the outcome and any retry succeeds.
Reset reloads durable coverage without discarding pending persistence work.

App cursor coverage uses the complete source/topic/audience/chain/node key in memory and
in durable storage. Parent coverage never advances a child's cursor. Before the first
guard or possible bind at an installed node, the binding coordinator loads that exact key
from the host's durable cursor store. A surviving cursor, trusted pending record, or prior
validated binding success makes a vanished binding a rollback suspicion and prevents repair.
Old subscriptions and cursor keys remain available across anchor changes.

Hosts must isolate peer cursor and pending stores by authenticated audience and source.
Only records produced by this peer's guarded reads belong in those stores. Imported cursors,
public unwrap results and external opens must use separate stores. Inbox ingress creates
no durable receipt. Provenance is a host ownership contract, not a field on pending records.
Detection covers touched topics with surviving trusted evidence, and makes no claim for
untouched topics or a restart after all trusted records have disappeared. Ordinary anchored
peers use the private binding coordinator for current and historical topics. Hosts supply
the isolated durable stores. The peer owns guarded reads and binding preparation.

## Confirmed anchored recovery

The private `createAnchoredRecoveryFlow` owns attempt and restart orchestration. It stores the opaque signed attempt before publishing its exact rotation, delegation and
publication ID. It then persists the accepted position and candidate fingerprint before
waiting for confirmation over the bound rendezvous topic. Confirmation authenticates the exact applied commit and key.
It grants no candidate possession. Only confirmed candidates proceed to durable owed-intent
reconciliation and durable MLS/anchor adoption. The flow verifies the installed handle's
fingerprint before calling the finalisation tail. Ordinary anchored peers select this private
flow for recovery attempts and restart reconciliation. Hosts supply the durable recovery
journal and MLS adoption implementation. The peer owns confirmation and recovery ordering.

The private `finishAnchoredRecovery` tail starts only after confirmation, fingerprint and
owed-intent reconciliation, and durable installation of the recovered MLS child. It proves that installed handle and saves its exact-node proof through the anchor slot
queue. It then awaits preparation, rearms the commit topic, checks the lifecycle, builds
the runtime and clears the recovery record, in that order. Preparation supplies the child-qualified
cursor and page replacement and anchor preparation. Confirmation, adoption and restart
selection belong to the caller. Confirmed recovery uses an explicit walker replacement that
persists fresh child-qualified coverage before retiring the prior page and stranded state.
Ordinary non-stranded mismatches follow the authenticated selection rule above. Only confirmed
recovery clears an existing durable strand flag.
Rejected cursor writes block build and clear until durable readback resolves them. The tail
never reconstructs a candidate from journal or hub bytes.

Failures preserve the recovery record until runtime build succeeds and leave owed intent
unchanged. A rejected save or clear may already have landed: resume from durable installed
state and resolve slot uncertainty before advancing. Clearing the record must be idempotent.
A lost clear acknowledgement does not undo a durable clear. Cancellation stops further steps
at operation boundaries while started host work remains owned by the caller.

On restart, replay an unpublished stored attempt before commit reads or mutable delegation
expiry/nonce decisions. Accepted-operation replay returns the original position. A stored
position suppresses republication. A matching installed fingerprint resumes proof, child
walker replacement, preparation, targeted rearm, lifecycle reconciliation, runtime build and
record clearance. Public journal or hub bytes never reconstruct a candidate. A missing or
mismatched installed fingerprint preserves owed intent and durably abandons an accepted
attempt before requesting fresh authority. An expired unaccepted attempt whose child is absent
is cleared without abandonment. An unresolved lookup retains it. HeadMismatch obtains a fresh
request and delegation against the explicit parent's current head.

Refused or unconfirmed candidates cannot install or prove themselves. Unconfirmed retries keep
their exact attempt and request authority. The request owner supplies its expiry decision to
the flow. On expiry the flow retains owed intent, durably abandons the accepted attempt,
discards the candidate and obtains fresh authority on the same flow. An uncertain abandonment
blocks replacement until the durable journal resolves it. The owner retains refusal holds.
Renewal refusals mark a binding unusable only after abandonment is durable.
Existing installed possession and rendezvous authority survive refusal, so authorised catch-up
can still follow a winning sibling. Guarded fetch acknowledgements establish commit binding
evidence for their source, audience and chain. Wire frames need not repeat that binding. Topic,
node and signed-transition checks still precede MLS application.

An explicit rotation with delegation may publish or replay through a refused commit
subscription. Only that local send refusal is bypassed. Ordinary publication, fetch and
subscription keep their authority checks, and frame size, disposal and publication gates
still apply. After installed child proof persistence, targeted `rearmTopic(commitTopicID)`
retries both hub refusals and local proof-factory refusals with the retained factory.
Already-active subscriptions keep their factory. Broader reauthorisation remains a host action.

Recovery captures the starting installed MLS identity and rechecks it after intent work at
the walker's serialised adoption boundary. Intervening catch-up, including a different
same-epoch state, abandons the obsolete candidate without replacing the newer handle.
An installed fingerprint belonging to the candidate still allows idempotent adoption retries
to finish outstanding persistence effects.


Hosts must keep peer stores and the shared hub adapter open until `dispose()` followed by
`drained()` has completed. A replacement peer may then reuse the same adapter. Each
subscription carries the peer disposal signal. Reconnect uses the most recent live
owner's proof factory. Disposal releases local retains without sending wire unsubscribe.

The hub records a proof before the peer saves it durably. A crash between those steps causes a
fresh proof on restart. Rollback detection covers the last durably saved proof.
