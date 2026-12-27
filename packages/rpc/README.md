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
`timeoutMs` on `gather` and `request` counts from the call, so it also covers that wait. Without it, the
wait for readiness has no limit, and the 5 s default starts afterwards.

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

**A host writing its own ports must run that suite against them.** `exportSecret` and
`sealEntries`/`openEntries` fail silently: keyed off anything but the epoch secret, they still
work while a removed member keeps reading the app topic and later ledger-entry blobs.

Use `PeerErrors.isDirect(error, reason)` on the exported registry to recognise this package’s coded errors.

Constraints the suite pins:
- **`epoch()` is a hint; decisions use the epoch a result reports**, read under the host's handle
  lock: `exportSecret` returns `{ secret, epoch }`, `sealEntries` `{ sealed, epoch }`, `unwrap`
  `epoch`, `processCommit` `{ advanced, epochBefore, epochAfter }`. `GroupMLS.readEpoch()` answers
  when no operation runs.
- **A readable frame at another epoch must make `unwrap` throw `FrameEpochError { frameEpoch,
  handleEpoch }`** before decrypting. The lane retains a frame only when it is ahead; any other
  refusal marks it dead.
- **`readCommitHeader` returns `null` only for bytes that are not a Commit at all**, never for a
  Commit it cannot read. The lane steps over `null` as poison.
- **`processCommit` returns `advanced: false` for anything it cannot apply** (including another
  epoch), and throws only for a Commit it may yet apply: `MissingLedgerEntriesError`, or a
  resolver or store fault. A throw makes the lane re-read the frame, so a wrong throw wedges it.
- **`PendingRecovery.onAccepted` rejects with `RECOVERY_CANDIDATE_REFUSED` only when the candidate is not
  installed and never will be.** Later and concurrent calls reject the same way. Create the error with
  `HubChainErrors` from `@kumiai/hub-chain` and throw it unwrapped: `isRecoveryCandidateRefused(error)`
  does not look at causes. Every other rejection is temporary, and the peer calls `onAccepted` again.

`sealEntries`/`openEntries` are not `wrap`/`unwrap`: opening runs inside the apply of the commit
that carries it, so it must not mutate the handle.

`GroupMLS.recoveryInstallState({ commitDigest, epoch, label })` reads the committed group state.
It returns `absent` with `isCertain`, `overtaken` when the recovery was installed and the group
moved on, or `current` with `{ secret, epoch }` exported from the state it judged. It rejects
when the state is missing or cannot be read. The answer is reliable for the newest 16 recoveries
of a group state. An older receipt can be removed and read as `absent` with `isCertain: false`;
its entries may then be sent again. This gives hosts using the ports directly no guarantee
that an app effect occurs exactly once. Callers that need only the kind erase the returned secret.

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

Only `event` procedures may: `defineGroupProtocol` and its type reject `retain` elsewhere.
`request`/`stream`/`channel` traffic is always ephemeral. Retention is the protocol's word, never
the frame's: the drain drops a retained frame naming an ephemeral procedure.

### The anchor

App-lane topics derive from an **anchor** - a secret and its export epoch - at the last commit
that changed the roster (`max(last add, last remove)`), not the live epoch. A rejoin (the commit's
external flag) and a stale-leaf replacement (a new `RosterEntry.admission` for the same DID) also
move it.

`GroupPeer.anchorEpoch()` exposes where it sits.

### The returning-member drain

A returning peer pulls each app topic's retained segment and delivers it through the live
handlers. Its own frames are not delivered.

**A cursor may only pass a frame that is delivered or dead.** Dead means sealed below the handle's
epoch, unopenable at this epoch, or not a sealed frame. A frame sealed ahead of the walk stays
buffered with the cursor behind it; `GroupCrypto.frameEpoch` tells the two apart.

`onAppWindowPruned` notices frames that aged out unread past the hub's retention floor. It may
over-report, never under-report, and surviving frames are delivered either way.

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

`mls`, `journal`, `anchorStore`, `appCursorStore` and `adoptJournalled` arrive together or not at
all (the params type is a union). All must be durable; neither the anchor nor the cursor can be
re-derived.

| Store | Contract |
| --- | --- |
| `journal` | Single slot, written before every publish; `readmit({ publishID })` decides again about a stored commit; `clear({ publishID, outcome })` states `installed`, `rebuilding`, `lost`, `refused` or `recovered` |
| `anchorStore` | One slot, overwritten on every rotation, read once at construction |
| `appCursorStore` | A read position per cursor key, written as each drain finishes |

`installed` means the commit is in the group state. `rebuilding` means another commit won and the lane intends to build again.
The call can still end in an error, so `rebuilding` alone means neither success nor final loss.
`lost` means a replayed commit lost. `refused` means the host refused a stored commit, which was never published after that. `recovered` means recovery replaced the state, so the commit may or may not have taken effect.
A journal that does not need these outcomes may ignore them.

A pending commit has the kind `invite`, `remove`, `ledger` or `renew`. A `renew` commit replaces this device's own leaf.
A lost renewal reaches `onLostMembership`, like a lost invite or removal, and hands back no tokens.

A commit build may return `null` to finish without a new commit, including after a race; earlier stored work still settles normally.
`PendingCommit.replay` and `JournalEntry.replay` default to true; false suppresses standalone entry reissue from losses,
receipts and recovery intent while preserving the original commit bytes. Renewals always suppress standalone reissue.
The host must round-trip false in its journal and opaque record. Once installed and cleared, custom entries are ordinary ledger entries;
hosts decide how lifecycle operations are recognised when filtering recovery history.

### Stored commits

A commit whose publication has no known outcome stays in the journal. Before the peer publishes it again, it takes these steps in order:

1. **Read.** An unanchored peer reads the first commit after `expectedHead`. An anchored peer reads the status and head of the installed node, and proves its epoch once more if the head is missing. A commit that the log holds is installed, and one that another commit overtook is lost. The host is not asked in either case.
2. **Ask.** If the log still ends where the commit expects it to, the peer calls `journal.readmit({ publishID })` once per replay. `admitted` continues and `refused` ends the commit.
3. **Publish.** The peer publishes the same bytes under the same `publishID`.

If the log was trimmed behind `expectedHead`, the peer publishes without asking, and the hub's own record of the `publishID` settles the commit.
If the read or `readmit` throws, the commit stays in the journal and the next operation starts again from step 1. `readmit` must throw when the host cannot decide, for example because its storage fails, and must not change the entry.

A refused commit is cleared with the outcome `refused`. `LaneResult.lost` is then `{ kind, journal, refused: true }` without tokens, and `commitThroughPeer` and `recoverThroughPeer` call `onRefused` instead of `onLostMembership` or `onLostLedger`. Send nothing of that commit again.

A publication that was still on its way can reach the hub after the refusal, so a refused commit can still take effect. The peer then installs it, although `onRefused` was called.
The journal therefore keeps refused commits next to its single entry:

- `clear` with the outcome `refused` moves the entry to the refused ones and sets `refused: true` on it, in one write.
- `listRefused()` returns them. The peer never publishes them or asks about them again, and they hold back no other operation. A new commit on the same epoch is allowed.
- `acceptRefused({ publishID, sequenceID })` makes a refused commit the entry again, with `acceptedAs` set, in one write. It throws if the commit is unknown or the journal holds another entry. The peer calls it when the log or the chain shows exactly that commit as the next one of the installed epoch, and then installs it like any accepted entry. If a newer commit is stored at that moment, the peer first clears that one as `lost`.
- `forgetRefused()` deletes them all. The peer does not call it. The host must call it, or delete them itself, in the transaction that installs another epoch, a recovery or a rejoin, and when it deletes the group. The peer ignores refused commits of another epoch.

The controller adoption that a refused commit may need stays stored as long as the commit is kept. It causes no notice and does not count as pending.
When installing another epoch, recovery or rejoin, the host clears the duties of kept refused commits in the same transaction that forgets them.
An interrupted installation retains both the refused commits and their duties, or settles both with the installed state.

`CommitJournalStore` is the storage part of the port. `CommitJournal` adds `readmit` and leaves out `forgetRefused`.
Hosts must pass `testCommitJournalConformance` and `testCommitReadmissionConformance` from `@kumiai/rpc-conformance`.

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
Welcome goes out again - at-least-once, by design. Replay skips `adoptJournalled` when the installed
epoch is past the journal's framing epoch (unanchored) or the installed child matches (anchored).

A pass over the commit log that fails, for example because a journal read fails, is tried again after
a wait that doubles up to one minute, until it works or the peer is disposed. A pass is the whole
sequence: journal replay, ledger check, the end of a rejoin that waits for its ledger, the commit walk and
the delivery of app messages. It then listens on the topics of the installed epoch if it does not yet do so.
Only a pass that completes all of it ends the retry. There is one retry at a time, and it also asks again for
a ledger that is incomplete, also after a recovery that ended without one. If an unanchored peer
fails to start with an `unavailable` or `outcomeUnknown` error before it opens its commit log, the start
is tried again in the same way, and calls made in between reject with the error of the last start.
A failed start of an anchored peer is not tried again once its anchor has been read.
Both are reported through the `kumiai.rpc` logger.

The peer requests **28 days** of retention for both the commit and app logs by default, two days
below the reference hub ceiling. A hub refuses retention above its ceiling rather than clamping.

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
`disposed`, `log-closed` or `error`; `error` includes the thrown value. Success means both the rejoin and ledger
bootstrap completed. If a rejoin landed but bootstrap failed, a later lane operation can finish it
and emit `bootstrapped` with that failed attempt's ID. This closes the stranded episode. The event is sent
once, also when the write that ends the bootstrap was stored but its reply was lost. It is not kept across a
restart: a peer that stops between that write and the event does not send it later.

`started` is dispatched asynchronously as the attempt begins, before any rendezvous reply or
terminal event is required. It can arrive while the attempt is waiting on a port call; an observer
that disposes the peer then ends the attempt with `failed` (`disposed`).

An unconfirmed recovery retries confirmation of the same commit while its request key lives.
At the deadline the peer stops accepting verdicts and repeating confirmation requests. Verdicts received
before it share one extra `timeoutMs` period to finish opening and judgement, in receive order. A
confirmation within that period succeeds. If none are outstanding, or when that period ends, the
peer uses the best result already judged. If work is still pending, the peer discards the candidate
and requires a fresh recovery. Disposal ends either period and releases the waiter, timers and confirmation key.
The request key is retained for 120 seconds, or the recovery deadline plus that extra period if
longer. After expiry, an unconfirmed candidate with a known publication position is durably abandoned before a later
attempt requests fresh GroupInfo and publishes a replacement. Without a responding member no
replacement is published. A candidate whose local adoption has started is retained. Owed entries survive
replacement. For groups without a hub anchor, superseded and refused confirmations retain the
one-fresh-publication session limit.

A candidate that the host refuses for good, with `RECOVERY_CANDIDATE_REFUSED` from `onAccepted`, is
never offered again. Its publication is durably abandoned, all entries and earlier recovery needs
stay, and the pending commit in the commit journal is not touched. The attempt ends with `failed`
(`unconfirmed`), and a new attempt starts after the normal retry delay. A group that is behind may
start its next attempt earlier. If a write of this cleanup fails, the current operation fails with
that error and the next one continues the cleanup, also after a restart. Once the publication is
marked as abandoned, a restarted peer starts a new attempt only when the group needs one. A peer
with a hub anchor that finds an unfinished cleanup at its start marks the publication and starts a
new attempt.

Within one process, a refusal does not count against the one-fresh-publication limit. A host that
always refuses therefore gets a new publication on every retry, at most about once a minute after
the pauses have grown.

Automatic healing and calls to `recover()` share one in-flight attempt. Joiners get its result or
error. They do not start another attempt. Owed `reenact` entries stay owed until the applied MLS
ledger holds them. `recover()`, `commit()` and `replay()` hand each out at most once per peer
instance, so a direct `recover()` can return entries from an earlier automatic heal. After a
restart the same entries can come back: re-enact them idempotently, or release them first.

`releaseReenact(tokens)` removes entries from the stored intent. Call it once the host has durably taken
over an entry, and before it reports the outcome of that entry. A released entry is not handed out again,
also after a restart. If the call rejects, the entry may still be stored: call it again. Unknown tokens are ignored.
An intent that cannot be read is left as it is, so its entries can come back after the host repairs it.

`onStrand` and terminal `onRecovery` notices run after the producing commit-lane operation settles.
`started` is dispatched earlier. None is awaited; throws and rejections are swallowed. `onAppWindowPruned`
retains its existing behaviour.

## Closing a log

A host that moves a group to another hub closes the log of the running peer at one commit, then starts a new peer with the new `logSource`.
`isLogClosed?: () => boolean` is an optional MLS peer parameter. Without it the log never closes. Three rules apply:

- It returns `true` before the call that installed the closing state resolves, and on the first call after a restart in that state.
- It never goes back to `false` during the life of a peer.
- It reads memory only.

The state that closes a log can come from a commit, journal replay, recovery or ledger bootstrap.
From then on the peer applies no later commit and does not recover. `commit()` and `recover()` reject with `LogClosedError`.
The commit that closes the log finishes normally.
A recovery that installs the closing state and completes its ledger succeeds too, and `recover()` resolves.
A recovery that the close interrupts, or that ends with an incomplete ledger, fails with reason `log-closed`.
Logged messages stay in the outbox for the next peer. Unlogged calls keep working.
The peer still answers ledger and confirmation requests, but no longer sends GroupInfo.
A peer that starts closed settles its journals locally and reads nothing from the hub.

`leaveLog({ read })` settles what is still open and returns `lost` and `reenact`, as `replay()` does.
It settles first. With `read: true` it then reads the old app topics, which is needed when recovery or bootstrap installed the closing state, but not after an ordinary commit.
`lost` is kept in memory only: after a restart, the outcome passed to the journal's `clear` is the durable record.
With `read: false` it fetches and publishes nothing, but it waits for logged publications already under way.
It rejects while the log is open, when storage fails and when a recovery record or intent cannot be read. It can be called again.
Once it resolves, both journals are empty and the intent holds only owed entries. Handle the result, then dispose the peer.

Hub-anchored groups do not support this option: the peer fails to start with `HubActivationError`, phase `configuration`.

## Checking that a group is up to date

`peer.catchUpCommits()` finishes this peer's own journalled commit, reads the commit log to its head and applies what it finds. It resolves with one of:

- `current`: every commit the hub held when the call started is applied, or refused by the rules of the group.
- `stranded`: this is not proven. Reasons include a gap in the log, an own unmerged commit, an incomplete ledger, an open recovery, a commit this peer skipped because its ledger entries are missing, and a peer that is no longer a member.
- `closed`: the log of this peer is closed.

It rejects when the hub cannot be read, when the peer is disposed or has no MLS port, and for hub-anchored groups (`HubActivationError`, phase `configuration`).

A skipped commit, or a first read of a log that is already trimmed, does not start a recovery, but it keeps the result at `stranded`, also after a restart. Only a recovery ends this, so the host must call `recover()`. A later commit that applies proves nothing: its author can be the very member that the skipped commit removes. `onStrand` does not report this state.
The state is kept in the optional `unproven` field of the commit cursor, so an `AppOutbox` store must return the cursor with every field it was given.

## Recovery in groups managed by their creator

A recovery installs the group state of another member. When that state is older than a removal, the removed device would be back in the group. A `GroupMLS` port can prevent this with the optional method `trustedResponders()`. It returns the normalized DIDs whose recovery answers this member accepts, or `null` when the group accepts any member. The port of `@kumiai/mls-rpc` returns a list for groups with `creatorManaged`.

With a list:

- `applyRecovery` must return `null` for a reply from anyone else and for a reply that lacks a known removal. `judgeVerdict` must treat a `confirmed` verdict from anyone else as `advisory`.
- After a refused reply, the peer waits for the reply of another member. If none comes in time, it asks again until the recovery deadline.
- A member answers or confirms only when `catchUpCommits()` would resolve with `current` at that moment. It holds its answer back only when a member on its own list has already answered.

So a peer that skipped a change stays `stranded` until a trusted member that is up to date is online.

Without the method, with `null`, and in hub-anchored groups, the first reply ends the wait and any member answers. Hub-anchored groups rely on the hub to refuse a commit whose parent is outdated.

After a reply that cannot be installed, subsequent signed requests carry `asksEveryone: true`. Each helper answers that
request once, and the requester keeps consuming replies until one is usable or the request times out. This also applies
to anchored groups and retains the delegation key until a candidate is built or the request ends.

A recovery installed before another state overtook it is finished as installed, without repeating its replacement. Its
app anchor needs a further confirmed recovery observed as `current`; this can repeat if that recovery is overtaken too.
`AnchorSlot.pending` can carry `recovery: true`. Hosts must preserve this field with the rest of the pending record.
An uncertain absence after restart also stores this requirement before clearing the anchored recovery journal.

Before joining by Welcome or deleting group state, stop the peer. Clear the recovery journal, commit journal and anchor
slot in the transaction that changes the membership. Clearing a recovery journal alone does not remove install receipts.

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

Create the group with `createHubAnchoredGroup` from `@kumiai/mls-rpc`
([creation contract](../mls-rpc/README.md#hub-anchored-creation)), then run it with ordinary
`createGroupPeer(params)`. Activation follows the immutable `hubAnchor()`, including
controllerless anchors.

Anchored peers require at runtime the MLS port, durable `adoptionObligations` and authenticated
`hub.chain` (optional in the shared parameter type). Only the creator needs `registrationStore`:
startup registers its exact signed genesis and clears the record only after acknowledgement.
Other peers verify genesis through chain information. A crashed, unregistered creator that lost
its record gets `KM05 NODE_UNKNOWN` - genesis cannot be reconstructed.

Before opening member publication the peer verifies genesis and controller history, proves the
installed epoch, saves `AnchorSlot.proved` and binds its topics with `deriveBoundTopicID`
(all four lanes and historical anchors). Each node drains under its own cursor coverage before
the peer advances. A saved proof whose node or chain is missing blocks with
`RollbackSuspectedError`, retains journals and reports `rollbackSuspected`.

Every peer starts mux receive only after anchor configuration and store-identity checks pass.
An anchored crypto-only configuration rejects through `ready` before any hub call. Disposal
before startup never opens receive. A supplied `hubStoreID` requires an adapter with matching
`info` and `connectionGate`.

### Controller custody and host approval

- The host owns controller secrets for the group lifetime, including previous keys with pending
  handover duties. Kumiai sees public keys and signatures only.
- `controllerKey({ genesisKey })` persists the secret before returning and returns the same key
  after restart.
- Both signer methods route by algorithm-tagged `genesisKey`, never the MLS group ID.
- `signController({ groupID, publishID, genesisKey, controllerKey, statement, signal })` returns
  a signature, or `null` promptly when approval is needed. Never hold the request open for a person.
- After approval, call `peer.reconcileAdoptions(): Promise<AdoptionResult>` (`{ state, pending }`,
  added by `GroupPeerAdoptionMethods`) for fresh evidence and statement bytes. An external
  controller may instead verify its own group copy and submit the statement. Unanchored peers
  return `{ state: 'ready', pending: 0 }`. Foreground operations never wait for approval.

`onSecurityNotice` reports forks, dead installed branches, controller/epoch-key mismatch, rollback
suspicion and pending adoption. Notices are observational, carry no genesis key and may repeat
after restart. Their `groupID`, like the signer's, is the final commit topic ID: route through a
local `chainID` map. Background lifecycle failures reach `onError({ error, trigger })`.
`onActivated({ epoch })` reports each time the hub has accepted the group's proof for `epoch` and the peer may publish.
`peer.isActivated()` tells whether it may publish now. An unanchored peer may publish from the end of its configuration until it is disposed.
For an anchored peer it is false during a routine recheck: commits wait for the recheck and then continue.

### Lifecycle checks and replay

- Installed-node status is checked on startup, reconnect, off-node commit delivery and
  stale/superseded refusal. Non-root handles also check after 2, 4, 8 and 16 seconds, then
  doubling from one minute to one hour, then hourly while live or superseded. Root handles need
  no periodic check. `drained()` waits for started checks.
- Only authenticated `dead` status establishes branch loss. A failed lookup decides nothing.
  `superseded` schedules single-flight catch-up without a notice. A healthy result never lifts a
  security block.
- An unknown installed node closes ordinary publication, retried on the same schedule.
  Rendezvous authority still permits exact journal repair and recovery.
- Delegated recovery publication and its replay use rendezvous proof. Other commit publications
  use installed epoch proof.
- Stale-epoch journal replay gets at most three catch-up/prove rounds, then a typed failure that
  retains the journal and duty. Ambiguous outcomes never clear a journal. Terminal invalid or
  security refusals keep evidence for host repair.

Commits from another leaf of the same DID pass normal validation. Only this handle's own leaf is
refused as a self-commit. The hub binds one receive connection per DID, and a new connection
evicts the previous one. Give each device its own DID. Mailbox rows and
acknowledgements stay per DID.

### Delivery and deployment limits

- Mailbox delivery is live completion or expiry. Advancing past an unopened frame's epoch can
  lose it. Future-epoch frames stay unacknowledged for redelivery on reconnect. There is no drain
  barrier, and proof cannot restore expired frames, erased keys or acknowledged rows.
- Held recipient rows have no hard row/byte quota. See the
  [hub server limits](../hub-server/README.md#delivery-and-storage-limits) for retention defaults.
- Deploy with fresh hub, anchor and cursor stores. There is no legacy migration, anchor retrofit,
  anchored source migration or controller reset/reopen. Authenticated insider lockout requires a
  new group.
- Unanchored groups keep their wire bytes, topics, AAD, undelegated recovery and gap handling,
  and do no chain work. Source-qualified cursors and deferred receive startup apply to all peers.

## Controller adoption coordinator

`createAdoptionCoordinator` reconciles durable adoption duties against authenticated MLS controller
history and the hub. Ordinary anchored peers wire it in. A standalone host must run it in the
peer's lane and gate bound publication on `state() === 'ready'`.

- `AdoptionObligations` - durable insert-or-identical records, isolated nested bytes, scoped idempotent clears. `list()` returns rows as stored and rejects an undecodable row, reported with `AdoptionProtocolError`; a malformed record blocks the group. `clear(publishID)` runs only when the duty is settled or lost: drop any prompt or relay still held for it.
- `ControllerSigner` - persists keys before returning, retains every controller key and repeats genesis-key lookups across restart and concurrent calls.
- `signController` - signs the requested bytes and key, or returns null promptly. One open request delays the group's other duties. After null, its `signal` reports nothing. A later request with the same publishID replaces it.
- `chain()` - returns a stable capability object while the connection's capability is unchanged. Missing capability blocks publication.
- `runInLane`, journal, replay, catch-up and proof callbacks - share the peer's serial operation. Save the proved child position before clearing the journal.

Behaviour:

- Startup, reconnect and adoptedRotation checks can lift security blocks. `hostRequest` never does.
- Transient failures keep retry armed, with or without duties. Until a first check succeeds, publication stays blocked.
- During genesis verification only a `GroupMLS.readEpoch()` that itself rejects with an `unavailable` or `outcomeUnknown` error counts as transient (`HubActivationError` with phase `genesis` and `isTemporary` true). The group stays blocked until verification passes. Every other genesis failure stops the checks, and a category found only in the `cause` of the error does not count.
- Signer faults report failed without blocking publication.
- After approval following null, call `peer.reconcileAdoptions()`, or standalone `reconcile({ trigger: 'hostRequest' })`. Requests during a pass coalesce into one further pass. A transient `hostRequest` failure restores the preceding state and rejects to the caller.
- A changed statement or key aborts the open request and queues at most one replacement, so a changing hub cannot cause a signing loop.
- Malformed control replies block and reach `onError`. `AdoptionSignerError` identifies unusable signer results.

For a malformed stored record, repair or remove the row in host storage, then restart or run a
lifecycle check. Kumiai never clears a malformed row. Removing it means this device never asks for
that adoption again: unless something else adopts the child, the parent epoch stays live on the
hub, including for a member the rotation removed. Dispose and await `drained()` before
transferring the stores. Hosts and doubles run the adoption-obligations and controller-signer
suites from `@kumiai/rpc-conformance`.

## Durable peer stores and log sources

Stores start fresh: never reuse old topic-only cursor rows.

| Store or key | Contract |
| --- | --- |
| `RegistrationStore` (per group, creator only) | `get(): Promise<Uint8Array \| null>`, `put(signedGenesis)`, `clear()`. `put` is insert-or-identical: conflicting bytes reject. A rejected write may have landed, so reload before deciding. `clear` is atomic and idempotent. |
| `AnchorSlot` | `{ anchor, proved: ProvedPosition \| null, pending? }`, proof `{ audience, chainID, nodeID, epoch }`. Save the whole merged slot, including `pending.recovery?: true`. Unanchored peers save `proved: null`. |
| `AppCursorKey` | `{ source, topicID, authority?: { audience, chainID, nodeID } }`. `AppCursorStore.load(key)` and atomic `save({ ...key, position })`. Every field is part of the namespace. Required for MLS peers. |
| `CommitCursor` | `{ source, position: string \| null, epoch, stranded?: true, authority? }` |

Unanchored keys omit `authority`; anchored keys require it. Stores own copies of bytes and arrays.

`proved` is rollback evidence only. It never selects a fetch node or advances a cursor, and only a
successful proof of the installed handle replaces it. The hub records a proof before the peer
saves it: a crash in between costs a fresh proof, and rollback detection covers the last saved proof.

An anchored commit cursor seeds a fetch only when source, audience, chain, installed node and
epoch all match. A mismatch is never a fallback. `stranded: true` stays blocking, and only
confirmed recovery clears it. A same-chain cursor ahead of the installed state whose node is
unknown raises rollback suspicion and is left untouched.

Every peer needs a `logSource`: a stable, non-empty string of at most 128 printable ASCII
characters, compared by exact equality - `hub:<storeID>` or `loopback:<id>`. An invalid source
throws `HubActivationError` in the `configuration` phase before side effects (other phases:
`registration`, `genesis`, `proof`, `binding`; the cause is kept). `hubStoreID` is optional.

Isolate peer cursor and pending stores by authenticated audience and source, holding only records
from this peer's guarded reads. Imported cursors, public unwrap results and external opens use
separate stores. Inbox ingress creates no durable receipt. Vanished-binding detection covers
only touched topics with surviving trusted records.

## Host source ownership and handoff

- Persist each group's store-to-log association before peer construction and before the first
  source-dependent journal write. For a hub, call authenticated `HubClient.info()` and persist
  `logSource: "hub:<storeID>"` with `hubStoreID: storeID`. For loopback, take the ID from the
  durable log owner. Endpoint URLs, server DIDs and absent cursors never establish ownership.
- On restart use the saved association, even when a journal exists without a cursor or the hub
  was reset while stopped. A fresh `info()` never overwrites it. Resolve uncertain metadata
  writes by inspecting storage before construction or journal writes.
- Construct adapters and peers offline from saved expectations. Pass the same `hubStoreID` to the
  adapter and its views. Omitting it leaves store-change detection to the host. Keep the live
  log, source and expectation immutable.
- An unanchored source switch: settle and durably clear the `CommitJournal` against the original
  log, `dispose()` and `drained()`, then remove the recovery record and abandoned positions while
  keeping owed-entry intent. Disposal alone does not clear a journal. If the original log is
  unavailable, reset or uncleared, keep the journal and ownership and block replacement. The new
  source starts with empty pending stores and no copied coverage. Anchored source reassignment is
  unsupported.
- One peer owns a group. Keep its stores and the shared hub adapter open until `dispose()` and
  `drained()` complete. A replacement peer may then reuse the adapter. At dispose, pending
  hub calls reject with `PeerDisposedError`, so an in-flight ephemeral publish may reject even
  though it was delivered.
- Restart the hub whenever its database is replaced or recreated. Store IDs give equality and
  linkability only: a cloned or restored ID does not certify unchanged data.

## Anchored recovery

- The peer stores the signed attempt before publishing, and confirms over the bound rendezvous
  topic before durable adoption. Unconfirmed or refused candidates never install or prove.
- After installed-child proof is saved, the peer calls `rearmTopic(commitTopicID)`, retrying hub
  and local proof-factory refusals. Broader reauthorisation remains a host action.
- `PendingRecovery.judgeVerdict` may run repeatedly for one candidate over at least 120 seconds.
  Re-read the state it needs; do not rely on state captured in `applyRecovery`.
- Clearing the recovery record must be idempotent. A rejected save or clear may have landed.
- Hosts supply the durable recovery journal, MLS adoption and `GroupMLS.exportRecoverySecret`.
