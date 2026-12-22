# @kumiai/device

The parts a group messaging device is built on, for one identity: a storage port the app implements, shared hub
connections, hub identity checks and a local log for groups with no hub. `createDevice`, which composes them, is not in
this package yet.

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
| `clearMembership(tx, groupID)` | Empties every group store and deletes the group's announcements. Keeps the group record, joins and MLS state |
| `detachSource(tx, groupID)` | Clears what belongs to the old log. Keeps the owed intent, commit journal, anchor, messages waiting to be sent, and messages waiting to be handled |

`clearMembership` and `detachSource` refuse the base scope. `detachSource` refuses a group whose record has no source.

**When a write counts.** A refused write returns `false`. A write that returned `true` counts only once `withTransaction`
resolves: a database may find a conflict as late as the commit, and must then undo the whole transaction. Making the second
writer wait for a row lock, and then refusing it, is equally correct.

`pendingFrames` must share its data with `GroupStateStore.saveOpened`, which writes the group state and a frame together.

**Detached frames.** `detachSource` reads the old source from the group record. Each waiting frame keeps its order, and
gets the position `!detached:` followed by the JSON of `[source, position]`, and a segment below zero. The peer handles
lower segments first, so these frames stay ahead of the new log. A second change moves them further down and keeps their
position. `listDetached()` returns the original source and position.

In a group record, `source` is the log in use, `designatedHubURL` the hub chosen for the group, and `hubStoreID` the
permanent store of an anchored group. The device keeps them consistent. An adapter only stores them.

The device writes commit receipts into the group record from the journal outcome. An adapter only stores them.

Run `@kumiai/device-conformance` against every implementation.

## Hubs

`createHubRegistry()` lends one reconnecting connection per DID and hub URL. A hub keeps one receive connection per DID,
so devices that share a DID must share a registry. Disposing the last lease closes the connection. A released lease
refuses every call, and is never used to connect again. Connection settings come from the first lease.
Anchored groups need a lease acquired with `authenticatedHub`. Leases on one hub must use the same form.
A released lease leaves its topics subscribed on the hub, allowing the device to receive while away.

`createHubIdentityResolver` finds and remembers a hub's server DID. A changed DID is checked against the expected store ID when the caller has one.
Without one, a fresh HTTPS lookup is trusted. The relay must use the dialled origin.
`readStoreID` receives the stored hub URL, so its connection must go through `dialURL`.
`discoverHubSource` reads the log source from an authenticated connection.

Hub URLs require HTTPS, except on loopback addresses. `createHubAddresses({ allowPrivateHTTP: true })` also allows HTTP on
private IPv4 and IPv6 networks, link-local addresses and `.local` names. Public HTTP addresses remain refused. A `.local`
name is accepted by its spelling: the network decides which address it leads to.
Pass the same `addresses` to `createHubRegistry`, `createHubIdentityResolver` and `discoverHubSource`.
`canonicalHubURL` keeps the default strict rules.

`resolveHubURL` maps a stored hub URL to the address this device dials, synchronously or asynchronously.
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
invite or pairing as `hint`, so that no such lookup is needed.
Message contents stay encrypted.

## Local log

`createLocalLogHub({ store })` is a `LogHub` over the storage's `localLog`, for a group with no hub. It does not support
chains, so it cannot hold an anchored group. It may keep messages without a limit: its only reader
is this device, and trimming could drop a commit it has not read.
