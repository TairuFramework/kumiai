# Hub authorization by epoch-key chains - design

Date: 2026-12-07. Base: kumiai main at `58b22e94` (PR #137). Code claims below were re-read at
that commit, unless marked "(recon)". A "(recon)" claim comes from an earlier survey and was not
re-read. Paths are relative to the kumiai root, and line numbers may have drifted since then.

Status, 2026-12-09: slice 1 shipped in PR #141. Hub enforcement slices 2a and 2b have shipped.
Slice 2b provides path-scoped reads, held frames, live-head reads and removal tombstones. Slices 3 and 4 remain.
The [app lane reference](../../../reference/app-lane.md#bound-path-reads-and-held-frames) describes read and delivery behaviour.
Read `docs/agents/plans/completed/2026-12-08-spec-h-chain-primitives.partial.md` for slice 1 details and differences from this design.
Read `docs/agents/plans/next/2026-12-08-spec-h-follow-ups.md` for requirements handed to later slices.

## Intent and why

The hub authorizes every topic action for any authenticated DID. `createHandlers` defaults
`authorize` to `() => true` (`packages/hub-server/src/handlers.ts:234`). Any DID that learns a group
topic ID can read its log, publish to it and be woken for it. A removed member keeps every topic ID it
ever derived (`docs/reference/app-lane.md`, "Load-bearing").

This design makes the hub enforce MLS membership without learning the roster. Each MLS epoch, members
derive a signing key from the MLS exporter. Each accepted commit publishes the next epoch's public
key, signed by the current one. The hub verifies that chain and the members' proofs. Removal from MLS
becomes removal from the hub.

## Goals

- Group topics (commit, rendezvous, app protocol topics across anchor rotation, inbox) are usable only
  by holders of a chain key. A removed member is locked out once the group adopts the removing commit.
- No outsider can claim a group topic, before or after genesis.
- Rotation is atomic with commit acceptance on the commit log.
- Commits that members refuse - a refused rejoin, a policy-denied commit - never strand the group.
- External rejoin and Welcome joins work without an exception outsiders can use.
- The hub stores public keys and signatures only: no exporter secret, roster or credential.
- Chain state survives restart. Unknown or unreadable state fails closed.
- Discovery, key packages and wake stay DID-based, with the recon's gaps closed.

## Non-goals

- Network or push unlinkability (IP, timing, shared wake endpoints).
- Validating MLS semantics at the hub. The hub cannot tell a valid commit from garbage.
- Multi-hub groups and hub migration. Each group has one designated hub
  (`docs/agents/architecture.md`, "What a host wires").
- Controller-log or device evidence at the hub. A revocation reaches the hub only through the MLS
  commit that enacts it (`packages/mls-rpc/src/revoke.ts:47-58`), and that commit rotates the chain.

## Anti-goals

- No roster, member DID list, controller DID or credential sent to the hub for group topics. The
  per-group controller key `C` is the one controller value the hub sees, and it links to nothing
  outside its group.
- No device, installation or controller value in any proof. Two DIDs on one device must produce
  proofs with nothing in common.
- No allow-any default for group topics.

## Constraints

**User rulings (fixed).**

- Trust model: epoch-key proofs. The rejected models are hub-tracked rosters and host-only policy.
- One device may host several DIDs that must stay unlinkable. The design must not add DID-to-group
  or DID-to-DID links visible to the hub. The user accepted one documented exception, the stored
  DID-to-group record (ruling 1, section 9).
- Ships before kumiai 0.14. Breaking changes are allowed in the band.

**From the code.**

1. **Topic IDs** are HKDF-SHA256 over a secret, epoch, label and scope, as 43 base64url characters
   (`packages/broadcast/src/topic.ts:37-44`, `packages/hub-protocol/src/protocol.ts:5`).
2. **Commit and rendezvous topics are static for life.** They use epoch 0 and the recovery secret
   (`packages/rpc/src/topic.ts:49-55`). That secret is HKDF over the group ID and the encoded anchor
   (`packages/mls/src/engine/recovery.ts:117-124`), not an exporter output.
3. **Group IDs are caller strings** (`packages/mls/src/group-create.ts:32`,
   `packages/mls/src/engine/create.ts:65`). The anchor holds a creator DID and small numbers
   (`packages/mls/src/anchor.ts:19-26`). So an outsider may guess the commit topic. This is a
   pre-existing weakness, not one this design introduces. The design fixes it: bound topics commit to
   a random genesis key (section 1), so anti-squat does not rest on topic secrecy.
4. **App topics rotate with the anchor.** `captureAnchor` retains each protocol topic and the local
   inbox (`packages/rpc/src/peer.ts:333-346`). The inbox scope is the member DID
   (`packages/rpc/src/topic.ts:45`). Inbox frames are group-wrapped (`packages/rpc/src/directed.ts:108`),
   so any member can open any inbox.
5. **The next epoch exists before acceptance.** Every builder holds `newGroup` and adopts it only in
   `onAccepted` (`packages/mls-rpc/src/commit-builders.ts:70-73`, `:97-100`, `:175-177`,
   `:214-216`; `packages/mls-rpc/src/revoke.ts:48-56`). Recovery derives a target-epoch exporter
   before adoption (`PendingRecovery.confirmationKey`, `packages/rpc/src/crypto.ts:158-161`).
6. **Commit publishing** uses `expectedHead` and `publishID` (`packages/rpc/src/peer.ts:1752-1780`).
   Crash replay reuses the `publishID` but re-frames the payload, with a fresh seal nonce
   (`packages/rpc/src/peer.ts:1523-1539`). So a rotation must not sign the payload.
7. **Members refuse log-accepted commits in normal operation.** `applyCommit` returns `refused` with
   reason `binding`, `lapse`, `floor`, `policy` or `invalid` (`packages/mls-rpc/src/apply-commit.ts:52-57`,
   `:113-127`; `packages/mls/src/recovery-verdict.ts:31`). A rejoin is published before its
   confirmation and can still be refused (`packages/rpc/src/peer.ts:2011-2040`). So the hub cannot
   treat log acceptance as group adoption.
8. **The store's CAS is one transaction**: dedup, head compare, insert
   (`packages/hub-store/src/store.ts:165-205`). Sequence IDs come from one hub-global counter
   (`:137-145`).
9. **The authorize hook cannot see proofs.** It gets DID, topic and sizes, before the store
   (`packages/hub-server/src/handlers.ts:31-48`). Chain checks must be a built-in hub-server layer.
10. **The receive gate skips, never replays** (`packages/hub-server/src/handlers.ts:629-634`). Its
    cache key is `${clientDID} ${topicID}` with a 5 s TTL (`:492-505`). Past `receiveBufferLimit`
    queued frames, the channel is torn down (`:615-620`).
11. **Transport DID is the member DID.** Requests carry the verified `iss` (`handlers.ts:186-192`).
    The directed lane drops frames whose hub `senderDID` is not the member (`packages/rpc/src/directed.ts:130-136`).
12. **Access denial is terminal in hub-client** (`packages/hub-client/src/hub-like.ts:146-160`).
13. **Wake** fires at publish for each offline subscriber (`handlers.ts:391`). A trailing send after
    10 s carries the latest topic and a count (`packages/hub-server/src/wake.ts:83-114`).
14. **`GroupAnchor` decoding drops unknown fields** (`packages/mls/src/anchor.ts:63-71`). The
    recovery secret is derived from the re-encoded decoded anchor (`packages/mls/src/group-handle.ts:1190-1196`,
    `packages/mls/src/engine/recovery.ts:117-124`). A pre-Spec-H implementation would therefore drop
    the hub fields and derive a different recovery secret, commit topic and rendezvous topic. Groups
    that carry hub fields cannot mix with pre-Spec-H implementations. That is acceptable in the 0.14
    dev band, and the reference docs state it.
16. **The anchor is immutable.** `evaluateGroupContextExtensions` refuses any GroupContextExtensions
    proposal that changes the anchor bytes (`packages/mls/src/policy.ts:40-80`, byte compare at `:75`),
    and the recovery secret and both static topics (`packages/rpc/src/topic.ts:49-55`) derive from
    those bytes. Changing them mid-life would split members across recovery, commit and rendezvous
    topics. So the anchor may hold only values fixed for the group's life.
15. **The anchor controller is optional today** (`controller?: string`, `packages/mls/src/anchor.ts:22`).
    Every group is meant to have one. Uncontrolled support is a stopgap.

## Approaches

- **Hub-tracked rosters (October design).** Rejected by the user. The hub learns every roster and
  DID-to-group link. It also needs a verifier for MLS transitions and a revocation feed.
- **Host-only policy.** Rejected by the user. No host has the evidence, and the default stays allow-any.
- **Epoch-key chains (chosen).** Membership is possession of the epoch secret, which is MLS's own
  membership boundary. Within it, this design picks a chain **tree** over a single linear chain.
  A linear chain is final on log acceptance. It would let any refused commit (constraint 7) strand
  every member. The tree keeps refused branches isolated until the group adopts one. The user
  accepted the tree reading (ruling 2).

## The design

### Keys and statements

- **Signature scheme.** Ed25519 everywhere, and every statement carries an algorithm byte. A
  post-quantum scheme is gated on the existing perf probe (ruling 8).
- **Epoch key `K_n`.** For chain node `n` at MLS epoch `e`, this is an Ed25519 pair seeded by
  `MLS-Exporter("kumiai/hub-epoch-key/v1", "", 32)` (RFC 9420 §8.5). `createGroupCrypto.exportSecret`
  refuses the label, as it refuses the entry-seal label (`packages/mls-rpc/src/crypto.ts:131-134`).
- **Genesis key `G`.** A fresh random Ed25519 pair from the creator. The public half goes in a new
  anchor field, `hubGenesis`, inside GroupContext extension `0xf100`. That is a private-use value
  (RFC 9420 §13 and the MLS Extension Types registry, §17.3). Welcome and external joiners learn it
  from GroupInfo. The creator deletes the private half once the hub acknowledges registration.
  `G` cannot come from the exporter, because the anchor feeds the key schedule.
- **Controller key `C`** (ruling 9). An Ed25519 pair held by the group's controller devices. `C` is
  a dedicated key, never the `did:kokuin` signing key, so `C` itself names no DID. The controller
  derives `C` per group from its own secret and `G_pub`. A controller with many groups therefore
  shows the hub unrelated keys. Section 9 covers what the submitting DID reveals. How controller
  devices hold and share that secret is left to the planner.
  - **Initial controller key `C_0`.** Its public half goes in a second new anchor field,
    `hubInitialController`, next to the existing `controller` DID (`packages/mls/src/anchor.ts:22`).
    Like `hubGenesis`, it never changes (constraint 16).
  - **Current controller key** (ruling 11). Held in MLS group state, in a new GroupContext extension
    `0xf104` (the hub-controller extension), changed only by a commit carrying a
    GroupContextExtensions proposal (RFC 9420 §12.1.7). Its data is the whole handover chain: an
    ordered list of signed handover statements, the first signed by `C_0` and each later one signed
    by the key the previous one named. The head is the current `C`; an absent extension means
    `C_0`. MLS consensus gives every member, Welcome joiner and external joiner the same current
    key, with no trust in the hub. The current key cannot live in the anchor: that would change the
    anchor bytes and split members across the recovery, commit and rendezvous topics
    (constraint 16).
  - **Handover rules members enforce.** A commit may change the extension only by appending exactly
    one handover, signed by the current head, naming the chain's `chainID`, the commit's parent MLS
    epoch and the next list position, with a valid next key. Every member refuses any other change,
    including removal or rewriting of earlier entries. Only the committer may change the extension,
    never through a separate proposal. In an uncontrolled group the committer must be an admin. In
    a controlled group every member leaf counts as admin, because controlled groups have no admin
    registry. The current controller key's signature is the authority (user ruling, 2026-12-08). Every member checks
    this in the mandatory lifecycle gate on receive, for controlled and uncontrolled groups, and a
    commit that otherwise only enacts device entries gets no exemption. Every leaf advertises the
    extension type in its capabilities, whether it was created, added or joined externally, so the
    first handover is never blocked. A lapsed leaf cannot commit a handover. The
    list is capped at 64 handovers (about 11 KB of GroupContext); after that the controller key
    cannot move again and a new group is the way out, until a later compaction design. Joiners
    verify the whole list from the anchor's `C_0`. Carrying the whole list, not only the head, is
    what stops a malicious GroupInfo signer from naming a key no handover chain from `C_0` reaches:
    the hub-registered genesis pins `C_0`, and every later key needs a signature from its
    predecessor. The extension never changes the anchor, so the recovery secret and static topics
    stay fixed.
  - **The hub's copy is an index.** The hub stores the handovers it adopted and `chain/info` returns
    them, as a convenience. A member compares the hub's current key with its own MLS state and fails
    closed on mismatch. A joiner never takes the hub's chain as its source of truth.
- **Chain ID.** `chainID = SHA-256("kumiai/hub-chain/v1" || G_pub)`.
- **Bound topic ID.** `SHA-256("kumiai/hub-topic/v1" || chainID || tag)`, where `tag` is today's
  `deriveTopicID` output for that lane. The hub checks membership from `tag`. An HKDF output reveals
  no secret, label or scope.
- **Rendezvous key `R`.** Static, seeded by HKDF over the recovery secret with info
  `kumiai/hub-rendezvous/v1`. Everyone who ever held the recovery secret has it.

| Statement | Signed by | Fields |
| --- | --- | --- |
| Genesis | `G` | chainID, root epoch, `K_root` pub, `R` pub, `C_0` pub or absent, commit tag, rendezvous tag |
| Rotation | `K_p`, or a delegate `J` | chainID, parent node, epoch, child pub, committer DID, commit topic, `expectedHead`, `publishID`, digest of the handover it carries or absent |
| Proof | `K_n` | audience (hub server DID), requester DID, chainID, node, `issuedAt` |
| Delegation | `K_p` | chainID, parent node, `J` pub, requester DID, `notAfter`, nonce |
| Rendezvous proof | `R` | audience, requester DID, chainID, `issuedAt` |
| Controller adoption | current `C` | chainID, parent node, child node, `seq` |
| Controller handover | current `C` (the previous key in the handover chain) | chainID, parent MLS epoch, new `C` pub, list position |

**Node ID** is `SHA-256("kumiai/hub-node/v1" || chainID || childPub)`. Child public keys are unique
per chain, and the store refuses a duplicate. Anyone holding `K_c` can therefore compute `c`'s ID
from the key alone, with no lookup. This holds for the adopting witness, a Welcome joiner and a
returning member alike. Encodings are left to the planner.

**Node statements reach members on the frame.** Receive frames and fetched messages today carry
only sequence, sender, topic, payload and log position (`packages/hub-protocol/src/protocol.ts:138-149`,
`packages/hub-server/src/handlers.ts:440-446`). Commit-topic frames gain an optional `rotation`
field: the stored statement and its signature, plus any handover. Members verify it under `K_p`,
which they hold. A new `hub/v1/chain/info` call returns the genesis statement, the hub's index of
adopted handovers and `controllerSeq`. A joiner checks `G`, `R` and `C_0` against its anchor and
reads the current `C` from its own MLS state (the hub-controller extension in GroupInfo, verified
from `C_0`). If the hub's current key differs, it fails closed.

### 1. Genesis and squatting

The creator's peer calls a new `hub/v1/chain/register` before first use of any group topic. The hub
checks the `G` signature and recomputes `chainID`. It then binds the commit and rendezvous topics from
their tags, in one transaction. The call is idempotent for an identical statement. Otherwise it fails
with `chainExists`.

- A topic binds only to the chain its hash commits to. Re-binding it needs a SHA-256 preimage.
- Registration needs `G`, which was random and lived only on the creator's device.
- The genesis statement fixes `C_0` pub, or its absence. The hub never accepts a controller key from
  anywhere else except a handover signed by the current `C` (section 3).
- Before genesis nobody can compute a bound topic, even with a guessable group ID (constraint 3).
- If a topic already holds messages or subscriptions, registration fails with `topicInUse`.
- Chains are tombstoned, never purged. Purging would free a known commit topic for re-use.

### 2. Topic binding

| Topic | Bound by | When |
| --- | --- | --- |
| Commit, rendezvous | Creator, in genesis | Once |
| App protocol topics, inbox | Any member with a live proof, via `hub/v1/chain/bind` | Each anchor rotation, before first use |

`bind` carries chainID and tags. It is idempotent, so members bind without coordination. The peer
binds in `captureAnchor` before `retainTopic`. An unbound topic gets the unbound rules (section 6),
which deny group use. Old app topics stay bound, and access to them follows the node rules in
section 5, never topic age. Retirement of old topics for writes stays client policy, as today.

Inbox topics use the member tier. Any member can derive and open any inbox (constraint 4), so
owner-only would protect metadata only and add a DID-to-inbox record (ruling 4).

### 3. Rotation, adoption and forks

**Rotation.** Every publish on a commit topic carries `rotation`. A commit-topic publish without one
is refused. No rpc path publishes anything else there. `proposeSelfRemoval` has no rpc caller
(`packages/mls/src/group-lifecycle.ts:168`).

**Check order.** Today the handler authorizes before `store.publish`
(`packages/hub-server/src/handlers.ts:316`), and the store dedups before its CAS
(`packages/hub-store/src/store.ts:170-190`). Replay must bypass the mutable checks, so a rotation
publish runs in this order:

1. **Accepted-operation replay.** Look up an accepted rotation on this topic with this `publishID`.
   If its stored statement and signature are byte-identical to the request's, and its committer DID
   equals the verified `iss`, return the original sequence ID. Nothing else is checked or applied.
   This happens before liveness, proof freshness and delegation nonce, which may all have changed
   since acceptance. A `publishID` match with different bytes is refused.
2. **Signature.** The statement verifies under `K_p`, or under a delegation (section 4). Its
   committer DID equals `iss`.
3. **Store transaction:**
   - `publishID` dedup (the race fallback for step 1);
   - parent `p` live;
   - the path-scoped `expectedHead` compare (below);
   - insert the message tagged `p`, with its statement;
   - create child `c` with key, `acceptedSeq` and committer DID.

The stored committer is always the verified `iss` of the accepted publish.

Crash replay is therefore safe even after others adopt `c`. Journal replay repairs only
`HeadMismatch` today (`packages/rpc/src/peer.ts:1542-1549`). Step 1 makes a replay of an accepted
operation succeed instead of failing on `superseded`.

**Signing point.** mls-rpc builders return the pending commit before rpc picks `publishID` and
`expectedHead` (`packages/mls-rpc/src/commit-builders.ts:90-100`, `packages/rpc/src/peer.ts:1752-1753`).
So the builder cannot sign. `PendingCommit` gains a host-member method `signRotation(transcript)`,
shaped like `PendingRecovery.confirmationKey`. It closes over two keys:

- the current handle, for `K_p`;
- `newGroup`, for the child key. The exporter reads the state's exporter secret
  (`packages/mls/src/engine/send.ts:260-270`), so a speculative handle works.

rpc calls it after choosing `publishID` and `expectedHead` (`peer.ts:1752-1753`). It writes the
signed rotation into the `JournalEntry` in the same `slot.put` (`peer.ts:1763`), before publishing.
Replay resends it unchanged. The committer may attach its own proof at `c`. That proof does not
count toward adoption.

**Adoption.** Child `c` of `p` is adopted in one of two ways.

- **Witness** (ruling 2). One DID proves at `c`, provided that DID already held a proof at `p` and is
  not `c`'s committer.
- **Controller** (ruling 9). A controller adoption statement for `(p, c)` verifies under the chain's
  `C`. It needs no witness.

On adoption, `p` is superseded. Its unadopted children die.

- **Refused commit.** The committer cannot adopt its own child. A Welcome joiner of a refused invite
  never held a proof at `p`. So refused branches stay unadopted, and `p` stays live for the members
  who refused.
- **Honest commit.** Other members apply it and prove within one round trip. That supersedes `p`.

**When the controller signs.** A witness must be a DID that held a proof at `p` and can derive
`K_c`. The controller is needed when no such DID exists. The committer's peer tests this from the
committed tree: every leaf in `c` is either its own or added by this commit. Example: Alice and Bob
form a group, and Alice removes Bob. The same holds if Alice also adds Carol in that commit, because
Carol joins by Welcome and never proved at `p`.

- If the committer holds `C`, its peer signs the controller adoption right after acceptance, in the
  same call path as `onAccepted`.
- Otherwise the peer notifies the host, which asks a controller device. That device checks the
  commit against its own copy of the group before signing.
- A controller device may also sign for any child it has applied, to cut the window before a
  witness proves.

Any authenticated DID may submit a controller statement through `chain/control`. The statement
carries its own authority, so any member can relay it for the controller.

**Preconditions.** A controller adoption of `(p, c)` needs `p` live. If a sibling already
superseded `p`, it fails with `superseded`. The controller cannot undo that (ruling 10).

**Durable adoption obligation.** When the committer's peer finds that a commit needs controller
adoption, it writes an obligation record `(groupID, publishID, child node, signer)` before
publishing, in the same step as the journal entry (`packages/rpc/src/peer.ts:1763`). It is a
separate record from the commit journal. Restart replay adopts through `adoptJournalled`
(`peer.ts:1487-1490`) and then clears the journal entry (`peer.ts:1511`). The obligation must
survive that clear.

- The obligation is cleared only when the hub reports `c` adopted (prove reply or `chain/info`), or
  `c` dead.
- On restart, the peer reconciles each obligation against `chain/info`. If the peer holds `C`, it
  re-signs with the current `controllerSeq` and submits. Otherwise it notifies the host again, so
  the external-controller request is repeated and never lost.
- A rejected publish (`HeadMismatch`) clears the obligation with its journal entry.
- **Handover sequencing.** If the commit also hands `C` over, the adoption must be signed by the
  old `C`. The hub swaps `C` only at adoption, so the old key is still current. The obligation
  records which key signs, and the old controller keeps that key until the obligation clears.

**Freshness.** The hub keeps a per-chain `controllerSeq`. Every controller adoption statement carries
`seq = controllerSeq + 1`, and acceptance increments it in the same transaction. A replayed or
reordered statement fails with `controllerStale`. `chain/info` returns the current value, so a
device that loses a race refetches and re-signs. Adopting an already-adopted child is a no-op success.

**Controller handover** (ruling 11). The hub learns `C_0` only from the genesis statement, which
`G` signs and `chainID` pins. A handover is an MLS commit that appends one handover statement to the
hub-controller extension, never an anchor change (constraint 16). Members apply the append rule
above, so the new key is part of MLS consensus.

**Binding a handover to its rotation.** The handover statement is inside the commit, and the commit
is built before the peer picks `publishID` and `expectedHead` (`packages/rpc/src/peer.ts:1747-1753`).
It also cannot name the child node: the child epoch key comes from the exporter of a key schedule
that already mixes in the GroupContext carrying the handover. So the handover binds the parent MLS
epoch and list position, and the rotation statement, which `K_p` signs after `publishID` is chosen,
carries the SHA-256 digest of the handover it carries. The hub accepts a rotation carrying a
handover only if the digest matches, the handover verifies under the current key on the parent's
path, and its position is next. It swaps the current `C` only when that exact rotation is adopted.
A handover copied onto another rotation does not match that rotation's signed digest unless the
parent's key holder signs it; a sibling branch that carries the same handover moves to the key the
controller already named at that parent. If the branch dies, the handover dies with it.

Members check the handover twice: in the MLS commit (the append rule), and on the commit frame,
where the rotation's digest must match the handover the commit appended. A mismatch is refused by
the hub, and by members.

**What `C` can do.** `C` can adopt any child of a live node, and hand itself over. It cannot
reopen a superseded node (ruling 10), and it cannot read or forge MLS content. A lost `C` leaves
only witness adoption. A leaked `C` lets its holder pick which child of a live node wins: that group then recovers by creating a new group. Removing a device that
holds `C` must carry a handover to a fresh `C` in the same commit, appended to the hub-controller
extension. Otherwise the removed device keeps controller authority, in MLS state and at the hub.

**Groups with no controller.** All groups are meant to have one (constraint 15). A genesis without
`C` pub is accepted as a stopgap. The hub then refuses every controller statement, and nothing else
changes. That code is one branch on `C` being absent, kept separate so it can be deleted.

**Liveness rules:**

- Publishing at node `n` needs a proof at `n`, and `n` live: not superseded, not dead.
- Rotation needs the same of the parent.

A superseded parent can no longer rotate. If it could, a removed member holding `K_p` could reopen it.

**Path-scoped visibility.** A DID's latest proof is at node `n`. It sees:

- frames tagged `n`;
- frames tagged with each ancestor `a` of `n`, up to the `acceptedSeq` of `a`'s child on the path to
  `n`.

Sibling branches are invisible. Frames sealed at an epoch after its commit landed are useless to
members who moved on, because rpc does not open past-epoch frames (`docs/reference/app-lane.md`,
"The past-epoch window"). The commit-log head for `expectedHead` is the last commit frame visible on
the publisher's path. A forked or removed DID therefore cannot move the head that honest committers
compare against.

**Races.** Two commits from `p` serialize on the path head. The loser gets `HeadMismatch` and rebases,
as today (`packages/rpc/src/peer.ts:1781-1795`).

**Between acceptance and adoption.** Members still at `p` keep publishing at `p`. A commit's own
frame is tagged `p`, so a removed member receives its own removal. After adoption, publishes at `p`
fail with `staleEpoch`, a new retryable code that hub-client must not treat as terminal
(constraint 12). The peer applies the commit, proves `c` and retries. The app outbox already retries.

**Removal is effective at adoption.** That is one proof round trip after acceptance when another
member is online. Until then, the removed member can still publish at `p`. Members who have moved to
`c` do not see those frames.

When no witness can exist (see "When the controller signs"), the committer's later commits never
adopt anything. The committer's proofs never count, and the peer advances its handle straight after acceptance
(`packages/rpc/src/peer.ts:1808-1811`) without producing a witness. Only a controller adoption
supersedes `p` then. In an uncontrolled group, `p` stays live for good, and the removed member keeps
publish and rotation authority at `p`. That is an accepted residual of the uncontrolled stopgap.

**Residual: sybil insider.** A member with a modified client can fork child `X` with a key of its
choosing. It can then adopt `X` from a second DID that it first proved at `p`. That supersedes `p` and
strands the honest members. Every honest prove then fails with `epochKeyMismatch` or `superseded`,
so detection is certain. The peer notifies the host, and recovery is a new group (new anchor, new
`G`, new namespace). This holds for controlled groups too (rulings 3 and 10). A controller adoption
can win the race only if the controller signs before the insider's sybil proves.

### 4. Welcome, external commits and recovery rejoin

**Welcome.** The invite result, Welcome included (`packages/mls/src/group-commit.ts:548`), reaches
the host's `adopt` only in `onAccepted` (`packages/mls-rpc/src/commit-builders.ts:97-100`). The host
must not send it earlier. The joiner derives `K_c` and proves at `c`. A proof for a node the hub does
not know yet gets `nodeUnknown`, which is retryable. The joiner then subscribes and fetches.

**Recovery rejoin.** The rejoiner may hold an old epoch, or none. It reads the commit head, publishes a
request on rendezvous, receives a sealed GroupInfo reply and publishes an external commit
(RFC 9420 §12.4.3.2). It then runs a confirmation exchange on rendezvous
(`packages/rpc/src/peer.ts:1958-2040`). It cannot sign with the live key. The chosen exception is a
**responder-signed delegation**:

1. The recovery request carries a fresh delegate key `J`.
2. The responder, proven at live node `p`, adds a delegation to the sealed reply:
   `Sig_{K_p}(chainID, p, J, requester DID, notAfter, nonce)`. The requester DID is the `iss` of the
   recovery request. The responder also adds the path commit head it sees.
3. The external commit carries a rotation signed by `J`, plus the delegation.

**The delegated publish exception.** This is the only publish on a bound, non-rendezvous topic
without a proof at a live node. The hub accepts it only when all of these hold:

- the topic is the chain's commit topic;
- the publish carries `expectedHead` and `publishID`, and the rotation signs both;
- `iss` equals the requester DID in the delegation and the committer DID in the rotation;
- `p` is live, `notAfter` has not passed, and the nonce is unused;
- retention is the commit topic's normal retention, never a shorter one.

The nonce is consumed in the same store transaction that creates the child, so a delegation is
single-use. Accepted-operation replay (section 3, step 1) runs first, so a rejoiner replaying after a
crash gets its original sequence ID even once the nonce is spent. The stored committer DID is the
rejoiner's `iss`, and the node record keeps the delegation, so the chain stays verifiable from
genesis. The rejoiner then proves at `c` like any committer. That proof lets it publish, but it does
not adopt `c`.

**Recovery durability.** Today recovery publishes its commit (`packages/rpc/src/peer.ts:2024`) and
records `pendingRecovery` only in memory (`peer.ts:2039`). Spec H depends on the separate
recovery-durability work, which adds a `RecoveryJournal` record. That record is durable before
`mux.publish`, a retry reuses its `publishID` and `expectedHead`, and restart reconciles it. Spec H
adds fields to it:

- the delegation;
- the signed rotation, byte for byte, so replay matches step 1 of the check order;
- the rotation transcript: chainID, parent node, child public key.

A `HeadMismatch` retry builds a new attempt and needs a fresh delegation. Spec H cannot ship its
recovery path before that port lands.

`PendingRecovery` gains the target public key beside `confirmationKey`, and `signRotation` for the
`J`-signed rotation. Its speculative handle comes from `joinGroupExternal`
(`packages/mls/src/group-welcome.ts:188-199`). A refused rejoin is a branch nobody adopts (section 3).

Why this is safe:

- **Squat.** No path creates a chain.
- **Replay.** The delegation dies when `p` is superseded, and its nonce is single-use.
- **Leak.** Only the requester can open the reply. A responder could equally hand an outsider
  GroupInfo for an MLS external join.

The rejected alternative put a signing secret into every exported GroupInfo.

**Rendezvous tier.** Rendezvous is exempt from node rules. Publish, subscribe, fetch and delivery
need a rendezvous proof or any epoch proof, and nothing more. There is no CAS, window or hold. Removed
members keep `R`, as they keep the recovery secret today. Replies are sealed, but requests are not
(section 9). Per-DID and per-topic limits apply.

A rendezvous-tier caller may also read the commit topic's path head, but no commit frames. This
covers a rejoiner whose own proof is stale or missing (`readCommitHead`, `packages/rpc/src/peer.ts:1958`).

### 5. Proofs on the wire, replay and re-proof cost

**Wire.** There is a new `hub/v1/chain/prove` call carrying `{chainID, node, issuedAt, signature}`.
`publish`, `subscribe` and `topic/fetch` take the same proof inline, so a client can prove and act in
one round trip. The reply returns `{node, live, adoptedChild?}`.

Proofs are per DID and node, not per request. The hub stores `firstNode` and the latest node per
(DID, chain). Each request is still signed by the DID through enkaku.

**Checks.** The hub checks `issuedAt` against a skew window, the audience against its own server DID,
and the requester against `iss`. It then looks up `K_n` for any stored node. Proving an old node is
allowed. It only grants what that node's path grants.

**Replay.** The outer request already has replay checks (`packages/hub-server/src/hub.ts:115`).
A proof binds DID and audience, so a captured proof is useless to any other DID or hub.

**Rules for a bound, non-rendezvous topic:**

| Action | Rule |
| --- | --- |
| publish | Proof at a live node; the node is re-checked in the insert transaction. Sole exception: the delegated commit publish (section 4). |
| subscribe | Any proof on the chain |
| topic/fetch | Path-visible frames from `firstNode` on, the read floor (ruling 7). `head` and `gap` are computed over that view. |
| receive/deliver | Path-visible frames are written. Frames on descendants of the proven node are held. Sibling and pre-floor frames are dropped. |

The hub-server reads chain state from the store and may cache it in process. Rotation and adoption
transactions invalidate that cache. The 5 s host-hook cache stays for unbound topics only.

**Held frames.** Today's receive loop cannot hold frames as is. It advances its fetch cursor past
every fetched page, gated frames included (`packages/hub-server/src/handlers.ts:694-706`). It drops
buffered live frames at or below `lastServed` (`:714-717`). A held frame at sequence 100 could then
fall behind an unrelated group's frame 101 and never be sent. The rules:

- **Classify first.** The chain layer sorts each frame into write, hold or drop before it reaches
  `pending` or `liveBuffer`. Today those limits apply before the gate (`:615-620`). Held frames
  never count against `receiveBufferLimit`.
- **Held frames stay in the store.** A held frame is a pending row for (DID, chain). It is not kept
  in memory.
- **Separate scan.** After a prove moves the DID down its path, the hub runs a pending-frame scan
  for that chain. The scan has its own cursor and ignores the fetch cursor and `lastServed`.
- **Bounded re-drain.** The scan pages with a fixed page size and respects channel backpressure.
  Frames go out in sequence order within the chain.
- **Expiry.** A removed member never proves, so its pending rows expire with retention.

**Cost.** One prove per group per epoch, about 150 bytes and one Ed25519 verify. Each anchor rotation
adds one `bind`. A member `k` epochs behind proves at each step of the walk it already makes
(`docs/reference/app-lane.md`, "The returning-member drain"). That is `k` extra round trips.

### 6. Surfaces that stay DID-based

- **Discovery.** Subscribe, fetch and deliver on `T` are allowed only when `T == discoveryTopic(iss)`
  (`packages/rpc/src/topic.ts:57-62`). A publish to a topic some owner has subscribed as its discovery
  topic gets per-sender and per-target quotas on top of the existing limits
  (`packages/hub-server/src/handlers.ts:137-138`). Quotas, not invitation tokens (ruling 6).
- **Key packages.** Authority is unchanged. Fetch keeps its requester and target quotas plus the
  last-resort fallback (`handlers.ts:792`). Move the in-memory counters into the store, so a restart
  does not reset them.
- **Wake registration.** Unchanged.
- **Recipient wake at send time.** This closes `docs/agents/plans/backlog/2026-08-30-hub-recipient-wake-authorization.md`.
  - For bound topics, `notify` runs only for path-visible frames.
  - The trailing send re-checks its latest frame.
  - The count includes only notifies that passed.
  - Discovery uses the owner rule. Unbound topics use the host hook.
- **Wake residual.** An offline device at `p` is woken by the commit to `c`, which is tagged `p`. It
  gets no further wakes for that group until it applies the commit and proves `c`. Hosts must run that
  catch-up in the background on a wake. Otherwise later group traffic will not wake the device.
- **Unbound topics** (hub-tunnel host topics, Kubun join lanes) are denied unless the host hook
  allows them. The discovery owner rule is built in. Kubun's join lane is allowed through its hook
  (ruling 5).

### 7. Admission ordering

| Joiner | Order |
| --- | --- |
| Welcome | rotation accepted, Welcome sent, prove `c`, subscribe, fetch, receive |
| Recovery rejoin | rendezvous proof, read path head, request, sealed reply with delegation, external commit, prove, confirm, subscribe, fetch |
| Re-admitted device (stale-leaf replacement) | Welcome, prove the new node; old subscriptions persist |
| Returning member | stored proof survives; drain its path, apply, prove, repeat |

Held frames remove the reconnect requirement for bound topics. Unbound topics keep today's rule:
denied frames are not replayed on the same channel, so recovery needs a reconnect (recon).

A re-admitted DID's view is cumulative along its path. It can fetch ciphertext from its absence. It
cannot open it.

### 8. Durability and fail-closed rules

New hub-store tables:

- chains: genesis pub, `R` pub, `C_0` pub, current `C` pub, `controllerSeq`, tombstone
- handover index: the adopted handover statements per chain, an index only (ruling 11)
- nodes: parent, epoch, key, `acceptedSeq`, committer DID, rotation statement, delegation, state
- spent delegation nonces
- pending held frames per (DID, chain)
- topic bindings
- proofs: chain, DID, first node, latest node
- message node tags

`publish` gains the node check, the path head compare and child creation. It must be the same store
as messages: a separate policy store cannot share the transaction (constraint 8). The `HubStore` port
(`packages/hub-protocol/src/types.ts:123-141`) gains chain methods.

**Restart.** All authority is in the store. In-process caches rebuild from it. Receive channels
re-open as today.

**Fail closed:**

- Unreadable chain state denies bound-topic actions.
- A bound topic never falls back to the host hook.
- A proof key mismatch returns `epochKeyMismatch`, and the peer surfaces it to the host.
- Node history is kept while any frame tagged with it is retained. Chain rows are never deleted.

**Backup rollback** restores old nodes as live. Removed members then regain write access to them. The
peer treats `nodeUnknown` for a node it already proved on this hub as a rollback signal: it stops
publishing and notifies the host. Restoring a hub-store backup over a live hub is an operator
security event.

### 9. Privacy: what the hub still learns

- **DID to group.** Every request is keyed by `iss`. Subscriptions and proofs are stored per DID.
  Today the hub can only infer group structure from co-subscription to opaque topics. With binding,
  topics are explicitly grouped by chain, and proofs are recorded per (DID, chain). This design turns
  inference into a stored DID-to-group record. That covers every DID that proves, not only
  subscribers: a publisher, a committer and a recovery requester are all recorded. That breaks the
  unlinkability requirement for DID-to-group links. The user accepted it as a documented exception
  (ruling 1). Per-group pseudonymous transport DIDs, a follow-on spec, are the fix. Until then, a
  hub operator can list the groups each DID belongs to.
- **What it does not add.** It adds no DID-to-DID link. Proofs carry no device, controller or
  installation value, and the whole group shares each epoch key.
- **Recovery requests are not sealed.** A request is a signed token holding the real `groupID`, the
  request ID and the ephemeral key, with the requester's long-form identity embedded
  (`packages/mls/src/recovery.ts:323-331`). rpc publishes those bytes as is
  (`packages/rpc/src/peer.ts:1968`). So the hub learns the application's group identifier for the
  chain, and the requester's identity document. This is pre-existing. Spec H does not fix it, but
  binding the rendezvous topic to a chain now ties that identifier to the chain record.
- **Group shape.** The hub sees epoch numbers, commit and adoption timing, forks, anchor-rotation
  timing and the protocol-topic count. It sees roster size as a lower bound: the number of DIDs that
  ever proved. It sees whether the group has a controller key, and when the controller acts.
- **Controller submitter.** The hub sees which DID submits each controller statement. In the
  lone-witness case that is usually the committer, so the hub can infer that DID controls the group.
  A relay by another member hides it. The link stays inside that group's record (ruling 1).
- **Network** (recon). IP and timing correlate DIDs on one device, even with separate dialers.
- **Wake.** The hub sees endpoint and keys per DID (`handlers.ts:924-931`). A shared endpoint links
  DIDs directly.
- **Key packages** (recon). They are stored under the owner DID, and fetch reveals requester and
  target. Credentials can expose a controller prefix.
- **Discovery.** Any known DID yields its discovery topic, and senders to it are visible.

### 10. Package changes and slicing

| Package | Change |
| --- | --- |
| hub-chain (new) | Chain, node and bound-topic IDs; rendezvous and controller key derivations; public-key checks; the seven statement codecs; the signed-statement container and its digest; strict Ed25519 sign and verify. Depends only on `@noble/*` and `@sozai/*`. The hub side and the MLS side both import it and never depend on each other (ruling 12) |
| mls | Immutable `hubGenesis` and `hubInitialController` anchor fields and decoder, `G` at creation, epoch-key derivation, reserved label; hub-controller extension `0xf104` with its append rule in commit policy, join-time verification and a handover commit option |
| mls-rpc | Label refusal in both crypto paths; signing proofs, delegations and controller statements; `PendingCommit.signRotation`; `PendingRecovery` target key and `signRotation` |
| rpc | `boundTopic` for four lanes; register, bind, prove; `signRotation` before `slot.put`; `staleEpoch` retry; delegation in recovery, with `RecoveryJournal` fields; lone-witness controller adoption with a durable obligation record; host notices |
| hub-protocol | `chain/register`, `chain/prove`, `chain/bind`, `chain/info`, `chain/control`; `rotation` and `proof` params; `rotation` on commit frames, verified with hub-chain; error codes; `HubStore` chain methods |
| hub-store | Tables, accepted-operation lookup, node-checked `publish`, path-scoped `fetch` and `fetchTopic`, pending-frame scan, persistent key-package counters |
| hub-server | Built-in chain layer before the hook; check order; held frames; wake gate; discovery rule; unbound default |
| hub-client | New calls; `staleEpoch`, `nodeUnknown` and `controllerStale` retryable; `superseded` surfaced to the peer |
| hub-conformance | Node CAS, both adoption paths, `controllerSeq`, handover, forks, path views, accepted-operation replay after adoption, delegated publish, held-frame re-drain, restart |
| rpc-conformance | Epoch-key agreement, label refusal, signed rotation key equals adopted key |

`chain/control` carries controller statements. Doubles may be stricter than the ports, never more
permissive (`docs/agents/architecture.md`).

**Gate for every PR.** Each slice runs both contract suites against every implementation and every
double (`docs/agents/architecture.md:21-23`). That includes both crypto paths: the registry fast path
checks exporter labels separately (`packages/mls-rpc/src/registry-crypto.ts:89`), and conformance
already runs both (`packages/mls-rpc/test/registry-ports-conformance.test.ts:31`). A slice that adds
no suite case still runs both suites.

**Slices:**

1. **Chain primitives (shipped, PR #141).** The new hub-chain package (IDs, derivations, statement codecs), mls,
   mls-rpc and rpc ports, `signRotation`, the hub-controller extension with its policy rule and
   join check, new rpc-conformance cases. No
   behaviour change for groups without hub fields.
2. **Hub enforcement (slices 2a and 2b shipped).** Wire, store and server authority enforce chain proofs and controller statements.
   Slice 2b adds path-scoped reads, read floors, held delivery rows, channel-wide credit and live-head requests.
   Removal tombstones provide exact scoped gaps within their retention horizon, with conservative fallback afterwards.
   Hub-conformance covers the extended store contract. Peer binding remains in slice 3.
3. **Peer integration.** Bound topic IDs, register, bind, prove, signed rotation in the journal,
   recovery delegation, lone-witness controller adoption. Integration tests cover:
   - removal on every lane
   - two-member removal adopted by the controller
   - restart with a pending controller-adoption obligation, local and external controller
   - insider fork detected and reported to the host
   - recovery restart from the `RecoveryJournal` record
   - a refused rejoin that does not strand the group
   - Welcome admission
   - crash replay after another member adopted the child
   - the returning-member walk
4. **Wake, discovery and defaults.** Wake gate, discovery rule and quotas, key-package counters,
   unbound default. The e2e fixture drops allow-any.

Kubun relay wiring follows in Kubun.

## Rulings

The user ruled on 2026-12-07. These are fixed for the planner. Rulings 11 and 12 were added the
same day, after plan review.

1. **DID-to-group record.** Accepted as a documented exception (section 9). Per-group pseudonymous
   transport DIDs become a follow-on spec. They will need a new sender check in the directed lane
   (`packages/rpc/src/directed.ts:135`) and new per-DID dialers.
2. **Tree reading of the chain.** Accepted. A branch is adopted when one DID proves at it, provided
   that DID held a proof at the parent and is not the committer (section 3). Ruling 9 adds a second
   adoption path.
3. **Malicious insider lockout.** Detect, notify the host, and recover by creating a new group. No
   reset key is reserved.
4. **Inbox access.** Any proven member may subscribe to and read any inbox topic.
5. **Unbound topics.** Denied unless the host hook allows them. The discovery owner rule is built in.
6. **Discovery publish.** Sender and target quotas.
7. **Read floor.** Reads start at the DID's first proven node.
8. **Signature scheme.** Ed25519 with an algorithm byte in every statement. Post-quantum is gated on
   the perf probe.
9. **Controller-signed adoption.** The group controller key, bound at genesis, can sign an adoption
   that supersedes the parent. The anchor holds only the initial key `C_0`; the current key lives in
   MLS group state (ruling 11, constraint 16). It resolves the lone-witness case, where no non-committer can prove.
   Groups without a controller are a stopgap, isolated in one branch (section 3).
10. **No controller reopen or reset.** Ruling 10 removed the reopen statement that ruling 9's first
    draft added. A reset strands members who already advanced past the reopened node, because MLS
    state cannot roll back: `applyCommit` refuses a commit not framed at the current epoch
    (`packages/mls-rpc/src/apply-commit.ts:74-75`), acceptance replaces the stored state with the new
    epoch (`packages/mls-rpc/src/commit-builders.ts:121-123`), and the state store keeps one state
    per group (`packages/mls-rpc/src/group-state-store.ts:44-48`). Insider lockout follows ruling 3.
11. **The current controller key lives in MLS group state.** A GroupContext extension holds the
    handover chain, changed only by a commit, rooted at the anchor's immutable `C_0`; an absent
    extension means `C_0`. Each handover is bound to the rotation that carries it, and the hub swaps
    keys only when that rotation is adopted. Why: a hub-served chain cannot prove freshness. Every
    stale prefix of it, the empty one included, verifies from `C_0`, and two successors signed by
    one key both verify, so a joiner could not tell the canonical head. MLS consensus gives every
    member and joiner one head without trusting the hub. The hub's stored chain is an index, and a
    member fails closed when the hub's key differs from its own state. The list is capped at 64
    handovers (accepted).
12. **A shared chain package, no edge between mls and hub-protocol.** The chain primitives live in a new package,
    `@kumiai/hub-chain`, with no `@kumiai/*` or `@enkaku/*` dependency. mls never depends on
    hub-protocol and hub-protocol never depends on mls; both, and mls-rpc, rpc, rpc-conformance and
    hub-server, import hub-chain. A handover binds its parent epoch and list position, and the
    rotation carries its digest (section "Binding a handover to its rotation"). A lapsed leaf
    cannot hand over. `GroupMLS.hubController()` arrives with the peer integration slice.

## Left to the planner

- Statement encodings, skew window, quota numbers, error code values.
- The transaction shape per backend, and indexes for path-scoped queries. A path view can be computed
  from per-node `acceptedSeq` cuts.
- Custody of `G` until registration is acknowledged, and the retry path.
- Held-frame page size, and re-drain order across chains.
- How controller devices hold and share the per-group `C` secret, and the host prompt for a
  non-committer controller.
- Expiring subscriptions whose proof is older than retention.
- Doc updates: `reserved-namespaces.md`, `mls-standards-mapping.md`, `app-lane.md`,
  `wake-notifications.md`.
