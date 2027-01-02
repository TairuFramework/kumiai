# @kumiai/device

`createDevice` composes group storage, MLS state, shared hub connections and protocol handlers for one identity.
It creates local, unanchored hub and anchored hub groups, restores them, and supports durable application messaging.

```typescript
const device = await createDevice({ identity, storage, runtime, protocols, handlers })
const group = await device.createGroup()
await group.protocol('app').dispatch('ping')
await device.dispose()
```

Pass `hub` to create a hub group. Hub groups default to anchored and require a `controllerSigner`.
Use `anchored: false` for unanchored groups.
`anchorApp` supplies immutable, member-visible JSON in `snapshot().anchor.app`; it is copied and validated before creation.
`ledgerEntries(snapshot)` supplies initial signed ledger tokens before persistence and, for anchored groups, before genesis signing.

`groups()`, `group(id)` and `snapshot()` work before background peer startup completes.
Snapshots and event data contain copied values, never live MLS handles. Event errors retain their original instances.
`registry` in a snapshot is the group's device registry with its recorded controller log. A change of the registry alone is not a state change.
A failing group or handler factory leaves other groups running. A startup load failure remains listed in `failedGroups()`.
`retryHubs()` retries loading it and starts its peer. Its view remains available through `groups()`.

A logged message whose handler throws stays stored. The peer tries it again with a growing delay of up to 60 s, before any
later message of that protocol. A handler that will never succeed must return normally to let the next message through.
`stalledFrames()` lists messages that cannot be opened, not failed handlers. `retryDelivery()` tries a topic again now, and
`dropFrame()` gives up on one of the listed messages.

A saved source lets a group build its peer offline and queue logged dispatches durably.
The reconnecting hub flushes them when it returns.
A group without a saved source discovers it automatically, retrying transient failures with backoff.
Calls wait up to 30 seconds for the first peer, then reject with `HubUnavailableError`.
Disposal aborts those waits with `DeviceDisposedError`. Terminal hub failures reject group work with their original error.
A committed `createGroup()` returns its group even if later startup fails. Disposal after commit may still reject with `DeviceDisposedError`.
After a restart, check `groups()` before retrying creation with the same ID. Duplicate IDs reject with `GroupRecordConflictError`.
A hub that never authenticates keeps trying indefinitely, including during anchored `createGroup()`.
This state is absent from `failedGroups()` and appears in `hubStatus` events.

`failedGroups()` lists failures requiring intervention, including terminal access refusals and a changed hub store.
`retryHubs()` releases failed connection state and builds fresh runtimes behind existing group and protocol objects.
It still refuses a different store. Transient connection failures recover without this call.
The call waits up to 5 seconds for the restarted groups to start or fail again. A group that takes longer keeps starting.
A call made while another one runs joins it. If a group failed that the running call has not tried, it makes another pass for that group first.
One call tries each group at most once, however many groups fail while it runs, so a `groupFailed` listener can always call `retryHubs()` and every call ends.
A group that takes longer than the wait can fail after the call has ended. Calling `retryHubs()` then starts it again.

`joined` and `stateChanged` hooks run in the same transaction as the corresponding MLS and group records.
Inside either hook, `await snapshotManagerEntries({ snapshot, crypto })` returns the set of entry IDs signed by effective managers at the time of each entry. Use `change.after` for the new state in `stateChanged`. The helper reads only the snapshot, including its copied capability tokens. The crypto provider is optional. Each call reads the whole ledger while the transaction is open, so call it only when a change needs it. Groups without a controller return an empty set.
A throwing hook rolls everything back. Hooks use their transaction scope for app writes.
Hooks must never call the device or a group: those calls can wait for the transaction running the hook.
Events run after commit and are not durable. Listener failures are isolated.
`handlers({ group, signal })` builds the handlers of one group. `signal` aborts when that group stops. `dispose()` waits for
running handlers and hooks without a limit, so a handler that waits for something must stop on that signal.

A handler must not await `group.forget()` for its own group, because forgetting waits for that handler to finish.

`servicesFor({ groupID, anchor })` synchronously selects `{ protocols, tunnels }` once per runtime start from a copied anchor.
Omitted lists select all registered definitions; `[]` selects none. Members must choose the same services for a group.
Register the union of definitions once; the existing handler factory still returns all handlers.
Invalid names, invalid results or a throw fail that group; `retryHubs()` reevaluates the selector.
Excluded outgoing services reject with `PROTOCOL_NOT_IN_GROUP`, including saved protocol surfaces after a restart.
With a selector, presence announces and queries include only selected protocols and serving tunnels.
A changed selection reserves a new persisted presence clock; an unchanged profile and clock reuse the saved announcement.
Without a selector, presence keeps opaque capability names.

When adopting `createDevice`, pass existing anchor JSON unchanged as `anchorApp` and keep its reader.
Register the union of protocol and tunnel definitions once, then express group-kind rules in `servicesFor`.
Keep group handlers, controller policy, keys and consent in the app. Existing anchors need no migration or new storage method.

`group.commitLedger({ tokens, appData })` publishes ledger entries. `group.remove(memberDID, params)` removes another member.
Removing an admin also demotes them in the same commit, because other members refuse it otherwise. A custom build must add that role entry itself.
`group.commit({ build, appData })` builds a custom MLS commit from a cloned handle and snapshot.
Its builder returns `{ kind, result }`, plus an encoded `invite` for the invite kind, or `null` when the wanted state is already reached.
A null build drops its call's earlier attempts without sending or reporting their entries; other receipts still settle.
A crash before the null build leaves the earlier attempt to settle as an ordinary lost commit after restart.
`replay: false` keeps entries in the original commit but prevents sending them alone after loss, including after a restart.
The opaque record retains those entries for outcome checks. The default allows ordinary ledger settlement.
After installation and journal clearance, a custom entry is an ordinary ledger entry during recovery; its replay preference is not retained.
In groups without a controller, these commands require an admin. In controller groups, every bound member may commit; the app decides which changes to admit in `admitCommit`. Commands resolve after log acceptance and installation, including on the local log.
Builders can run again after an epoch change.

`admitCommit` runs with journal insertion before publication. A throw rolls back the journal and rejects the command.
`admitCommit` can be called again for the same `publishID`, for example after a restart: the device asks again before it publishes a stored commit whose outcome is unknown. The app must accept a repeated call.
If a repeated call throws, the commit is given up and `commitLost` reports it. An error of the category `unavailable` is the exception: the device keeps the commit and asks again later. An app whose own storage may fail inside the hook should throw such an error.
A refused commit may be a new attempt for a lost one, because the device commits lost ledger entries again under a new publish ID. `commitLost` then reports the lost commit under its own publish ID and says nothing about the attempt.
Each notice stands for one lost commit. If one refusal ends two of them, `commitLost` runs once for each, with different publish IDs.
A commit that the hub already has is installed without asking.
A refused commit whose publication was already under way can still reach the hub. The device keeps it until another commit of the same epoch is installed. If it does arrive, the device applies it although `commitLost` was reported, and `stateChanged` carries its `publishID` with cause `ownCommit`.
Its notice lists in `ledgerTokens` all ledger entries that the commit adds, also those that the device signs itself, for example for `setHub` or `leave`, and those it commits again after a loss. An app can decide by entry type.
`admitCommit` receives the only copy of the encoded invite that survives a crash.
The app must store it durably and send it only after the commit is installed.
A commit that has to be rebuilt is admitted again under a new publish ID, which replaces the earlier one without a notice. A stored commit that is asked about again keeps its publish ID.
`stateChanged` with cause `ownCommit` carries the `publishID` that was installed.
Own installation records its publish ID with the state and `stateChanged` effect. Replay skips an already installed publication.
Lost ledger entries are reissued, except role changes that a newer one replaced (see "Role changes in a lost commit"). A membership command that another commit overtook and that cannot be rebuilt rejects with `CommitLostError`.
After restart, unresolved losses run `commitLost` with receipt deletion in one transaction.
The hook also receives custom commits whose outcome cannot be known because they have no comparable bodies, additions or removals.
A throwing loss hook preserves its receipt and retries with backoff. An unreadable journal blocks the group and keeps the stored bytes.
When this device is removed, its outbox is cleared and `outboxCleared` fires after commit.

`prepareJoin()` stores a private key package and returns `{ requestID, request }` for manual exchange.
An admin of a group without a controller calls `group.invite(request, { permission, ledgerEntries, appData })` and returns the signed bytes. In a controller group, a bound member invites with `controllerLog` instead of `permission`.
`readJoinRequest(request)` returns the recipient DID, its leaf key and the expiry time in milliseconds, as the request states them. It checks the format only: the signature and the controller binding are verified by `group.invite`. It throws `ENVELOPE_MALFORMED` on malformed bytes.
The recipient can inspect `readInvite(bytes)`, then accept with `join(bytes)` or cancel with `cancelJoin(requestID)`.
Welcome opening uses the base scope resolver before the storage transaction, allowing network chain lookup without holding a transaction.
The transaction rechecks the request, expiry, group record, epoch and anchor before installing state, consuming the request and running `joined`.
Repeating the same invite returns the existing group without another hook. Cancelled or expired requests reject with `UnknownJoinError`.
Requests expire at the key package's expiry. Joining at that instant is refused.
Joining works offline. The invite's saved hub store ID remains the expected source when the hub returns.
Hub identity hints become saved hub identities only after authentication. Inviting a local group rejects with `NoHubError`.
The device checks the envelope issuer and invite metadata. It accepts a bound member of the same controller as inviter in a controller group, and requires an admin in other groups. `readInvite(bytes)` returns `InviteDetails.controller` when the signed envelope states a controller. A stated controller that differs from the Welcome anchor is refused with `WELCOME_MISMATCH`. `CONTROLLER_HEAD_UNAVAILABLE` leaves the request reusable.
Comparing that issuer with the authenticated Welcome signer requires an MLS contract addition: `processWelcome` currently exposes no signer.

Messages, requests and delivery use the peer as soon as it exists, even with an unresolved commit.
Commit methods other than `renewBinding` wait up to 30 seconds for replay and settlement, then reject with `HubUnavailableError`, or with the app's error if its hook is what fails, while settlement continues. Unreachable hubs retry with backoff without failing the group.
Unreadable journals and receipts retain their bytes and block the group.
Once a command installs its own commit, settlement failures are logged and retried in the background without rejecting that command.
Only ledger receipts are reissued. Membership receipts are compared with installed state, then reported lost if still absent.
A ledger receipt that this device is refused to commit, for example because it is no longer an admin or because `admitCommit` refuses it, is also reported lost. If `admitCommit` throws an error of the category `unavailable`, the device keeps the receipt and tries again.
If storage or the hub fails while the device tries, it keeps the receipt and tries again. Entries that are still in a stored receipt after a restart are not reported a second time. An attempt to commit such an entry again adds no receipt of its own, so `commitLost` reports the entry once, under the publish ID of its receipt.
Before the device settles a ledger receipt, it removes the entries of that receipt from the recovery intent. If that write fails, it keeps the receipt and tries again, so an entry reported by `commitLost` is not reported or committed later.
If a command rejects after its attempt ends, its rebuilding receipt is removed without a later `commitLost` notice.
An open journal means that the commit may still take effect: the command rejects, for example after a lost reply, a refusal by the hub or a throwing `stateChanged` hook.
The device then settles it in the background with backoff. The app learns the outcome from `stateChanged` or `commitLost`, and should not repeat the command before that.

Another member can remove this device. The group stays in `groups()` with `status: 'removed'` until it is forgotten.
`group.forget()` stops and drains its peer, deletes MLS state, and clears membership stores with the `forgotten(tx, groupID, last?)` hook.
`device.forget(groupID)` also works for groups listed in `failedGroups()`.
A failed hook rolls back deletion and restarts the previous membership. If that restart fails, the group is listed in `failedGroups()` and `retryHubs()` starts it. Calling `forget` again retries deletion.
Retained group and protocol objects reject calls with `GroupForgottenError` after deletion.
A new join after forgetting returns a new `DeviceGroup`. The old object stays forgotten.
The retained record, anchor and MLS tombstone prevent old invites or another anchor from restoring the group.

In a group without a controller, an admin brings back a listed member by first calling `group.remove(did)`, which also demotes an admin, and then `group.invite(request, …)` with the role the member should have.
Without the removal, `invite` rejects with `MEMBER_ALREADY_PRESENT` and changes nothing. Controller groups can replace a listed leaf with a newer binding in the same commit.
In a group managed by its creator, only the creator can do both steps, and a member removed by a manager cannot come back: see "Groups managed by their creator".
A newer invite rejoins a known group. Rejoining drains the old peer before atomically installing state and increasing the membership number.
The transaction consumes the request, clears membership stores, retains ledger loss receipts, drops renewal journals and receipts without a notice, and runs `joined` with `cause: 'rejoin'`.
If only the restart after it fails, `join` still resolves, and the group is listed in `failedGroups()` until `retryHubs()` starts it.
The group takes its hub from the invite, and `hubChanged` fires if that is another one. An anchored group rejects with `HubStoreMismatchError` if the store differs.
Existing group and protocol surfaces use the new runtime.
If installation fails, the device rebuilds the previous membership's peer.
Equal or older invites consume their request without changing membership. A forgotten group then rejects with `GroupForgottenError`.

The underlying peer's automatic recovery remains active.

### Role changes in a lost commit

The ledger applies role entries in the order they were committed. If the device resent every entry of a lost commit, an old promotion could undo a demotion that was committed in the meantime.
So a role entry of a lost commit is not resent when the group now holds another role entry for the same member that the author had not seen, unless the lost one is newer.
The device compares the `ord` of both entries as hybrid logical clock stamps, as `HLC.serialize` from `@sozai/hlc` writes them: first the time, then the counter, then the node ID.
If either entry has no `ord`, or one that does not parse, or if both are equal, the entry already in the group wins.
An app that wants the latest decision to win must therefore set `ord` on every role entry it signs.
If the device no longer knows what the author had seen, for example after a restart during a recovery, every other role entry for that member counts as not seen.

Only the replaced role entries are left out. The other entries of the same commit are still resent.
For custom and ledger commits, `droppedTokens` lists entries left out of the group, except attempts discarded by a null build.

- `commitLost` runs once for the lost commit, also if only some of its entries were dropped. Entries that `droppedTokens` does not list are in the group.
  It also runs once for entries that an earlier attempt of `commitLedger` left out, if the call ended with an unknown outcome and the entries are still not in the group. The other entries can be in the group by then.
- `commitLedger` applies the same rule when another commit overtakes it. It commits the remaining entries, if there are any, then rejects with `CommitLostError`, whose `droppedTokens` lists the others. `admitCommit` receives the same list for the rebuilt commit.
- `invite` and `remove` with a replaced role entry in `ledgerEntries` commit nothing and reject with `CommitLostError`. Role entries that the device signs itself, for example to demote a removed admin, are signed again for each attempt and are not checked.
- A builder passed to `group.commit` receives the current group on each run and decides itself which entries still apply.

## Errors

`DeviceErrors` matches the errors this package throws, for example `DeviceErrors.isDirect(error, 'COMMIT_LOST')`.
Existing error classes keep their names. Some have two reasons, because the caller must act differently:

| Class | Reason | Category | Meaning |
| --- | --- | --- | --- |
| `HubUnavailableError` | `HUB_UNAVAILABLE` | `KM08` | The call was not made. Try again later |
| `HubUnavailableError` | `COMMIT_OUTCOME_UNKNOWN` (`PeerErrors`) | `KM09` | The commit was sent and may take effect |
| `HubUnavailableError` | `HUB_CALL_INTERRUPTED` | `KM09` | A move left a hub that had not answered. The call may have been handled |
| `HubChangingError` | `HUB_CHANGING` | `KM08` | The call was refused while the group changes its hub |
| `HubChangingError` | `HUB_CHANGE_INTERRUPTED` | `KM09` | A hub change cut off a call that may have been handled, or another move replaced a committed one |
| `HubMovePendingError` | `HUB_MOVE_ACTIVE` | `KM08` | `setHub()` was refused because an earlier move is still under way |
| `HubMovePendingError` | `HUB_MOVE_PENDING` | `KM09` | The move is committed and continues in the background |
| Rejoin | `GROUP_REJOINING` | `KM08` | The call was refused while the group rejoins |
| Rejoin | `GROUP_REJOIN_INTERRUPTED` | `KM09` | A rejoin cut off a call that may have been handled |
| Removal | `GROUP_NOT_ACTIVE` | `KM02` | The call was refused because the device is not in the group |
| Removal | `GROUP_REMOVED` | `KM10` | The removal stopped a running call |
| Creator-managed group | `CREATOR_MANAGED_ANCHORED` | `KM11` | A group managed by its creator cannot be anchored to its hub. `createGroup()` did nothing, or `join()` kept the request |
| Creator-managed group | `REMOVAL_PERMANENT` | `KM02` | A removal by a manager is final and needs `permanent: true`. Nothing was sent |
| Creator-managed group | `GROUP_STATE_UNPROVEN` | `KM08` | This device cannot prove that it applied every commit. Nothing was sent. Try again when `health().recovery` is `idle` |
| `GroupForgottenError` | `GROUP_FORGOTTEN` | `KM05` | The group does not exist any more |
| `GroupForgottenError` | `GROUP_FORGET_INTERRUPTED` | `KM10` | `forget()` stopped a running call |

A commit that fails because the hub is unavailable while its journal entry stays open also rejects with `COMMIT_OUTCOME_UNKNOWN`,
with the original error as `cause`. Do not repeat such a commit before `stateChanged` or `commitLost` reports its outcome.
Match it with `PeerErrors` from `@kumiai/rpc`.

`group.recover()` rejects with `RECOVERY_INTERRUPTED` (`KM09`, in `PeerErrors`) once a recovery that can still take effect exists.
Before that, an unavailable hub gives a `KM08` error.

A throwing settlement hook rejects with `SETTLEMENT_HOOK_FAILED`. Read the hook's own error from `cause`: its code is not matched through the wrapper.
Shutdown failures reject with a `ShutdownError` (`SHUTDOWN_FAILED`). Its `errors` lists every failure at one level, including those of groups and hubs.

Settlement retries hub refusals, request errors, failed network calls, and any error of category `08` (unavailable) or `09` (outcome unknown).
A failed network call is recognized where the request is made. Any other `TypeError`, for example from a storage adapter, fails the group.
The text of an error is not read, so a custom hub registry must keep the errors of `@kumiai/hub-client` intact.
It does not retry errors that mean the group is being stopped or replaced, or a reply that failed authentication.
It is safe to repeat a settlement write that may have been applied: the group state is read from storage again, and lost ledger entries are stored once.

## Storage

An app implements `DeviceStorage<TScope>` over its own database. `TScope` is the app's transaction type. The port extends
`GroupStateScopes` from `@kumiai/mls-rpc`, and reuses the journal, cursor, outbox and anchor ports of `@kumiai/rpc`.

Every store obtained from a transaction scope reads and writes in that transaction. `localLog` is the exception: it is
used through the base scope only. One device at a time may use a storage. The port has no cross-process lock.

| Operation | Contract |
| --- | --- |
| `claimOwner(did)` | Stores the DID if none is set, and returns the stored one. The caller compares |
| `groups.insert` | Refused if a record exists. There is no delete: a forgotten group keeps its record |
| `groups.replace` | Refused unless the stored revision equals `record.revision`. Stores `record.revision + 1` |
| `joins.put` | Refused if the request ID or digest exists in any state |
| `joins.consume` | Refused unless the join is pending and `expiresAt > now`. Erases `keyPackage` |
| `joins.cancel`, `joins.expire` | Remove pending joins only. `expire` removes those with `expiresAt <= now` |
| `presence.putAnnouncement` | Refused unless its `clock` is greater than the stored one, compared as strings |
| `hubs.setServerDID` | Refused unless the stored DID equals `expected` |
| `clearMembership(tx, groupID)` | Empties every group store, including the refused commits, and deletes the group's announcements. Keeps the group record, joins and MLS state |
| `detachSource(tx, groupID)` | Clears what belongs to the old log. Keeps the owed intent, commit journal, anchor, messages waiting to be sent, and messages waiting to be handled |

`clearMembership` and `detachSource` refuse the base scope. `detachSource` refuses a group whose record has no source.

**When a write counts.** A refused write returns `false`. A write that returned `true` counts only once `withTransaction`
resolves: a database may find a conflict as late as the commit, and must then undo the whole transaction. Making the second
writer wait for a row lock, and then refusing it, is equally correct.

**Lost connections.** An adapter throws an error of category `08` when the operation did not run, and of category `09` when it may
have run, for example when the connection is lost during a write or a transaction commit. Define them with `defineErrors` from
`@sozai/error`, and never report `08` for a write that may have run. Settlement does not retry a plain error: the group fails.
After any error at a transaction commit, the device reads the group state from storage again, so its memory follows what was stored.

**Sender reservations.** `store(scope)` returns a `GroupStateStore`. Its `reserveSenderGenerations` has rules about
atomicity, transactions and durability. See "The store contract" in the `@kumiai/mls-rpc` README.

`pendingFrames` must share its data with `GroupStateStore.saveOpened`, which writes the group state and a frame together.

**Detached frames.** `detachSource` reads the old source from the group record. Each waiting frame keeps its order, and
gets the position `!detached:` followed by the JSON of `[source, position]`, and a segment below zero. The peer handles
lower segments first, so these frames stay ahead of the new log. A second change moves them further down and keeps their
position. `listDetached()` returns the original source and position.

In a group record, `source` is the log in use, `designatedHubURL` the hub chosen for the group, and `hubStoreID` the
permanent store of an anchored group. `hubChange` is a move that is not finished. The device keeps them consistent. An adapter only stores them.

The device writes commit receipts into the group record from the journal outcome. An adapter only stores them.

Run `@kumiai/device-conformance` against every implementation.

## Hubs

A hub must provide authenticated `hub/info`, a stable store ID, signed replies, topic logs and mailbox delivery.
Configure reply signing with `signReply: isVerifiableHubProcedure` (or sign every reply).
Anchored groups additionally require chain registration, binding, proofs, queries and controller operations.
They work with the hub's default bound-topic policy and need no `authorize` hook, except for tunnels.

Unanchored groups use unbound topics. Their hub's `authorize` hook must allow `publish`, `subscribe`, `unsubscribe`,
`topic/fetch`, `receive` and `receive/deliver` for the relevant identity and topics.
The application decides which identities and topics it trusts.
Unanchored groups do not require chain support.
All device leases use the `authenticatedHub` form, including unanchored groups.

A hub that accepts a request but never answers must not block a group for ever. A request without an answer ends after `requestTimeoutMs`, 120 seconds by default.
Set it on `createDevice`, or on `createHubRegistry`, where it applies to every connection of that registry and replaces the value of the device.
Devices that share a connection use the value of the first one, unless the registry sets one. A custom `hubs` registry receives the value in `authenticatedHub` and must pass it on.
The limit covers single requests only. The channel that receives messages stays open for as long as the connection lives.
A commit whose publish times out or gets a wrong reply may still have reached the hub: the command rejects with the reason `COMMIT_OUTCOME_UNKNOWN`, and the device settles it in the background. Do not repeat it before `stateChanged` or `commitLost` reports its outcome.

`createHubRegistry()` lends one reconnecting connection per DID and hub URL. A hub keeps one receive connection per DID,
so devices that share a DID must share a registry. Disposing the last lease closes the connection. A released lease
refuses every call, and is never used to connect again. Each opening takes its identity, addresses and callbacks from one live lease. A refused connection is handled by a lease that is still live.
Anchored groups need a lease acquired with `authenticatedHub`. Leases on one hub must use the same form.
A released lease leaves its topics subscribed on the hub, allowing the device to receive while away.

After a network change or resume, call `checkHubConnection(lease, signal)` to retry a disconnected hub or reconnect one that fails to answer within three seconds.
When an HTTP hub advertises a heartbeat interval, a separate check waits for data or a heartbeat after the latest request and reconnects a silent stream. The returned promise does not wait for this check. Aborting all callers' signals cancels it.

`createHubIdentityResolver` finds and remembers a hub's server DID. A changed DID is checked against the expected store ID when the caller has one.
Without one, a fresh HTTPS lookup is trusted. The relay must use the dialled origin.
`readStoreID` receives the stored hub URL and an optional refused `address`. Pass that address to `dialURL` for the store check.
`discoverHubSource` reads the log source from an authenticated connection.

Hub URLs require HTTPS, except on loopback addresses. `createHubAddresses({ allowPrivateHTTP: true })` also allows HTTP on
private IPv4 and IPv6 networks, link-local addresses and `.local` names. Public HTTP addresses remain refused. A `.local`
name is accepted by its spelling: the network decides which address it leads to.
Pass the same `addresses` to `createDevice` and a caller-supplied `createHubRegistry`.
Also pass them to any separately used `createHubIdentityResolver` and `discoverHubSource`.
`canonicalHubURL` keeps the default strict rules.

## Hubs on several networks

Call `await device.networkChanged()` from platform network events.
It clears cached lookups, checks hubs concurrently, keeps healthy connections, and replaces connections that fail a three-second information check.
Closed connections retry immediately. Failed groups are scheduled to restart, provided their records remain active.
The call finishes within five seconds without waiting for reconnection or storage. Overlapping calls share a run with one follow-up check. A call during the follow-up starts a new run afterwards.
Events received after disposal do nothing. Interrupted publishes can have reached the hub and are never replayed by this layer.

`hubAliasURL(serverDID)` produces a stable `https://<label>.kumiai-hub.invalid/` name from the normalised DID.
Store this alias once and share it with every device using that hub.
Keep it after a server DID change. Recomputing it would give the same hub two stored names and competing receive connections.
The alias names the hub. Authenticated identity and the pinned store ID still decide which addresses are accepted.
Canonicalisation accepts aliases. Dialling filters `.invalid` addresses, including list entries and stored hints, before any request.
Without a usable mapping, dialling throws `HubAddressMissingError`.

For example, both devices store the same alias while using home and work addresses:

```ts
const hubURL = hubAliasURL(serverDID)
const addresses = createHubAddresses({
  resolveHubURL: (storedURL) => storedURL === hubURL
    ? ['https://home.example/relay', 'https://work.example/relay']
    : storedURL,
})
const device = await createDevice({ ...params, addresses })
await device.createGroup({ hub: hubURL })
await device.networkChanged()
```

`resolveHubURL` returns a string or an ordered list of strings, synchronously or asynchronously.
For example, home and work can use different addresses for the same stored hub URL:

```ts
const addresses = createHubAddresses({
  resolveHubURL: () => ['https://home.example/relay', 'https://work.example/relay'],
})
```

`dialAll()` canonicalises and deduplicates the list. An empty list throws `HubAddressMissingError`.
With a known DID, the device tries its last working address first, provided it remains in the list.
Without a known DID, it uses only the first address.
Only an address with a verified reply and the expected store ID receives group traffic.
The device saves the selected address independently of the server DID. Save failures are logged.
A changed DID is checked at the refused address, including its store check and replacement connection.
An accepted identity change emits `securityNotice` with `hubURL`, `previousDID` and `serverDID`.
Without a resolver, the device keeps the existing single-address connection behaviour.

`resolveHubURL` maps a stored hub URL to the address this device dials.
For example, one device can map `http://127.0.0.1:7439/` to `http://192.168.1.2:7439/`.
Both URLs must pass the address rules. Records, registry keys, lookup caches and `LogSource.hubURL` keep the canonical stored URL.
Use the resolver's `dialURL` when creating a lease's connection. A bare dialled origin uses the advertised relay path.
A mapped URL with a path or query is used as given.

Over HTTP off loopback, `refresh` refuses a changed DID with `HubIdentityUnverifiedError` before checking the store. The
known DID is the stored one, or else the one the hub just refused, such as a DID from an invite. The error carries
`hubURL`, `knownDID` and `answeredDID`. Pair again to change a known identity. `refresh` never stores a DID over such a
connection. Store a hint's DID only after an authenticated connection under it.
An unchanged DID or a first lookup without a stored DID remains allowed. Invite and pairing hints work as before.

WARNING: over plain HTTP, someone on the network can see which topics a device uses.
A lookup made before the device knows the hub's DID trusts whoever answers, and that DID is then kept. Pass the DID from the
invite or pairing as `hint` when using the identity resolver directly. `createDevice` has no hint parameter.
Private HTTP deployments through `createDevice` therefore trust the first lookup.
Message contents stay encrypted.

`createDevice({ addresses })` controls canonicalisation, private HTTP rules and dial URL mapping.
`createHubTransport({ dialURL, signal })` supplies a custom transport for the resolved address and must honour cancellation.
Without it, the device uses HTTP fetch through `runtime.fetch`.
`controllerSigner` supplies the hub chain controller key and signing operations for anchored creation.

A caller-supplied `hubs` registry must return authenticated leases and forward `onAccessDenied(denial)` with `refusedDID` intact.
Its leases must forward `events`, `connectionGate`, `info`, `chain`, `pinStoreID`, `retryNow` and disposal.
Forward live properties through getters so reconnects update `chain`, `connected` and `connectionGate`.
`chain.audience` must identify the DID verified by the connection. The device compares discovery against that audience before saving a DID.
Dropping `refusedDID` disables identity refresh. Dropping status events prevents terminal failure handling.
Connection settings come from the first shared lease, including its transport and authentication configuration.

Own commits report `ownCommit`, including after journal replay. Other handle replacements report `recovery`.

`InviteParams`, `DeviceCommitParams`, `DeviceLedgerCommitParams` and `RemoveParams` accept optional `controllerChains`.
These signed controller chains travel with the commit and remain in its RPC journal for replay.
`stateChanged(tx, change)` receives them as `change.controllerChains` for own commits and verified chains for remote commits.
The app must store those chains using `tx`, together with any roster and ledger projections it needs.
`storage.resolveControllerChain(scope)` must resolve stored controller heads after restart, including historical heads still referenced by members.
A hook failure rolls back both the chains and group state.
Verified remote chains only accompany an epoch advance, which always triggers `stateChanged`.

The inviter can include controller chains in its application-defined `appData` encoding.
`readInvite(bytes)` exposes that signed `appData` before `join`, giving the recipient everything needed to store those chains first.
The app decodes and stores them so the base scope resolver can open the Welcome.
`controllerChains` on commit parameters does not automatically populate invite `appData`.

## Local log

`createLocalLogHub({ store })` is a `LogHub` over the storage's `localLog`, for a group with no hub. It does not support
chains, so it cannot hold an anchored group. It may keep messages without a limit: its only reader
is this device, and trimming could drop a commit it has not read.

## Moving a local group to a hub

`await group.setHub({ hub })` moves a group from the local log to a hub, so that other members can be invited.
It is for unanchored groups that have no hub and no other member. Calling it again with the same hub does nothing.
The device first checks the hub for up to 30 seconds. It then settles open commits on the local log, stops the group, saves the new hub in one
transaction, and starts the group again. Unsent messages, owed ledger entries and messages waiting for a handler are kept.
`hubChanged` fires with `groupID`, `previousURL` and `hubURL` once per switch, when the choice is saved and the group has started again. If storage only confirms the switch later, or the group only starts again in `retryHubs()`, the event fires then. It is not kept for the next start of the app, which reads `group.hubURL`. A listener can already send and commit. The hub may still be connecting then: see `group.health()`.

| Error | Meaning |
| --- | --- |
| `AnchoredHubChangeError` | The group is anchored |
| `HubChangeUnsupportedError` | The group has other members |
| `HubUnavailableError` | The hub did not answer in time |
| `HubChangingError` | Rejects other calls on the group, not `setHub` itself: a commit or `dispatch` made during the change, or another call that the stop cut off |

A `dispatch` in the short moment while the group switches rejects with `HubChangingError` (`HUB_CHANGING`). It was not accepted, so it is safe to send it again afterwards.
The group stops only when earlier dispatches have settled. If that takes more than 30 seconds, `setHub` rejects and the group keeps running.
A `request`, `gather` or `to` that the stop cuts off also rejects with `HubChangingError` (`HUB_CHANGE_INTERRUPTED`), but its result is unknown: the other side may have handled it.
A handler or hook must not await `setHub` for its own group, because the change waits for that handler or hook to finish.
A rejected call normally leaves the group on the log it had, and `group.hubURL` tells which one is saved. After a failure or a crash, the app calls it again.
If only the start on the new hub fails, `setHub` still resolves, and the group is listed in `failedGroups()` until `retryHubs()` starts it.

## Moving a group to another hub

`await group.setHub({ hub })` also moves an unanchored group with members from one hub to another. In a controller group, only a currently recorded management device may call it. Other groups require an admin, or the creator when creator-managed.
**Every member needs a release with this feature before the first move.** An older device refuses the commit that moves the group and stays behind.

The device checks the new hub, then commits a signed `kumiai.hub` entry with the hub's URL, store ID and server DID on the old hub.
Every member that reads this commit follows without help from the app. It leaves the old log, checks that the new hub matches the entry, and switches.
`setHub` resolves when this device has switched. Members that are away follow when they return, also through several moves, if they can still read the commits they missed.

Members notice this:

- `hubChanged` fires on each device when it has switched and started again, once per switch, also when storage confirms the switch only later or `retryHubs()` starts the group. `group.health().move` is set until then.
- Commits, invites and removals reject with `HubChangingError` (`HUB_CHANGING`). Nothing was accepted: call again after `hubChanged`.
- A running call that the move cuts off rejects with a `KM09` error, because it may have been handled. This is `HUB_CHANGE_INTERRUPTED`, or `HUB_CALL_INTERRUPTED` if the old hub did not answer within 30 seconds.
- Logged messages wait in the outbox and are sent on the new hub. A handler may see a message twice.
- `group.recover()` rejects with `HubChangingError`, and presence pauses. The reason is `HUB_CHANGE_INTERRUPTED` if the recovery had already started.

| Error of `setHub` | Meaning |
| --- | --- |
| `AnchoredHubChangeError` | The group is anchored |
| `HubUnavailableError` | The new hub did not answer in time. Nothing has changed |
| `HubChangingError` | `HUB_CHANGING`: another move was accepted first, and this one was not. `HUB_CHANGE_INTERRUPTED`: this move was committed, and another one replaced it |
| `HubMovePendingError` | `HUB_MOVE_PENDING`: the move is committed but not finished, and `cause` has the last failure, which can be a storage read that failed after the commit. The device keeps trying. `HUB_MOVE_ACTIVE`: an earlier move is still under way, and this call did nothing |
| `HUB_CHANGE_DENIED` | This device lacks recorded management membership, admin authority or the required creator identity |
| `GROUP_STATE_UNPROVEN` | Only in groups managed by their creator: this device may have missed a commit and recovers first. Nothing has changed |

An error of category `09` means that the move may still happen. If its commit was accepted, the group moves and `hubChanged` fires.

A member that cannot reach the new hub, or finds another server DID or store there, stays where it is and writes to neither hub.
`health().move.error` says why. It tries again after a wait that doubles up to one minute, and at once after `networkChanged()` or `retryHubs()`.

Keep the old hub running until every member has followed. A member that has not read the move cannot follow without the old hub: remove it from the group, then invite it again. Its rejoin takes the new hub from the invite.
The same is true for a member that needs another member's help to recover, for example because the old hub has deleted commits it missed. Once the others have left the old hub, nobody there can help: it stays on the old hub with `health().recovery` at `stranded` until an admin removes it and invites it again.
In a group managed by its creator, only the creator can do this. A manager must not remove such a member, because that is final.

An entry with the same store ID and another URL changes only the address. The log, its positions and open commits stay.
A hub allows one receive connection per device. While some groups of a hub use the old address and others the new one, the device has two connections, and each one interrupts the other.
Groups may then miss live messages, and logged messages arrive later. This ends when all groups of that hub have moved, so move them together.
The device closes the connection to an address when its last group has left it.

## Groups with a controller

Every member of a controller group acts for one controller identity. A binding can rest on a membership in the controller log,
a grant signed by the controller, or a grant signed by a management device. App ledger entries can come from every member.
The app chooses bindings, signs grants, keeps keys and decides when to renew them.

```typescript
const device = await createDevice({
  identity,
  storage,
  runtime,
  protocols,
  handlers,
  controllers: { renew: async ({ groupID, controllerID, current, recorded }) => replacement },
})
const group = await device.createGroup({
  hub: hubURL,
  anchored: false,
  controller: { binding, log, capabilityTokens },
})
```

`storage.resolveControllerChain` is required. `controller.log` supplies the controller log needed to judge the binding;
`capabilityTokens` supplies its grant and any holder evidence, and defaults to an empty array. Membership bindings need no grant tokens.
Creation also accepts `leafLifetime` and `trustedGrantLifetime` in seconds. A controller group with a hub requires `anchored: false` explicitly
and excludes `creatorManaged`. A controller group can start on the local log and move to a hub while it has only this member.
That move writes no ledger entry. Both movement paths require current recorded management membership; a controller grant alone does not give that authority.
All members of a controller group must upgrade together before a hub entry is used.

A controller hub entry is refused if the same commit removes its signer or their management authority.
Removing that signer in a later commit preserves the accepted destination.
Any commit introducing a hub entry, or a `leave` or `left` entry, is non-replayable, including custom builds and entries carried by other operations.
`setHub` tries again after an ordinary commit won. If another move won, the call rejects; after a restart or a recovery, `commitLost` reports the entries.
Do not send a `kumiai.hub` token from `droppedTokens` again: it could still move the group. Call `setHub` instead. An app that signs hub entries itself must give each one a new `ord`, because an entry counts only once. Keep the old hub available until every member has followed; `health().move` shows a pending move.

`controller.directGrantsOnly` defaults to `true`. The fixed anchor value admits memberships and grants signed directly by the controller
or a management device. A grant that rests on another grant is refused with the MLS binding reason `chain-depth`.
Set `directGrantsOnly: false` at creation to allow those grants. Every member judges bindings under the same anchor, including during recovery.
The setting cannot change later.

Prepare a controller join with `device.prepareJoin({ controller: { binding, capabilityTokens, controllerLog } })`.
Supply `controllerLog` when the binding needs a membership that the key package builder otherwise cannot resolve.
An inviter can publish a newer log together with app entries through `group.invite(request, { controllerLog, ledgerEntries })`.
Supplying an already known log writes no new log entry. `permission` is refused in controller groups;
`controllerLog` is refused for invites into other groups. The joining device accepts an inviter bound to the anchor's controller.

`await group.renewBinding({ binding, capabilityTokens, controllerLog })` replaces this member's binding, keeping its identity and leaf key.
It accepts all three kinds of binding. A supplied log is published in the renewal itself when it adds information.
A lapsed member can renew with a grant from a known management device. If its renewal needs a newer log,
another member must publish that log first, for example through `invite({ controllerLog })`.

A renewal that loses a race while its call waits is built again on the winning state. A publication with an unknown outcome keeps its bytes
and publish ID. The call stays pending until there is evidence of installation or loss, and other commands can run meanwhile.
It can stay pending for as long as the hub cannot be asked. The 30-second settlement limit ends an attempt, not the renewal call.
Installation resolves the call, even if a later renewal has since replaced that binding.
If a known loss cannot be built or stored again, the call rejects with `CommitLostError` and the build or storage error as `cause`, without a loss notice.
A final refusal or loss through recovery resolves if the installed state holds that exact binding; otherwise it runs `commitLost` and rejects the waiting call.
A refused commit retained for late acceptance keeps the call pending
until it is installed or another installed commit drops it. In a quiet group this can wait without limit.
The app can stop waiting for the promise without cancelling settlement. Keep a rejection handler and observe `stateChanged` or `commitLost`.
Its earlier `commitLost` notice can therefore precede installation.

Dispose, runtime failure, removal, forgetting or rejoining ends a waiting call with the corresponding stop error.
If the group stopped, the renewal may still be installed; `stateChanged` or `commitLost` tells. After a restart,
a lost renewal is reported once through `commitLost` with `kind: 'renew'` and `renewal: { binding, capabilityTokens }`.
Its entries are never committed again on their own. Rejoining drops renewals of the old membership without a notice.
A failed forget keeps the old membership and settles its renewal after restarting.

`controllers.renew` is the optional recovery binding callback. It receives the group ID, controller ID, current binding,
and the recorded controller head and generation. Return `{ binding, capabilityTokens }`, or `null` to leave recovery at `health().recovery === 'renewalRequired'`.
The callback must answer promptly. While it runs, commands of this group wait and `catchUp` is refused on the whole device.
The group cannot learn of its removal by another member until the callback answers, so that removal does not end the wait.
Return `null` when no answer is available, then call `renewBinding` later or return a binding on a later `recover()`.
Stopping the group ends the wait and ignores a late answer or rejection. The callback runs as tracked app code;
it must not call device or group commands. Groups without a controller never call it.
After the group restarts, the callback can be called again while an earlier call is still open, and the earlier answer is ignored.
Share one request per group and controller when asking a user or a management device.
If no helper knows the granting manager, recovery produces no candidate and retries with its usual pauses until another member publishes the log; a helper that knows it can still succeed after one that does not.
`controllers.authorizeRequester({ group, requesterDID })` can refuse recovery disclosure.
`controllers.openCandidate({ group })` returns an authority with `isSignerAllowed(signer)` and `assertCurrent(tx, signers)`, or null.
Snapshots and signers are copied. The transaction callback uses the device storage scope and runs on each installation attempt.
These callbacks can restrict MLS decisions. `catchUp()` does not wait for requester authorisation.
All share renewal's stop behaviour; stopping never waits for a missing answer.
A database denial after requester authorisation may be missed by that reply. A recorded removed management device gets
`LeafBindingError` with detail `member-removed`, rather than a request for a new binding.

`group.dependentsOf(add)` lists the dependent DIDs and leaf keys; the list reserves no consent.
`group.revoke({ log, deny?, remove?, survivors?, alsoRemove?, evidence? })` removes proven targets and their unprotected dependents,
returning `revoked` after installation or `already-revoked` without a commit.

To replace a lost desktop from the phone:

1. List `phoneGroup.dependentsOf(desktopAdd)` and choose which dependents to keep.
2. Have a remaining management device sign fresh grants for them using the returned leaf keys; pass these in `survivors`.
   Controller-signed grants must first be installed with `renewBinding`; they cannot be survivor tokens. A lapsed survivor renews afterwards.
3. Sign the desktop's removal in the controller log and call `revoke` with `remove: [{ did: desktopDID, add: desktopAdd }]`,
   the log, the survivor grants and consent for other dependents in `alsoRemove`.
4. If `UNEXPECTED_REMOVALS` lists more DIDs, obtain consent or survivor grants and call again. Every build checks consent,
   including after a race and for offline targets; `alsoRemove` authorises no removal without proof.
5. Add the replacement desktop to the controller log, then use `prepareJoin`, `invite` and `join`.

Retain `removalEvidence` from `@kumiai/mls` before settlement drops the removal proof, and pass it in `evidence` when needed.
A recorded removed management DID stays out under every grant until a distinct effective membership add is recorded.
A ban (`rev`) is final in a group that recorded it, even if the controller later lifts it.
Bans require `deny`; membership removals require the exact `remove` add or the DID in `alsoRemove`.
Other removed leaves require their DID in any consent list. Already recorded effects need no consent.

`group.applyReset({ log })` applies a newer reset with every ban in its log after preparation; an already known compatible reset succeeds without a commit.
To reset with the recovery phrase:

1. In the app, sign a direct controller grant for one device's existing identity and leaf key at the target generation and branch.
   The app owns the phrase and signing; devices do not store the phrase.
2. Install it with `renewBinding`. The same grant can prepare this device in several groups; preparation alone never applies a reset.
3. Call `applyReset({ log })`; leaves bound to older generations are removed, while recorded removals and final bans remain.
4. Rejoin the other devices through `prepareJoin`, `invite` and `join`. The same add works only if retained in the reset snapshot;
   an empty snapshot needs fresh adds. A previously removed manager whose newer add is absent needs an add in the new generation.
5. The prepared device can renew back to its retained membership binding.

`group.publishLog({ log })` publishes new effect-free knowledge, succeeds without a commit for known content, and refuses removal or reset effects.
`group.attestTime({ ifOlderThanMs? })` uses the device runtime clock and publishes only when this management device's recorded attestation is at least that old,
by default one day; zero allows any increase, and non-management callers publish nothing.
`group.removeLapsed({ dids? })` removes lapsed members in the optional selection, keeping the caller; no lapsed target means no commit.
Expiry uses a preserved time floor, controller grant times and the management quorum: with multiple management keys the second-highest time counts.
A lost manager can hold the quorum still until removed. Fresh management grants also advance time; memberships alone attest nothing.
A long lease delays lapse; use `revoke` for immediate removal.
The app chooses whether and when to schedule attestation and lapse removal.

These methods require a controller. Every lifecycle commit passes `admitCommit` before storage or publication; no-ops skip admission.
Lost stored operations report `commitLost` once, with requested removal or reset details.
They are not rebuilt automatically; read current state and decide again. The state can already match, if another member made the same change.
An uncertain publication can still be accepted after a refusal or a changed app decision, including after restart; it installs the original change and emits `stateChanged`.

Named lifecycle commits use `replay: false`: entries from their stored commits and receipts are never sent separately.
Custom `commit({ build })` may return null for success without a commit; `replay` defaults to true, and false has the same stored-commit scope.
After installation, custom entries are ordinary ledger entries. Recovery withholds old-only `log`, `revoke`, `reset` and unattested `clock` entries, `left` entries and other devices' `leave` entries,
without a notice; their original authorship disappears from history while known effects remain. Resupplying known log content does not restore that history.
Attested clock entries and replayable ledger receipts keep their usual settlement behaviour.

| Error reason | Action |
| --- | --- |
| `LAST_MEMBER_CANNOT_LEAVE` (`MLSErrors`) | Call `forget()` instead |
| `LEAVE_ENTRY_INVALID` (`MLSErrors`) | A `leave` or `left` entry breaks the rules. Use `leave()` and `removeLeaving()` |
| `GROUP_OPERATION_UNSUPPORTED` | Use a controller group |
| `CONTROLLER_CHAINS_MISSING` | Configure `storage.resolveControllerChain` |
| `CONTROLLER_LOG_MISSING` | Supply the log before retrying |
| `UNEXPECTED_REMOVALS` | Obtain consent or survivor grants for sorted `dids`; sorted `bans` need `deny` |
| `CONTROLLER_GRANT_REQUIRED` | Complete reset preparation on the target generation and branch |
| `ATTEST_INTERVAL_INVALID` | Supply a finite non-negative interval |
| `REVOKE_PROOF_INVALID` | Correct the proof or branch; `no-rev` may need retained evidence, `needs-reset` needs reset preparation |
| `LEAF_BINDING_INVALID` | Correct the binding or survivor grant; `member-removed` needs a new effective add |
| `LEAF_LAPSED` / `RENEWAL_LOG_REFUSED` | Renew first; have an eligible member publish any needed log |
| `CONTROLLER_HEAD_UNAVAILABLE` | Restore chain availability and retry |
| `COMMIT_DENIED` | Choose a caller unaffected by the removal |

Shared commit, hook, hub and stop errors follow the [usual commit outcomes](#errors).

### Leaving

`group.leave()` records that this device wants to leave. It stays a full member until another device calls `group.removeLeaving()`; the app decides when, nothing is removed automatically.
`snapshot.leaving` lists the devices that want to leave, and `stateChanged` reports changes to it. A repeated `leave()` succeeds without a commit. The last member calls `forget()` instead.
The wish survives a restart and a renewal. It also survives a recovery, unless the group recovers into a branch that never saw it. Inviting the device again closes it. Leaving takes away no management rights and no grants.

A waiting call rejects when its request is lost. A stored request that is lost after a restart, or an open wish that is lost in a recovery, is reported once through `commitLost`: kind `leave` for `leave()`, `remove` for `removeLeaving()`. The app decides whether to ask again, and does so with these methods, never by sending `leave` tokens from `droppedTokens`.
`admitCommit` gets the same kinds, so an app that decides by kind must allow `leave`.
`forgotten(tx, groupID, last?)` gets the last snapshot in the same transaction, so that the app can update its records. `last` is missing when no state was stored.
All members of a controller group must upgrade together before the first leave.

## Groups managed by their creator

Pass `creatorManaged: true` when only one device should decide who is in a group:

```ts
const group = await device.createGroup({ hub: hubURL, anchored: false, creatorManaged: true })
```

The setting is part of the group and never changes. `group.creatorManaged` reads it on every member.
It needs `anchored: false`, or no hub. It does not support device registration.

| | Creator | Manager (role `admin`) | Member |
| --- | --- | --- | --- |
| Invite, and choose the role | yes | no | no |
| Change roles | yes | no | no |
| Change the hub | yes | no | no |
| Remove a member | yes | yes, for good | no |
| Remove a manager | yes | no | no |
| Remove the creator | no | no | no |
| Commit ledger entries of the app | yes | yes | no |

An invite, a removal or a commit by a member that is not allowed rejects with `COMMIT_DENIED`, and `setHub` with `HUB_CHANGE_DENIED`.
If a manager commits a role entry of its own, the call rejects with a plain `Error` that has no reason. A removal note without its removal rejects with `COMMIT_REJECTED`, in `MLSErrors` from `@kumiai/mls`.

**A removal by a manager is final.** The manager must say so, or the call rejects with `REMOVAL_PERMANENT`:

```ts
await group.remove(memberDID, { permanent: true })
```

Every member then keeps the DID in `snapshot().removedDIDs`, and an invite for it rejects with `RemovedMemberError`, also for the creator.
The person needs a device with a new identity to come back.
The creator removes without `permanent`, and can invite a member it removed itself again.
For the creator, and in other groups, `permanent: true` rejects with `GROUP_OPERATION_UNSUPPORTED`.
If a removal is lost, `commitLost` reports it once and the device does not repeat it: call `remove` again.

**Nobody can replace the creator.** If its device is lost, or forgets the group, nobody can invite, change roles or change the hub any more. The remaining members can keep using the group, or start a new one.

A device can miss the content of a commit, for example because its hub has deleted it. In these groups it then does not act on a list of members that may be wrong:

- Commits, invites, removals and `setHub` reject at once with `GROUP_STATE_UNPROVEN`. The app can still send messages, but other members may be unable to read those sent before the recovery.
- `health().recovery` is `stranded`, and the device recovers with the help of the creator or a manager that is online. While the creator is the only admin, every member can help. The device keeps trying until one answers, so a creator cannot recover while no other member is online.
- Lost commits are reported through `commitLost` only after that.
- A new member needs such a recovery after joining if the hub has already deleted the commit that added it.

Each command first reads the commit log to its end, so it needs a hub that answers.

## Recovery and health

Recovery runs automatically when RPC detects a stranded group, or the device detects lost decrypt state or a state mismatch.
In a group managed by its creator, it also runs when the device may have missed a commit. "Groups managed by their creator" says who can help.
`await group.catchUp()` reads the commit log to its end and says whether this device has the current state of the group:

- `current`: the device has applied every commit that the hub held when the call was made.
- `behind`: it has not, for example because it missed the content of a commit, or because a recovery is running. If the log cannot be followed any more, the call also starts the automatic recovery, with the usual cooldown. This applies to every group, not only to those managed by their creator.

Calls that arrive while a read is running share one new read, which starts after it. Each call waits up to 30 seconds, then rejects with `HubUnavailableError`. It also rejects if the hub cannot be reached, so a hub without an answer is never reported as `current`.
A group with a local log works the same way, but does not recover by itself.
Anchored groups reject with `GROUP_OPERATION_UNSUPPORTED`: they follow their hub chain.
During a move to another hub, after `dispose()` or `forget()`, and once this device is removed, the call rejects like the commit commands.
Commit hooks and builders run while the device holds the commit log or a storage transaction, so a call that they wait for could never end. While a hook of the device or a builder of this group runs, `catchUp()` therefore rejects at once with `GROUP_COMMANDS_PENDING` for every caller. Try again after it. Protocol handlers and event listeners can wait for `catchUp()`.

Device reports coalesce during recovery and its 60-second cooldown. A failed attempt is repeated after a wait that doubles up to ten minutes. Refusals hold automatic attempts. Renewal holds end when the epoch changes.
`await group.recover()` retries immediately, clears those holds and joins an existing attempt. Local groups reject with `NoHubError`.
Recovery preserves owed ledger entries and settles commit receipts through the usual application hooks.

`group.health()` reads memory. Subscribe to `device.events.on('healthChanged', listener)` for changes.
Its independent fields report:

- `hub`: `connected`, `connecting`, `unavailable` or `none`.
- `activation`: `active`, `pending` or `refused`.
- `recovery`: `idle`, `running`, `stranded` or `renewalRequired`.
- `running`: whether this group currently has a usable peer.
- `blocked`: `null`, or a reason of `hub`, `settlement`, `hook`, `recoveryRefused` or `failed`, with an optional error. Settling without an error is not a block. After three passes in a row that end at the commit deadline, a `settlement` block carries `SETTLEMENT_STALLED`, with the last error in `cause`, and the device logs an error. The device keeps the owed entries and keeps trying.
- `move`: `null`, or a move to another hub with its `hubURL`, `step` (`leaving`, `checking` or `switching`) and the `error` of the last attempt.

Local and unanchored groups are active after replay. An anchored group is active once the hub has accepted its proof for the current epoch. A commit that still waits for a controller signature does not change this.
A group without a running peer reports activation as `pending`, unless activation was refused.

Recovery and strand notices identify RPC commit topics. The device associates them with their owning group runtime.
Refusals require an explicit `recover()`, matching RPC even if later traffic advances the epoch. `recover()` on a stopped group rejects and keeps the refusal.
A current commit cursor without a strand clears stranded health after reconciliation, unless a device report still waits for recovery. Refusal and renewal holds take precedence.
An unconfirmed anchored recovery publication can remain journalled after reopening while group state and application effects remain atomic.
The device handle access settles recovery replacements before resolving. Recovery receipts, refused commits, their adoption duties and application writes share the installing transaction.

## Tunnels

A tunnel is a direct encrypted session between two members of a group. It carries any `@enkaku` protocol, with requests, streams and channels.
Only the two devices can read it, not the hub and not the other members. Tunnels need a group with a hub.

Both sides name the protocol in `tunnels`. The side that answers adds `serve`:

```ts
import { serve } from '@enkaku/server'
import { createDevice, type TunnelDefinition } from '@kumiai/device'

const files: TunnelDefinition<typeof protocols, FilesProtocol> = {
  accept: async ({ group, memberDID, protocol, signal }) => isAllowed(memberDID),
  serve: ({ group, memberDID, transport }) =>
    serve<FilesProtocol>({
      transport,
      protocol: filesProtocol,
      requireAuth: false,
      handlers: { 'files/size': ({ param }) => sizeOf(param.name) },
    }),
}
const device = await createDevice({ ...params, protocols, tunnels: { files } })
```

`requireAuth: false` is right here, because the tunnel has already proved which member is on the other side: use `memberDID`.
The other side opens the tunnel and closes it when it is done:

```ts
import { Client } from '@enkaku/client'

const device = await createDevice({ ...params, protocols, tunnels: { files: {} } })
const transport = await group.tunnel<FilesProtocol>({ protocol: 'files', memberDID, signal })
const client = new Client<FilesProtocol>({ transport })
const size = await client.request('files/size', { param: { name: 'notes' } })
await client.dispose()
```

Opening a tunnel takes about eight hub requests, five of them by the side that opens it, and one round trip. Keep a session open and use it again, and close it when it is no longer needed.
Names must not start with `device/` or `kumiai/`, and have 1 to 256 bytes.

**`accept`** decides who may connect. Without it, every member may. It has 5 seconds and must return `true`: anything else, an error or a timeout refuses the tunnel.
The device can call it again for the same tunnel, so it must have no lasting effects. A refusal is kept for 30 seconds.
A call does not prove that the member is asking now: after a restart, the hub can deliver an old opening of the same epoch again. So do not notify a user from `accept`. `serve` runs only when the other device is there.
Call `await device.refreshTunnels()` when the rules change. It forgets kept refusals, asks `accept` once for each member and protocol with incoming sessions, and ends the sessions that are refused.
These calls do not count towards the limits below. A newer refresh aborts the `signal` of an earlier call that is still running and waits until it settles. If it has not settled 5 seconds after it started, that counts as refused.

**`serve`** returns an object with `dispose()`, such as an `@enkaku` server. The device calls `dispose()` once when the session ends.
After a clean end from the other side it first gives the server up to 5 seconds to read the remaining messages.

`group.tunnel()` resolves when the other device accepted. That does not prove that its server runs: if `serve` fails, the transport reports an error. It rejects with:

| Error | Reason | Category | Meaning |
| --- | --- | --- | --- |
| `TunnelRefusedError` | `TUNNEL_REFUSED` | `KM04` | `accept` of the other device refused |
| `TunnelRefusedError` | `TUNNEL_BUSY` | `KM07` | The sessions or `accept` calls of the other device are at a limit. Try again later |
| `TunnelRefusedError` | `TUNNEL_UNSUPPORTED` | `KM11` | The other device does not serve this protocol |
| `TunnelTimeoutError` | `TUNNEL_TIMEOUT` | `KM08` | No answer within 10 seconds, or no session within 30 seconds. `cause` has the last error of the hub |
| `TunnelMemberError` | `MEMBER_UNKNOWN` | `KM05` | `memberDID` is not another current member |
| `TunnelClosedError` | `TUNNEL_PEER_REMOVED` | `KM06` | The other device was removed or replaced while the tunnel opened |
| Hub refusal | `TOPIC_DENIED`, `AUTHORIZATION_DENIED` (`HubErrors`) | `KM04` | The hub does not allow this device to use the topic |
| Hub refusal | `RETENTION_EXCEEDED` (`HubErrors`) | `KM02` | The hub does not keep messages as long as asked |
| `NoHubError` | `HUB_REQUIRED` | `KM11` | The group has no hub |
| Unknown name | `TUNNEL_PROTOCOL_UNKNOWN` | `KM02` | `tunnels` does not name the protocol |
| The reason of `signal` | | | The call was aborted. An abort after the call resolved ends the session |

Match a hub refusal by its reason with `HubErrors` from `@kumiai/hub-protocol`: an error that the hub sent is a `RequestError`, not one of the hub error classes.
When the group moves, rejoins, stops or is forgotten, a call that is still opening rejects like a new call, for example with `HUB_CHANGING` or `GROUP_REJOINING`. No session was open, so it is safe to call again.

A session ends cleanly when either side disposes of its transport. Messages sent before are still delivered, and the readable side of the other device ends after them.
A resolved write means that the hub took the message, and a resolved `dispose()` that this side is done. Neither proves that the other side read the messages: let it answer when you need to know.
If the hub does not take the end within 5 seconds, `dispose()` still resolves, and the other side reports an error later.

Every other end is reported to reads and writes. They reject with the original error when the hub refused a topic or a message, when your `signal` was aborted, or when `serve` failed on this side.
A message that is not a JSON value ends the session with `TUNNEL_VALUE_INVALID` (`KM02`).
Otherwise they reject with a `TunnelClosedError`. `detail` is a short name of its reason:

| Reason | `detail` | Category | Meaning |
| --- | --- | --- | --- |
| `TUNNEL_ENDED` | `ended` | `KM10` | The session is over, and this message was not sent |
| `TUNNEL_IDLE` | `idle` | `KM09` | No message for `idleTimeoutMs`, or no sign of life from the other side while this one was sending |
| `TUNNEL_EXPIRED` | `expired` | `KM09` | The session is 24 hours old |
| `TUNNEL_PEER_REMOVED` | `removed` | `KM06` | The other device left the group, was replaced or changed its keys |
| `TUNNEL_PEER_LAPSED` | `lapsed` | `KM04` | The credentials of the other device are no longer valid, or could not be checked. `cause` has the error of a failed check |
| `TUNNEL_ACCESS_REVOKED` | `refused` | `KM04` | `refreshTunnels()` ended it |
| `TUNNEL_FRAME_MISSING` | `missing` | `KM09` | Messages were lost |
| `TUNNEL_FRAME_INVALID` | `invalid` | `KM09` | A message cannot be read |
| `TUNNEL_OVERFLOW` | `overflow` | `KM09` | The app did not read the messages fast enough |
| `TUNNEL_PEER_FAILED` | `peer` | `KM09` | The other side ended with an error, or did not get ready |
| `TUNNEL_HUB_LOST` | `hub` | `KM09` | The group moved to another hub, or the hub did not take the last messages in time |
| `TUNNEL_STOPPED` | `stopped` | `KM10` | The group stopped. `cause` has its error |

An `@enkaku` client wraps this error in its own, so look at `cause`. A request can have run on the other side although its session ended with an error.
A commit that keeps both devices does not disturb a session.
One case differs: when the reply of the hub or of the storage to a commit was lost, the device finishes that commit later and cannot tell which members it changed.
It then ends its sessions with `TUNNEL_PEER_REMOVED`, and you can open new tunnels.
A removed device loses its sessions when this device applies the commit. A hub that holds the commit back can delay that, so a session can go on for up to 24 hours, and the removed device can open new ones until then.
Credentials that lapse without a commit are noticed within about a minute.

`idleTimeoutMs` is 30,000 by default and can be from 1,000 to 86,400,000. Set the same value on both sides, longer than the slowest answer: a request that takes longer ends its session.

| Limit | Value |
| --- | --- |
| Outgoing tunnels of a device that are being opened | 8, more wait |
| Incoming sessions for each member and protocol | 4 |
| Running `accept` calls | 4 for each member and protocol, 8 for each member, 64 for the device |
| New openings from one member | 5 at once, then 1 each second |
| New openings of a device | 32 at once, then 3 each second |
| Answers that a device repeats | 2 at once, then 2 each second |
| Unread messages of a session | 1,024 and 4 MiB |

One message has to fit into one hub message. The device does not split it.
The limits for members and devices cover all groups of the device together. An opening above a rate is dropped without an answer. The other device sends it again every 2 seconds, so many openings at once take longer.
A place for an incoming session is free again when `dispose()` of its server has settled. When the places are full, a new opening takes the place of an older one from before the last commit that never got ready.

Shutting down, forgetting, rejoining, moving and restarting a group end its tunnels and then wait for running `accept` and `dispose()` calls without a limit.
Therefore a callback of a tunnel must not wait for `setHub`, `forget` or `dispose` of its own group, or for `retryHubs()`. Stop on `signal` in `accept`.

**The hub** sees who talks to whom, when and how much, but not the protocol or the content. The epoch number of the group is readable in each opening and answer, and new topics appear right after a commit, so the hub can usually tell which group a tunnel belongs to. It can also tell openings, acceptances and refusals apart by their size.
Tunnels use unbound mailbox topics, also in anchored groups, so the hub needs an `authorize` hook that allows them:

```ts
createHub({
  ...params,
  authorize: (request) => {
    if (request.action === 'publish') return request.retain === 'mailbox'
    return request.action !== 'topic/fetch'
  },
})
```

This lets every authenticated identity use mailbox topics, within the hub's rate limits. The members decide who may open a tunnel, not the hub.
Unanchored groups also need `topic/fetch` and `publish` with `log`, as described under "Hubs".
Topics that could not be released within 2 seconds at a shutdown, or before a crash, stay subscribed on the hub until it removes them.

## Presence

Give `createDevice` a `presence` profile, or call `device.setPresence(profile)` to enable announcements and live answers.
A profile contains `label`, `availability` (`always-on`, `interactive`, or `mobile`), and `capabilities`.
Each capability names a `protocol`, a non-negative integer `version`, and `transports` (strings or `null`).
The stored profile survives restarts. Call `device.setPresence(null)` to turn it off.

`group.members.list()` returns stored announcements of current members, excluding this device.
`group.members.query({ protocols, timeoutMs, signal })` asks members who answers now.
The default deadline is five seconds, with a maximum of thirty seconds, including startup. Storing the answers can add up to one second.
Members that have not caught up with the group's latest commit do not answer. Right after a join, an invite or a removal, repeat the query if members are missing.
Omitting `protocols` matches all profiles. An empty list matches nobody.
Local groups return no query answers and do not announce.

An announcement is a claim by its sender. It never grants access or proves support for a capability.
Turning presence off sends no update. Others keep the last announcement until the member leaves or announces again.
A device with presence off declines queries without sending its profile.
Listen to `presenceChanged` for stored changes. A `null` profile means the member left.

Announcements coalesce for fifty milliseconds and wait for an active connection with room in the durable outbox.
Reconnects repeat them only after an hour, or when an announcement is owed. A failed one is tried again after a minute.
