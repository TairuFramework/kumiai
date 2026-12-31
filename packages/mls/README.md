# @kumiai/mls

Credential-aware MLS (RFC 9420) group lifecycle for enkaku. Wraps [`ts-mls`](https://github.com/LukaJCB/ts-mls) with DID-based identity and a signed control ledger, giving every member a `MemberCredential` that ties their MLS leaf to their DID, and a group-wide roster that decides who may add, remove, and rotate.

`createGroup({ anchorApp })` validates JSON data and detaches it into the immutable anchor's `app` field; omission preserves supplied app data and conflicting data is refused. It is independent of device hook `appData` and the RPC app-lane anchor.

In an unanchored controller group, a hub entry must be signed by a currently recorded management device with a bound leaf.
A controller grant alone gives no management authority. A commit that removes the signer's leaf or management authority is refused;
a later removal preserves an earlier accepted destination. Ordinary groups keep their admin and creator rules.
All members of a controller group must upgrade together before a hub entry is used.

## Publishing commits directly

Commit builders return a derived handle without advancing the source handle's epoch.
Call `group.reserveHandshakeGeneration(persist)` before each build.
After the build returns, call `group.consumeHandshakeReservation(persist)` before any journalling or publication.
Reserve alone reuses an unconsumed generation, including after restart.
Serialise reserve, build and consume against the source handle. Adopt the derived handle only after acceptance.
Persistence must complete durably and leave storage unchanged on rejection.
The `@kumiai/mls-rpc` adapter supplies both reservation hooks to the RPC peer.

## Hub chain surface

`createGroup({ hub })` accepts `HubAnchorKeys`: `genesisKey` and nullable `initialControllerKey`.
`GroupAnchor` stores them as optional `hubGenesis` and `hubInitialController` strings.
`readHubAnchorKeys(anchor)` returns decoded keys or `null` when no hub genesis is present.
The decoder rejects malformed keys and an initial controller without a genesis key.
Groups carrying these fields require members that preserve them when decoding the anchor.

Without hub keys, `createGroup` and `buildCurrentGroupAnchorExtension` add a `salt` to the anchor: 32 random bytes as unpadded base64url.
It makes the recovery secret, and the topics derived from it, unpredictable from the group ID and creator alone.
The decoder rejects a malformed salt.
Both take an optional `runtime` whose `getRandomValues` supplies those bytes.
`createGroup` never adds a salt to an anchor extension the caller supplies, and `buildGroupAnchorExtension` encodes exactly what it is given.
A caller that supplies its own anchor without hub keys must put unpredictable bytes in it, such as a `salt`.

- `deriveHubEpochKey` / `DeriveHubEpochKeyParams` / `HubEpochKeyPair` - derive the current epoch's Ed25519 key pair.
  `HUB_EPOCH_KEY_LABEL` is `kumiai/hub-epoch-key/v1`, with empty context and a 32-byte exporter seed.
  Callers must erase the returned `secretKey` after use.
- `HUB_CONTROLLER_EXTENSION_TYPE` - `0xf104`, the append-only controller handover chain.
- `encodeHubControllerChain` / `decodeHubControllerChain` - encode and decode one to 64 signed handovers.
- `verifyHubControllerChain` / `VerifyHubControllerChainParams` - verify the chain against the anchor and return its head key.
- `readHubControllerKey` - read the verified head, fall back to the initial controller key, or return `null`.
- `commitHubHandover` / `CommitHubHandoverParams` - build a speculative commit appending one verified handover through a GroupContextExtensions proposal.
- `CommitPolicyContext.epoch` - the pre-commit epoch as a bigint.

Members and joiners verify the controller chain. A handover preserves the genesis anchor.
Handover list positions are 1-based; the first handover has index 1.
Leaves lacking `0xf104` in their capabilities block handover commits.
The [lifecycle reference](../../docs/reference/mls-lifecycle.md) describes anchor compatibility.

## Persisted client state

`GroupHandle` exposes these state accessors:

- `ownLeafIndex`: this member's leaf index.
- `senderGeneration()`: the next application generation, or zero before the sender ratchet exists.
- `receiveGenerations()`: application generations in a fresh `Map<number, number>`.
- `receiveUnusedGenerations()`: unused application generations in a fresh `Map<number, Set<number>>`.
  Both maps use tree node indices (leaf index × 2), include this member when its ratchet exists, and omit uninitialised ratchets.
- `canAdvanceSender`: true for an active member with no pending proposals.
  A lapsed leaf still reports true, but `advanceSenderGeneration` rejects with `LeafLapsedError`.
- `pendingProposals()`: a fresh `Array<PendingProposal>`, with copied extension bytes.
  Kinds are `remove`, `groupContextExtensions`, `psk`, `reinit`, `externalInit` and `other`.
  `remove` carries `removed`, `groupContextExtensions` carries `extensions`, and `other` carries numeric `proposalType`.
  Add and Update proposals map to `other`.
  Each proposal carries `ProposalSender`: `{ kind: 'member', leafIndex: number }` or `{ kind: 'nonMember' }`.
  `GroupExtension` is `{ type: number; data: Uint8Array }`.

Mutating returned maps, sets, proposal arrays or extension bytes does not change handle state.

Use `MLSErrors.isDirect(error, reason)` on the exported registry to recognise this package’s coded errors.

`readGroupStateSummary(serialized)` returns `GroupStateSummary`: copied `groupID`, `treeHash` and `recoveryReceipts` bytes, plus a bigint `epoch`.
It decodes v4 state and throws `GroupStateMismatchError` with field `serializedEpoch` when the stored epoch is unsafe or mismatched.

`mergeReceiveState(durable, volatile)` merges receive ratchets for the same member, group, epoch and tree hash.
Differences throw `GroupStateMismatchError`, as does a reservation ahead of its own side's handshake ratchet.
The durable credential, ledger and recovery receipts pass through unchanged.
Reservation evidence is monotonic: a consumed reservation never reverts to unconsumed.
The higher reservation generation wins, and equal generations combine consumed status.
Stale-epoch reservations and reservations behind the merged handshake ratchet are dropped.

`encodeClientState` and `decodeClientState` support only format v4. Other versions throw an unsupported-version error.
Malformed or truncated v4 blobs return `undefined`, as does empty input.
There is no migration path from another client-state format.

The layout is a version byte (`4`), uint16 engine ID, uint16 engine format, flags byte, optional reservation, optional receipts, and body.
Bit 0 includes a uint64 epoch, uint32 generation, and consumed byte (`0` or `1`). Bit 1 includes a count byte (1 to 16) and that many 32-byte receipts. Other bits, duplicate receipts and truncated lists are invalid; an empty list leaves bit 1 unset.
The ts-mls body has a uint32 byte length and a 64,000,000-byte decoding limit.
All integers are big-endian. Invalid flags, consumed bytes, or trailing bytes make the blob malformed.
Decoding copies the body so ratcheting cannot zero secrets in stored bytes.
Decoding requires the body's canonical re-encoding to match its stored bytes.
`encodeClientState` throws `ClientStateReservationError` unless the reservation epoch is a uint64 bigint and its generation a uint32 integer.

`recoveryReceipts` returns copied recovery commit digests, newest first. In stored state they record the newest 16 installed
recoveries. Encoding rejects longer lists, digests that are not 32 bytes and duplicates. An external join starts with
its own commit digest, also returned by `joinReceipt`. At installation, `retainRecoveryReceipts(held)` keeps its own join
receipt followed by the stored row's receipts, trimmed to 16; each call recomputes from `held`. A non-recovery handle takes
exactly the held list. The host stores it with the state in one save. Commits, sends, staged opens, clone and restore keep
receipts; deletion removes them. After 16 further recoveries, an older install cannot be distinguished from an attempt that
never installed. Retrying its entries does not guarantee a single application effect for raw hosts.

Recovery requests can carry the optional signed field `asksEveryone: true`. It asks online helpers to reply even when
another helper answered first, for recovery after an unusable reply.

## Capabilities

- `createGroup` - creator opens a new group as its sole member and first admin
- `createInvite` + `commitInvite` - an admin signs the invitee's role entry and produces the MLS Commit + Welcome. In a lifecycle group, admitting a DID that still holds a stale leaf removes that leaf in the same commit when the new key package carries a strictly newer binding; two leaves for the DID throw `DuplicateMemberLeafError`
- `processWelcome` - invitee joins after folding the ledger the invite carries and checking its head
- `commitLedgerEntries` - an admin promotes or demotes by committing signed `kumiai.role` entries, or records the group's hub with a `kumiai.hub` entry
- `GroupHandle.hub` - the hub the group's ledger records, or `null` (see [Recording the group's hub](#recording-the-groups-hub))
- `removeMember` - an admin evicts a leaf and rotates keys
- `GroupHandle.removedDIDs` - the devices with a removal note in the ledger (see [Groups managed by their creator](#groups-managed-by-their-creator))
- `restoreGroup` - rehydrate a `GroupHandle` from persisted `ClientState` and the stored ledger tokens
- `GroupHandle.processMessage(message, { persist? })` and `bootstrapLedger(tokens, { persist? })` - persist accepted commits, proposals, or a ledger bootstrap before notifications; a rejected persist restores the prior in-memory state. Application-message receive ratchets are not persisted by this option. Persist runs under the handle mutex, so it must not call back into that handle. Writes must be atomic: rejection must leave storage unchanged.
- `encodeKeyPackage` + `decodeKeyPackage` - convert a key package to and from the opaque string a hub stores; decode is strict and returns `null` rather than throwing
- `encodePrivateKeyPackage` + `decodePrivateKeyPackage` - the canonical string form of a key package's **private** half, for a host that must persist it across restarts (a reusable last-resort package outlives the process that made it). Secret material: never publish or log it.
- `keyPackageRef` - the base64 KeyPackageRef a Welcome names, stable across a codec round trip. Use it as the identity of a stored package.
- `exportGroupInfo` + `joinGroupExternal` - stale-device self-rejoin (see below)
- `GroupHandle.decryptStaged` - open an app frame while withholding its consumed-key state until
  a host has atomically saved that state and its pending delivery record
- `readMessageAAD(bytes)` - read a PrivateMessage's cleartext authenticated data without a key;
  returns `null` for unreadable bytes and never throws
- `decryptFramed(handle, { message, expectedAAD })` - `GroupHandle.decrypt` that throws when the
  authenticated leaf has no nameable sender, so `senderDID` is always a string
- `foldAdminRoster({ entries, anchor, groupID, throughPosition })` + `selectRoleEntries(ledger)` -
  the admin set folded from a handle's ledger, optionally as it stood at a ledger position.
  Positions index the whole ledger, so they compare with non-role entries.
  `selectRoleEntries` also returns removal notes, because a note refuses later roles for its device

## Persisting a staged app open

`await group.decryptStaged(message, { expectedAAD }, async (stagedState, opened) => { ... })`
computes the post-open state under the handle mutex but does not adopt it until the callback
resolves. `stagedState` is encoded `ClientState`, in the same format the host already stores for
`restoreGroup`; save these bytes as the group's handle state, together with the pending record,
in one atomic transaction. `opened` contains `payload`, authenticated `senderDID`, and `aad`.
An unnamed sender is rejected before the callback. If opening or persistence fails, the live
state and its message key remain available for retry. After persistence succeeds, the handle
adopts the staged state and the same frame cannot open again.

The callback runs while the handle mutex is held. It must not call this handle or its peer.
The host must order earlier handle saves before the staged write and reject older writes at the
same epoch using a monotonic state version; otherwise an earlier delayed save can overwrite the
consumed-key state while leaving the pending record. No database transaction or single connection
may be held while awaiting a handle or peer operation. The real `@kumiai/mls-rpc` port's optional
`pending` adapter calls `decryptStaged` for durable logged events.

## Standard-group authority model

Authority is a **roster**, folded from a signed **control ledger** and rooted at a genesis anchor installed in the GroupContext when the group is created. There is no capability chain: a member's right to act is decided by the roster every peer computes independently, not by a token the member carries.
- **The ledger is an ordered log of enactments.** Each entry is a token signed by its issuer (a `kumiai.role` entry names a subject DID and grants it `admin` or `member` of the group). The log is replayable and position-dependent: the same claim recurring later is meaningful - a demotion back to a previously-held role is exactly that.
- **The roster is the fold.** `foldRoster` applies each entry only if its issuer was an admin _in the state so far, at that entry's own position_. A token signed by a since-demoted admin is dead paper whoever carries it. The fold starts from the anchor (`{creator: 'admin'}`), so no one can promote themselves by padding an invite.
- **Enactment is admin-only, structurally.** Entries reach the group inside a commit, and a commit that enacts entries must extend the GroupContext ledger-head extension by exactly those ids, in order. Moving the head needs a `group_context_extensions` proposal, which needs admin. A plain member's only permitted proposal is `update`; attaching an envelope to it fails for want of a head move. The write path runs the receivers' own fold before authoring, so it never builds a commit the group would reject.
- **`GroupPermission` is `'admin' | 'member'` - there is no read-only tier.** It cannot exist: a group member holds the epoch secrets, which is what membership _is_ in MLS. A `read` member derives the same application keys as any other member and can decrypt everything. Read-only observers do not belong in the group; gate them outside MLS, at the transport or storage layer.

The invite carries the full ordered ledger, followed by the invitee's new role entry and any further entries the inviter adds, so a joiner folds the same roster the group holds and cannot fork from a role change made before it joined.

## Recording the group's hub

A group without a controller can record in its ledger which hub it uses. An admin signs an entry of type `HUB_ENTRY_TYPE` (`kumiai.hub`) whose `subject` is the group ID and whose value is a `HubValue`:

```ts
type HubValue = { hubURL: string; hubStoreID: string; serverDID: string }
```

- `hubURL` is a lower case `http://` or `https://` URL in printable ASCII, of at most 2048 characters, without user name, password, fragment or backslash. Its host part may only contain ASCII letters, digits and `.`, `-`, `_`, `:`, `[`, `]`. This is a fixed text format, not the platform's URL parser, so that all members agree: it accepts a few strings that no parser accepts (`https://a.example:99999/`) and refuses a few valid URLs (`https://foo+bar.example/`). The host still has to parse the URL before using it. `hubStoreID` has 1 to 256 characters. `serverDID` starts with `did:` and has at most 2048 characters. No other keys are allowed. `isHubValue` checks this.
- The signer must be an admin at the entry's own position in the ledger. The entry stays valid if the signer loses the role later.
- The last valid entry wins. `GroupHandle.hub` returns a copy of it.
- An invalid entry refuses the whole commit. Groups with a controller refuse the type, and so do members on a release without it.
- `mls` only records the hub: it does not connect to it, and leaves it to the host whether plain HTTP is allowed. `onLedgerEntries` does not report the entry.

## Groups managed by their creator

A group without a controller can leave its membership to its creator. The setting is part of the group anchor, so it is fixed when the group is created:

```ts
const { group } = await createGroup({
  identity,
  groupID,
  now,
  extensions: [
    buildCurrentGroupAnchorExtension({ creatorDID: identity.id, creatorManaged: true }),
  ],
})
```

Every member checks these rules for each change, and again when it replays the ledger:

- Only the creator can sign `kumiai.role` and `kumiai.hub` entries. `kumiai.device` entries are refused.
- Only the creator can add members, use `psk` and `reinit` proposals, or hand over the hub controller. `createInvite` throws for anyone else.
- The creator stays an admin and a member. Nobody can demote or remove it, and it cannot leave.
- Another admin can remove an ordinary member only with a removal note in the same commit: an entry of type `REMOVAL_ENTRY_TYPE` (`kumiai.removal`), signed by that admin, whose `subject` is the removed DID and whose value is `'removed'`. A removal without its note, or a note without its removal, refuses the commit.
- A removal of someone else, sent as a proposal outside a commit, is accepted only from the creator.
- A member can leave by itself, and a current member can rejoin with an external commit. Neither needs a note.

```ts
const note = await signLedgerEntry({
  identity,
  entry: { type: REMOVAL_ENTRY_TYPE, groupID: group.groupID, subject: memberDID, value: 'removed' },
})
await removeMember({ group, identity, leafIndex, ledgerEntries: [note] })
```

A removal by the creator writes no note and bans nobody: the creator can invite the same DID again. A removal by another admin is final: nobody, not even the creator, can add that DID to the group again. The device needs a new identity to come back.

`processWelcome` and `joinGroupExternal` throw `RemovedMemberError` when the joining device itself has a note. They also refuse a group that its creator is not in, and one that still holds a device with a note, and a ledger in which the creator gave the joining device no role. `joinGroupExternal` reads the notes from `ledgerEntries`. Without them, `bootstrapLedger` makes the same checks later, and a removed device gets a general error from the join because it has no leaf to replace. In these groups, `sealGroupInfo` puts the ledger in its reply, so a recovering member can pass it on.

A `commitPolicy` can refuse more, but it cannot skip these rules. A refused commit throws `CommitRejectedError` with the detail `policy`.

All members must run a version that knows the note. An older version ignores the setting and refuses every commit that carries a note, so update every member before creating such a group.

## Tunnel keys

Two members of a group can agree on keys for a private connection that only they can read, not the rest of the group.
The functions make and read messages. They do not send them, wait for them or repeat them.

- `readTunnelEpoch({ group })` reads the group's current secrets for tunnels, and gives the topic on which this member receives openings. Call `dispose()` when the epoch is no longer needed.
- `openTunnel({ group, epoch, peerDID, protocol })` gives an opening `message`, the topic to publish it on, and the topic to wait on for the answer. `readAnswer(message)` returns `{ kind: 'accept', session }` or `{ kind: 'refuse', reason }`, and can be called again after an invalid message.
- `readTunnelOpen({ group, epoch, message, senderDID })` runs the cheap checks of a received opening. `verify()` checks the signature and that the sender has not lapsed. After it, call either `accept()` or `refuse(reason)` once, and publish the same returned bytes again for each repeat.
- `checkTunnelPeer({ group, peer })` tells whether the peer's leaf is still `current`, `gone` or `lapsed`.

A session has one topic and one key for each direction. `seal(plaintext)` numbers each frame. `open(frame)` returns the number and the plaintext, or `null`.
It does not check for repeated or missing numbers: the caller does.

A message that fails a check throws `TunnelMessageError` with the failed check in `detail`. The detail `kem` means that the key encapsulation failed, with the reason in `cause`: either this device's crypto provider failed or the peer sent a bad key, and the two cannot be told apart safely. Do not blame the peer for it. `TunnelEpochChangedError` means that the group has moved on since `readTunnelEpoch`: read a new epoch and start again.
`dispose()` overwrites the keys of an epoch, opening, request or session, and later calls throw `TunnelDisposedError`.

`verify()`, `readAnswer()` and `checkTunnelPeer()` can also throw other errors, such as `LeafBindingError`, when they cannot decide whether the peer has lapsed. The request then stays unverified, and the peer must not be trusted.

The caller must:

- pass the publisher that the hub authenticated as `senderDID`, not the name in the message
- remember `openDigest`, and answer a repeated opening with the bytes already sent
- start the application only after frame 0 of the opener has opened: `verify()` proves who signed, not that they are there now
- take a fresh handle from the registry after every wait, check that the epoch is still the current one before publishing, and call `checkTunnelPeer` after `readAnswer`, before use and during the session
- end a session when its peer is in `removed`, `rejoined` or `rekeyed`, when the changes are `null`, and on `onHandleDisplaced`: a rejoin with the same key is not visible to `checkTunnelPeer`
- never encrypt a frame twice for a repeat, limit the age of a session, and never copy or restore a session, for example from a memory snapshot

The hub can see the size of an opening, which depends on the lengths of the protocol name, the DIDs and the group ID.

These functions need a hub, topics, timers and limits around them. `@kumiai/device` will provide those.

### Leaf changes

`handle.lastTransition` describes the commit that produced the handle's state: `fromEpoch`, `toEpoch`, the tree hash it started from, and the leaf indices that were `removed`, `added`, `rejoined` or `rekeyed`.
It is `null` after a join, an external join or a restore. A member that rejoined with its old key at its old index is visible only here, not in the tree.

## Management tier

Lifecycle groups bind every leaf to one controller. Creation requires `controller` and an authoritative `controllerLog`.
`createGroup({ directGrantsOnly: true })` states in the group anchor that only direct grants count. The setting needs a controller and is fixed when the group is created.
A direct grant is a capability that the controller or one of its management devices signed for the device itself, without a delegation in between; a binding that rests on a membership also counts.
The first ledger entry seeds the registry, including existing denials and removed incarnations.
`ControllerBinding` carries a signed `head` reference and either `capabilityDigest` or `member: { add, g }` plus ordering-only `iat`. Grant strings travel in the capability token set.
Member-issued capabilities carry `mbr: { add, g }`. The registry-held log supplies their pinned keys and leases.
Admission and renewal check the key targets recorded in the candidate group state, including log changes in the same commit. A match on any verification method in the leaf's DID document gives `LeafBindingError('denied-id')`. A short peer DID without its document also fails this check when key targets are present. Unchanged leaves remain in the group, including when a new member joins by Welcome.

Member roots are supported only in lifecycle groups. Admission refuses removed or unavailable roots.

`publishControllerLog` publishes effect-free log changes and settlement.
`createInvite` and `renewLeaf` can bundle `controllerLog` changes.
Logs that reveal a removal, including an unseen add or an already denied manager, require `revokeWithProof` naming its DID and add; this includes intermediate settlements, but excludes removals already recorded by the group.
Earlier `log` entries containing these effects are dropped on ledger replay.
`revokeWithProof({ group, identity, log, deny?, remove?, survivors?, evidence? })` proves denials or incarnation removals.
The reset form is `{ reset: true, log }`. Proofs carry `ControllerLog` and exact `EffectClaim` references.
References identify a chain index, epoch event or reset snapshot.
Removing an incarnation cascades through its rooted leaves. Valid holder grants or direct member-signed survivor grants can preserve eligible dependents until their substitute expiry. Controller-signed and delegated survivor grants are refused; a dependent can first renew its leaf with a controller grant to survive a later manager removal.
A settlement that keeps the removed incarnation as a tombstone (`snapshotOf`'s default) proves the removal itself.
`removalEvidence` captures the removal's epoch proof before settlement; pass it as `evidence` when no chain state proves the removal, otherwise an unseen removal omitted by settlement cannot be detected.
A seed learns no removal from settlement tombstones alone.
A settlement that omits an event-added manager without an `rmv` cannot be accepted; a denial or reset allows progress.

Tree time combines a preserved floor, root-issued token times and effective-member attestations over distinct pinned keys.
The quorum uses the second-highest attestation, or the highest for one effective key.
Membership leaves advance time through `attestTreeTime`, without attesting their binding `iat`; fresh installed management grants count too.
With two management keys, a lost key can hold the quorum still until its membership is removed. Scheduling attestations and lapse removal belong to the app.
Member-rooted admission is capped at 32 applied epoch events. `settleAdvisory()` prompts from 24 and blocks above 32.
Existing leaves, Welcome trees, root-issued admission and lifecycle entries are exempt.
Recovery refuses candidates that discard known lifecycle effects, floors or effective-key attestations.

`isRemovedManager({ registry, controller, did })` checks recorded membership removals. A removed management DID stays out until the recorded controller log contains a distinct effective add that has not itself been removed. Short and long DIDs agree. An old removal replay, an ineffective add, a fetched log, a restored tombstoned add and a reset cannot lift this block. A distinct concurrent effective add suffices; afterwards any otherwise valid grant for the DID can work again. Bans remain final. Reset-only leaf removal, lapse and leaf replacement create no management tombstone. After a reset that omits a previously qualifying add, the device stays blocked until the controller log records a new effective add in the new generation.

The rule applies to every binding form, including controller grants, holder evidence and survivors, at admission, renewal, Welcome, restore, external rejoin and recovery. Blocked leaves are removed without a ban. Recovery cannot disclose group information, ledger entries or verdicts to a blocked requester, and cannot discard known removals across a reset unless a qualifying add is recorded. A blocked recovery requester gets no answer. Removed state remains available for deletion; messages from an earlier authorised epoch retain their historical judgement. All members of a controller group must upgrade together. Groups without a controller keep their existing rules.

`managerEntries(group)` accepts a `GroupHandle` or any `ManagerEntriesSource` with the anchor, group ID, ledger, token lookup and optional crypto provider. It returns a detached set of ledger entry IDs whose issuer was an effective, unremoved management device immediately before that entry. It makes one ordered pass over the recorded ledger. The first occurrence of a repeated entry ID decides whether it counts, even if that occurrence was dropped or had no effect. The seed has no preceding manager authority. Entries before a removal keep counting; a new effective add allows later entries to count again. No clock, current tree, leaf grant or fetched log changes this history. Groups without a controller return an empty set.

`removeLapsedLeaves({ group, identity, dids? })` optionally selects normalised DIDs and always keeps the caller. An empty selection or no lapsed target produces no commit. Expiry still uses attested tree time.

For hosts using `mls` directly, `requestLeave({ group, identity })` records the caller's wish to leave a controller group. It refuses a sole member, which must forget its local group instead, and returns `null` when the wish is already open. `leavingOf({ registry, members })` lists current leavers. Gather missing ledger bodies before interpreting that list. A wish survives renewal and restart, and also external recovery unless the group recovers into a branch that never saw it. It leaves messaging and management authority unchanged.

The host chooses when another member calls `removeLeavingLeaves({ group, identity })`. It removes current leavers except the caller and returns no commit when there are none. Without that call, the leaver remains a member. Every ordinary Remove or Add affecting an open wish carries an automatic `left` closure. Re-inviting a leaver can reuse its binding and closes its old wish. Receivers require the matching transition and the bound committer's signature; a new wish must come from its own committer. Later joins and restores check authenticated ledger order and references, but the ledger alone cannot prove historical MLS transitions. Publish the returned commit and adopt its `newGroup` through the usual host persistence path.

The [lifecycle reference](../../docs/reference/mls-lifecycle.md) defines binding, proof, time and recovery contracts.

## External rejoin (stale device recovery)

Each device owns its MLS leaf and ratchet state. A device that stays offline long enough for the group to advance epochs (adds, removes, key rotations) can no longer decrypt current application messages. Replaying every missed commit sequentially is expensive and may be impossible if intermediate commits are no longer available.

RFC 9420 §11.2.1 defines an external commit: a non-member (or stale member) builds a Commit using only the group's `GroupInfo` (carrying an `external_pub` key). `@kumiai/mls` wraps this for the stale-member case - same DID, cached `MemberCredential`, `resync: true` so the joiner's old leaf is removed in the same commit.

```ts
// On any healthy member (online, current epoch):
import { exportGroupInfo } from '@kumiai/mls'
const { groupInfo } = await exportGroupInfo({ group: aliceGroup })
// groupInfo is a Uint8Array framed as MLSMessage(GroupInfo). Ship it to the stale device.

// On the stale device:
import { joinGroupExternal } from '@kumiai/mls'
const { commitMessage, group } = await joinGroupExternal({
  identity: bob, // OwnIdentity from @kokuin/token
  groupInfo, // bytes received from the healthy member
  credential: bobStoredCredential, // cached from the original processWelcome
  resync: true,
})
// Broadcast commitMessage (Uint8Array) to the other members; each decodes and calls
// group.processMessage(decoded). The returned `group` is already at the post-commit
// epoch - ready to encrypt/decrypt.
```

Core callers holding known state must call `assertRetainsKnownEffects` in `beforeBinding` before adoption. mls-rpc installs this check.


### Trust model

An external commit is enforced as a **resync of an existing roster member**, never a new join. Every receiver runs the commit policy on it: the committing DID (resolved from the commit's own UpdatePath leaf credential) must be in the roster, and the commit's proposals must be exactly one `external_init` plus one `remove` of the leaf whose DID equals that committer - nothing else. A stranger in no roster who obtains a leaked `GroupInfo` is rejected; a legitimate member rejoining is accepted. New members never arrive this way - they join through Welcome.

### Transport

`@kumiai/mls` ships bytes, not channels. Callers own:
- Delivering `groupInfo` bytes from a healthy member to the stale device (e.g. via a hub, directory service, or DM).
- Broadcasting `commitMessage` bytes to every other member.
- Rebuilding application state (message backlog, per-member projections) - enkaku does not replay missed application messages.

### Not yet supported

- **Fresh external join by a new DID.** Requires deciding how a non-member acquires a `MemberCredential` without a live inviter.
- **Member-proposed external add.** `proposeAddExternal` is not wrapped yet.
- **Non-resync external join.** `joinGroupExternal` accepts only `resync: true` (enforced via a literal type in `JoinGroupExternalParams`). Non-resync external join requires a separate API.

### ⚠️ Security: removal is not revocation

In ordinary groups without a controller or `creatorManaged`, MLS has no cryptographic member revocation. `removeMember` evicts a leaf; it does not erase the removed DID's `kumiai.role` grant - its role in the group - which lives in the roster independently of MLS membership. So a device that retains its `MemberCredential` can rejoin via `joinGroupExternal` **even after being removed** - its DID is still a roster member, so the external-commit policy admits the resync - provided it can still obtain a fresh `GroupInfo`. (The policy stops _strangers_, who are in no roster; it does not stop a removed member.) Consumers must assume a removed member can rejoin until role revocation lands in a follow-up spec. Mitigations available today:
- Rotate the group: create a new group, migrate non-removed members via fresh invites, abandon the old group.
- Enforce access control outside MLS: block the removed device at the transport layer (e.g. hub auth).

The follow-up revocation work will introduce a ledger entry that removes a DID's role from the roster, synced through the same GroupContext ledger-head extension the roster already rides. Once a revoked DID is no longer a roster member, the external-commit policy rejects its resync exactly as it rejects a stranger today.

### Restricting encryption to one owner

`handle.restrictEncryption(permit)` takes a symbol. From then on `handle.encrypt` needs the same symbol as `permit`, and
rejects with the reason `ENCRYPTION_RESTRICTED` of `MLSErrors` without it. Clones and groups built from the handle by a
commit keep the restriction. It cannot be replaced or removed. Serialized state does not contain it.
`GroupHandleRegistry` in `@kumiai/mls-rpc` restricts every handle that it holds.

### ⚠️ Security: retain the last-resort bundle after Welcome

`createLastResortKeyPackageBundle` produces a `KeyPackageBundle` marked with the `last_resort` extension (draft-ietf-mls-extensions) - reusable by design, so a hub may hand the same one to every future inviter once the owner's ordinary pool is drained. `@kumiai/mls` never owns private key material: `processWelcome` takes the bundle as a caller-supplied parameter and does not persist it, so retention is entirely the host's responsibility. Delete a last-resort `privatePackage` after processing a Welcome - the way a host correctly would for an ordinary, single-use bundle - and the member is silently unaddable forever, which is the exact outage this feature exists to prevent. The host must keep the last-resort bundle's private half around, distinct from ordinary bundles, for as long as it may be reused. A `KeyPackageBundle` carries no marker of its own, so a host that persists bundles generically can recognize one with `bundle.publicPackage.extensions.some((e) => e.extensionType === LAST_RESORT_EXTENSION_TYPE)` - `LAST_RESORT_EXTENSION_TYPE` is exported for exactly this.

### ⚠️ Security: rotate the last-resort bundle before it expires

A last-resort key package carries an MLS lifetime of `LAST_RESORT_LIFETIME_DAYS` (90). The inviter validates that lifetime when building the Add, so an expired package is refused at the far end with `Current time not within Lifetime` - and refused _no matter what the hub does_, because the hub stores opaque bytes and cannot see the expiry.

That makes the failure worse than an empty slot: the hub goes on reporting the slot as full and serving the dead package, so the availability floor looks healthy while every join through it fails. A host must generate and upload a fresh last-resort bundle before the window elapses, and keep the new private half. Uploading once at enrolment buys 90 days, not forever.

### Cooperative yielding

Pass `yield: false` for calls inside a host write transaction to skip cooperative timer pauses.
Omitting `yield`, or passing `true`, preserves the existing behaviour. The option applies only to that call.
Crypto, ledger validation, commit policy, head checks and persist ordering are unchanged.

The option is a top-level field on the parameter object for `processMessage`, `bootstrapLedger`,
`createGroup`, `restoreGroup`, `processWelcome`, `processWelcomeOnce`, `joinGroupExternal`,
`createInvite`, `commitInvite`, `commitLedgerEntries`, `removeMember`, `registerDevice`, `labelDevice`, `addDevice`,
`revokeDevice`, `announceControllerBeacon`, `publishControllerLog`, `attestTreeTime`, `renewLeaf`
and `revokeWithProof`.
Positional APIs accept a second options argument: `handle.readCommitHeader(commit, { yield: false })`,
`handle.applyLedgerEntries(tokens, { yield: false })`,
`handle.proposeSelfRemoval({ yield: false })`, `proposeSelfRemoval(group, { yield: false })`,
`commitSelfRemovals(group, { yield: false })` and `removeLapsedLeaves(group, { yield: false })`.
`YieldOptions` is exported for callers. The option does not become a default on the returned handle.

The policy also reaches token signing, verification and lifecycle authentication, including cold caches.
`signLedgerEntry` and `verifyLedgerEntry` accept the same top-level option.

Controller chains recorded in MLS contain the inception and the current generation.
A reset releases earlier generations from new proofs and credentials.
Hosts building controller bindings can use `currentChainSegment(log.chain)` from `@kumiai/mls` for the same representation.
Binding verification also accepts authenticated prefixes carrying retained history.
Keep the complete controller log separately when historic agreement keys are needed outside MLS.

Recovery requests for hub-anchored groups can carry a one-use Ed25519 `delegateKey`.
After checking the group and current membership, the responder signs a delegation with its hub epoch key.
The attestation binds the encoded delegation and `parentKey` alongside the GroupInfo digest.
The opener verifies the parent signature, node, chain, requester DID and delegate key against its own request and anchor.
Requests without a delegate key retain the existing exchange.
A requester supplying a delegate key refuses replies without both delegation fields.

Delegations expire 600 seconds after the responder's clock.
The hub accepts expiry between its current time and 900 seconds ahead.
A responder clock up to 300 seconds ahead works, or up to 600 seconds behind minus delivery time.
Larger clock skew is refused, and retrying does not repair it.
