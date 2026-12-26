# @kumiai/device

## 0.14.0

### Minor Changes

- Upgrade hubs and all peers together with the matching Enkaku and Kokuin releases.

  ### Hub protocol and server

  In `@kumiai/hub-protocol`, local hub error classes now use `KM` category codes in `.code`. The old `HUB_` names lose their prefix and move to `.reason`. Remote refusals arrive as Enkaku `RequestError` instances with the category in `.code` and the exact reason in `data.reason`.

  Replace `HUB_ERROR_CODES`, `HubErrorCode`, `hubErrorCodeOf`, `hubErrorFromCode` and `HubErrorFromCodeParams` with `HubErrors`, `HubErrorReason` and `getHubErrorReason`. Pass a reason to `hubRetryKind`. For example, `HubErrors.isDirect(error, 'HEAD_MISMATCH')` identifies a publish that needs rebuilding.

  When `@kumiai/hub-server` refuses permission to publish, it now returns `KM04 AUTHORIZATION_DENIED` instead of `EK02`. If a host hook or store throws a public hub error, the caller now sees its message. Keep private details in the cause.

  ### Hub client, chain and tunnel

  `@kumiai/hub-client` exports `HubClientErrors` and `isHubReply(error)`, which is true for a request error that is not a connection or HTTP failure. A request timeout also returns true. Failures to open a connection carry `HUB_UNREACHABLE`, `HUB_OPEN_TIMEOUT` or `HUB_CONNECTION_REPLACED`, all `KM08`: the waiting request was not sent. A request that was sent before its connection was replaced fails with `KM09 HUB_REQUEST_INTERRUPTED`. Replace `rateLimitCode(error)` with the boolean `isRateLimited(error)`. It matches `RATE_LIMITED` and returns false for `EK01`.

  `isAccessDenied` no longer matches `FORBIDDEN` or `UNAUTHORIZED`. It matches `ACCESS_DENIED`, `TOKEN_EXPIRED` and `AUTHORIZATION_DENIED`. It also matches `REPLY_IDENTITY_MISMATCH` on a local `ServerAuthenticationError`.

  `@kumiai/hub-chain` exports `HubChainErrors` and `@kumiai/hub-tunnel` exports `TunnelErrors`. `RetiredFrameError` carries `KM02 FRAME_RETIRED`.

  ### RPC

  `@kumiai/rpc` exports `PeerErrors`. Peer retries count a closed connection as unanswered. When a session closes, pending directed client requests now reject with a `ConnectionError` (`EK09 CONNECTION_LOST`) instead of the string `'TransportDisposed'`.

  Both `@kumiai/rpc` and `@kumiai/hub-client` now treat an HTTP failure from a proxy as no answer. With `verifyReply`, the client receives `EK09 HTTP_OUTCOME_UNKNOWN`. Commit replay retries the same publish ID after an HTTP failure or a request timeout without waiting for a reconnect.

  `SendNotAdmissibleError.reason` now identifies the coded error. Read the previous value from `.detail`.

  `LogClosedError` carries `KM06 LOG_CLOSED`. `leaveLog()` rejects with `KM02 LOG_NOT_CLOSED` while the log is open.

  `CommitDeadlineError` carries `KM08 COMMIT_DEADLINE`. `HubActivationError` carries `KM01 HUB_ACTIVATION_FAILED`, or `KM06 HUB_ACTIVATION_INTERRUPTED` when its connection changed. When its cause shows that the registration may have reached the hub, it carries `KM09 HUB_ACTIVATION_OUTCOME_UNKNOWN`. When the cause is unavailable, it carries `KM08 HUB_ACTIVATION_UNAVAILABLE`. It keeps `.phase` and `.cause`, but registries no longer match the code of its cause.

  `peer.commit()` rejects with `KM09 COMMIT_OUTCOME_UNKNOWN` instead of a `KM08` error while its journal entry can still be replayed. `peer.recover()` rejects with `KM09 RECOVERY_INTERRUPTED` once a recovery that can still take effect exists. The original error is in `cause`.

  ### Device

  `@kumiai/device` exports `DeviceErrors`. Every error it throws has a `KM` code and a reason, and existing classes keep their names and messages.

  - `HubUnavailableError` is `KM08 HUB_UNAVAILABLE` when the call was not made and `KM09 COMMIT_OUTCOME_UNKNOWN` when a commit was already sent.
  - A commit that fails with an unavailable error while its journal entry is open now rejects with `KM09 COMMIT_OUTCOME_UNKNOWN`, and an interrupted `group.recover()` with `KM09 RECOVERY_INTERRUPTED`. Both are in `PeerErrors` from `@kumiai/rpc`, with the original error in `cause`.
  - A call made during a rejoin is `KM08 GROUP_REJOINING`. A call that the rejoin cut off is `KM09 GROUP_REJOIN_INTERRUPTED`.
  - A call on a group that the device was removed from is `KM02 GROUP_NOT_ACTIVE`. A call that the removal stopped is `KM10 GROUP_REMOVED`.
  - `HubChangingError` is `KM08 HUB_CHANGING` for a refused call and `KM09 HUB_CHANGE_INTERRUPTED` for a call that a hub change cut off.
  - `GroupForgottenError` is `KM05 GROUP_FORGOTTEN`, or `KM10 GROUP_FORGET_INTERRUPTED` for a call that `forget()` stopped.
  - A failed settlement hook is `KM01 SETTLEMENT_HOOK_FAILED`. Read the code of the hook's own error from `cause`.
  - Shutdown failures are a `ShutdownError` (`KM01 SHUTDOWN_FAILED`) instead of an `AggregateError`. Read every failure from `errors`, which is one flat list.

  Settlement no longer retries an error because its text contains `connection` or `transport`. A storage adapter must throw an `08` error when a lost connection means the operation did not run, and an `09` error when it may have run. Settlement retries both. A plain error is not retried, and neither is a `TypeError` that does not come from a network call: the group fails instead. `fetchHubInfo` now rejects with `KM08 HUB_UNREACHABLE` when its request fails, with the original error in `cause`. A failure of storage or of the hub no longer makes the device report an owed ledger entry as lost, and an owed entry that is replayed after a restart is reported only once while its receipt is stored. An attempt to commit an owed entry again no longer adds a second receipt for it. When three settlement passes in a row end at the commit deadline, `group.health().blocked.error` is `KM08 SETTLEMENT_STALLED` and the device logs an error, while it keeps trying. A `hubChanged` listener can now send and commit at once: the event fires when the group has started again, also when only `retryHubs()` starts it. A command whose rebuild cannot read storage rejects with that `08` error instead of `COMMIT_LOST`. After any error at a transaction commit, the device reads the group state from storage again. This fixes groups that stayed one epoch behind, and commits that were applied twice, when the connection was lost while the database applied the transaction. Custom hub registries must pass on the coded errors of `@kumiai/hub-client`.

  ### MLS

  `@kumiai/mls` exports `MLSErrors`. The following errors now carry a `KM` category in `.code` and the old code in `.reason`.

  - `GroupStateMismatchError` and `StandaloneProposalRefusedError`
  - `UnsupportedStateVersionError` and `UnsupportedCredentialError`
  - `UnsupportedEngineError` and `UnsupportedCiphersuiteError`

  `ControllerHeadUnavailableError.reason` changes from `'controller-head-unavailable'` to `'CONTROLLER_HEAD_UNAVAILABLE'`.

  For `CommitRejectedError`, `LeafBindingError`, `LeafLapsedError` and `RevokeProofError`, read the previous `.reason` value from `.detail`. The new `.reason` identifies the coded error. Use the new `isCommitRejectionReason` export to validate commit rejection details.

  ### MLS RPC and hub

  `@kumiai/mls-rpc` exports `GroupStateErrors`. On `MissingGroupMLSStateError`, `.code` now holds a `KM` category and `.reason` holds the old code. The check `error.code === 'GROUP_MLS_STATE_MISSING'` still compiles but never matches. Use `GroupStateErrors.isDirect(error, 'GROUP_MLS_STATE_MISSING')` instead. A replacement that its precondition refuses now fails with `GROUP_STATE_PRECONDITION_REFUSED` instead of a plain error with the same message.

  `GroupHandleRegistry` has a new `reload(groupID)`. Call it after a transaction that wrote the group state rejects at its commit, because the write may have been applied. It returns `{ dropped }` at once. The promise resolves when reads take the state from storage. It waits for running receives, for an open transaction of the group, and for received frames to be saved. It rejects if those frames cannot be saved with an error that is neither `08` nor `09`. `@kumiai/device` then fails the group with that error.

  The registry now allocates one sender generation per encryption. This changes the API:

  - `GroupHandleRegistry.encrypt({ groupID, plaintext, aad })` replaces `withSenderHandle`. Call it once for each message.
  - `HandleAccess` requires `encrypt(params)`. A custom access over a registry calls `registry.encrypt`.
  - Handles that the registry passes to callbacks, guards, preconditions and hooks cannot encrypt. `encrypt` rejects with `ENCRYPTION_RESTRICTED` of `MLSErrors`. This includes clones, groups built from such a handle by a commit, and handles passed to `seed` or `replaceHandle`.
  - `withHandle`, `withHandleReplacing` and `withHandleReplacingInTransaction` refuse a callback that moves the sender generation, before its state is saved.
  - `GroupHandle.restrictEncryption(permit)` in `@kumiai/mls` lets the owner of a handle reserve encryption for itself. `encrypt` then needs the same `permit`.
  - `withReceiveHandle` passes a `ReceiveHandle`, which cannot encrypt or be cloned. Its callback runs again if the cached state was replaced meanwhile, and can return `{ finish }` for work that must happen once.
  - `MLSEncryptorRegistry` requires `encrypt` instead of `withSenderHandle`.

  A send whose cached epoch is not the stored one now rejects with `GROUP_STATE_STALE` instead of a plain error, or with `GROUP_MLS_STATE_MISSING` if the group is deleted. `reload(groupID)` recovers the first, also when the cached state came from a transaction that rolled back.

  Instances of `GroupHandleConflictError` now have `.name` set to `'GroupHandleConflictError'` instead of `'Error'`.

  In `@kumiai/mls-hub`, `HubRetryableError` and `HubRefusedError` lose their `code` property. Read the original hub error from `cause`.

  ### Conformance suites

  `@kumiai/hub-conformance` now checks the exact reason. For public reasons it also requires the public marker on local errors. `@kumiai/rpc-conformance` now requires the reason `FRAME_EPOCH_MISMATCH` for frame epoch errors.

  `testGroupStateStoreConformance` and `testGroupStateScopesConformance` now test that racing sender reservations grant a range once, that a reservation stays when an open transaction rolls back, and that a save keeps a reservation made after its read. `@kumiai/device-conformance` runs these tests too. An adapter that passed before can fail them. The `@kumiai/mls-rpc` README lists the rules for a `GroupStateStore`.

- Follow hubs across network addresses, preferring the last verified working address.
  Keep identity refresh and store verification on the refused address, and isolate each registry opening to one lease.
  Extend the storage port and its conformance suite with independent durable address hints.

  Add bounded networkChanged() checks, shared registry health checks, and generation-based lookup invalidation.
  Add stable hubAliasURL() names and refuse unmapped .invalid addresses before requests.

- Add ledger, removal and custom commits with transactional admission, own adoption, durable loss receipts and journal replay.

  Carry controller chains through own commits and journal replay, and persist verified remote chains through transactional state hooks.
  Open Welcomes before join transactions and recheck concurrent consumption, cancellation and expiry before installation.

- Create groups that are managed by their creator with `createGroup({ anchored: false, creatorManaged: true })`. Only the creator invites, changes roles and changes the hub. A manager removes a member for good with `remove(did, { permanent: true })`, and `snapshot().removedDIDs` lists the devices removed that way. A device that may have missed a commit refuses commands with `GROUP_STATE_UNPROVEN` and recovers first. A device that a recovery moves to another place in the group no longer treats itself as removed. The `AppOutbox` conformance suite now checks that a commit cursor keeps its `unproven` mark.

- Compose local and hub groups with transactional lifecycle hooks, initial ledger entries, protocol surfaces and durable delivery. Restore saved sources offline, retry first contact automatically, and rebuild peers after terminal hub failures.

- Let `group.setHub({ hub })` move an unanchored group with members from one hub to another. An admin commits a signed entry, and every member follows by itself.
  A rejoin now takes the hub from the invite.
  A device now closes its connection to a hub address when no group uses it any more.

  Every member needs this release before the first move.

  `setHub` rejects with `KM09 HUB_MOVE_PENDING` when a committed move is not finished, and with `KM08 HUB_MOVE_ACTIVE` when an earlier move is still under way. Both are a `HubMovePendingError`. A storage read that fails after the commit also gives `HUB_MOVE_PENDING`, never the category of the read. `hubChanged` fires once per completed switch, also when storage confirms it only later or when only `retryHubs()` starts the group again. A device that is not an admin gets `KM04 HUB_CHANGE_DENIED`. Other calls get `KM08 HUB_CHANGING` when they are refused during a move, and `KM09 HUB_CHANGE_INTERRUPTED` or `KM09 HUB_CALL_INTERRUPTED` when the move cuts them off.

  Breaking for typed test doubles: `GroupHealth` has a new `move` field, and `HubChange` in the group record is now `{ hubURL, hubStoreID, serverDID, readOwed }`.

- Add signed manual join requests and invites, atomic joining, and offline startup pinned to the inviter's saved hub store.
  Keep messaging available while commit replay and receipt settlement retry, and settle recovery work without reissuing lost membership changes.

- Support rejoining through a newer invite while retaining group and protocol objects. Drain the old peer before installing a new membership.

  List removed groups with their status. Add transactional forgetting, including failed groups, with a forgotten hook and retained anchor tombstones.

  Bound commit settlement waits to 30 seconds, retain controller chains when reissuing ledger receipts, and preserve commit errors when cleanup fails.

- Add persistent device presence profiles, retained announcements, and member listing and live queries.

- Add opt-in private HTTP hub addresses and per-device address mapping while preserving stored URLs and refusing unverified identity changes.

- Recover groups automatically after lost decrypt state and expose recovery and activation health.
  Peers report an accepted hub proof through the new optional `onActivated({ epoch })` callback, and `peer.isActivated()` tells whether they may publish now.
  Typed `GroupPeer` doubles must add `isActivated()`.
  Keep owed ledger entries and unsent messages across recovery, and cancel recovery when the group stops.

- The hub registry accepts `authenticatedHub`, which anchored groups need. Leases on one hub must use the same form. A connection that does not close holds up the next one for at most five seconds. `fetchHubInfo` refuses an HTTPS lookup that ends on another scheme.

- Add `group.setHub({ hub })`, which moves an unanchored group from the local log to a hub, and the `hubChanged` event.
  Unsent messages, owed ledger entries and messages waiting for a handler are kept.

- Add `@kumiai/device` with the device storage port, a shared hub registry, hub identity checks and a local log for groups with no hub, and `@kumiai/device-conformance` with the suite every storage implementation must pass.

- Open direct encrypted sessions between two members of a group that carry any `@enkaku` protocol. `createDevice({ tunnels })` names the protocols, with `serve` and an optional `accept` for incoming tunnels. `group.tunnel({ protocol, memberDID, signal })` returns a transport for an `@enkaku/client`. `device.refreshTunnels()` asks `accept` again and ends sessions that are no longer allowed. A tunnel needs a group with a hub, and the hub's `authorize` hook has to allow unbound mailbox topics, also for anchored groups. Tunnel errors have reasons in `DeviceErrors`, and `TunnelClosedError` and `TunnelRefusedError` also have a short `detail`.

- Add a random `salt` to the genesis anchor of groups created without hub keys, so that the group ID and creator are no longer enough to compute the recovery secret and the commit and rendezvous topics.
  These new groups derive different topics than a group with the same ID and creator would have before. Existing groups and groups with hub keys keep theirs.
  `createGroup`, `buildCurrentGroupAnchorExtension` and `createHubAnchoredGroup` take an optional `runtime` as their source of random bytes.
  Every member of a new salted group needs a release that preserves the salt when decoding the anchor.

  A caller that supplies its own anchor extension without hub keys must put unpredictable bytes in it. `createGroup` does not add a salt to a supplied anchor.

### Patch Changes

- Report an owed ledger entry as lost at most once. An entry reported by `commitLost` is not reported or committed again after a restart, also when a storage write fails in between.

  `retryHubs()` now runs once more when it is called during another retry and a group failed that this retry has not tried. Other calls join the running retry, and two retries never overlap. One retry tries each group at most once, and it waits up to 5 seconds for the restarted groups to start or fail again. A `groupFailed` listener can therefore always call it, and every call ends.

  If a group cannot restart after a rejoin, it is now listed in `failedGroups()`, and `retryHubs()` starts it and sends its `hubChanged`. `join` resolves when the rejoin itself worked.

  If a group cannot restart after a failed `forget`, it is also listed in `failedGroups()`, and `retryHubs()` starts it.

- The hub registry replaces a connection that ended for good, and waits for an old connection to close before opening a new one. A hub's relay must be on its own origin. The local log's `receive` honours `topicID`. The conformance suite covers hub DID rotation, group listing, separate local logs, and expiry of used joins.

- Use `@sozai/*` packages for timeouts, queues, retry delays, address parsing and byte comparison. The controller signer suite now refuses a key that is only the start of the expected one.

- The conformance suite accepts a storage that makes a second writer wait for a row lock, as well as one that finds the conflict at commit. `detachSource` must refuse a group with no source, and no longer has to conflict with another write to the group record.

- Add authenticated address candidates and coalesced connection replacement while preserving subscriptions, receive iterators and pending acknowledgements.
  Forward reconnect through shared device hub leases.
  For every adapter, a hanging close no longer blocks a new connection, `dispose()` waits for it at most five seconds, and `retryNow()` during the first opening keeps a connection that succeeds and skips the backoff after one that fails.
  Bound discovery and host-triggered openings, cancel superseded dials, and close replaced clients without blocking recovery.
  Preserve authenticated store and access failures across candidate rounds, report mixed identity failures accurately, and adapt candidate timeouts.

- `authenticatedHub` accepts `resolveHubDID(signal)`, called before each connection, for a hub whose DID is not known yet, and `crypto` for the client it builds. `getHubDID` may return `undefined`. The hub registry passes the lookup through the newest live lease.

- Groups without a controller can record which hub they use in a `kumiai.hub` ledger entry, signed by an admin. `GroupHandle.hub` returns the last valid one. New exports: `HUB_ENTRY_TYPE`, `HubValue`, `isHubValue` and `FoldControlResult`.

  Members on a release without this type refuse a commit that contains it, so update every member of a group before recording its hub.

  `foldEnvelope` now requires `baseHub` and returns `hub`, and `foldControl` returns `hub` next to the roster and registry. `ControlSnapshot` in `@kumiai/mls-rpc`, and `GroupSnapshot` in `@kumiai/device` with it, gain `hub`: code that builds one must supply it, `null` when there is none.

- Send an owed presence announcement after a short gap in the group's activation, instead of waiting for the next reconnect or membership change. A presence query that meets such a gap waits up to one second for it to end.

- `onAccessDenied` receives `{ refusedDID }`, the hub DID the refused connection was made with, when the adapter uses `authenticatedHub`. The hub registry passes it on, so a lease can handle a denial of a connection that another lease opened.

- Updated dependencies:
  - @kumiai/hub-client@0.14.0
  - @kumiai/hub-protocol@0.14.0
  - @kumiai/hub-tunnel@0.14.0
  - @kumiai/mls@0.14.0
  - @kumiai/mls-rpc@0.14.0
  - @kumiai/rpc@0.14.0
