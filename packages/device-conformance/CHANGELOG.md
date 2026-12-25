# @kumiai/device-conformance

## 0.14.0

### Minor Changes

- Let `group.setHub({ hub })` move an unanchored group with members from one hub to another. An admin commits a signed entry, and every member follows by itself.
  A rejoin now takes the hub from the invite.
  A device now closes its connection to a hub address when no group uses it any more.

  Every member needs this release before the first move.

  `setHub` rejects with `KM09 HUB_MOVE_PENDING` when a committed move is not finished, and with `KM08 HUB_MOVE_ACTIVE` when an earlier move is still under way. Both are a `HubMovePendingError`. A storage read that fails after the commit also gives `HUB_MOVE_PENDING`, never the category of the read. `hubChanged` fires once per completed switch, also when storage confirms it only later or when only `retryHubs()` starts the group again. A device that is not an admin gets `KM04 HUB_CHANGE_DENIED`. Other calls get `KM08 HUB_CHANGING` when they are refused during a move, and `KM09 HUB_CHANGE_INTERRUPTED` or `KM09 HUB_CALL_INTERRUPTED` when the move cuts them off.

  Breaking for typed test doubles: `GroupHealth` has a new `move` field, and `HubChange` in the group record is now `{ hubURL, hubStoreID, serverDID, readOwed }`.

- Add `@kumiai/device` with the device storage port, a shared hub registry, hub identity checks and a local log for groups with no hub, and `@kumiai/device-conformance` with the suite every storage implementation must pass.

### Patch Changes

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

- The hub registry accepts `authenticatedHub`, which anchored groups need. Leases on one hub must use the same form. A connection that does not close holds up the next one for at most five seconds. `fetchHubInfo` refuses an HTTPS lookup that ends on another scheme.

- The hub registry replaces a connection that ended for good, and waits for an old connection to close before opening a new one. A hub's relay must be on its own origin. The local log's `receive` honours `topicID`. The conformance suite covers hub DID rotation, group listing, separate local logs, and expiry of used joins.

- The conformance suite accepts a storage that makes a second writer wait for a row lock, as well as one that finds the conflict at commit. `detachSource` must refuse a group with no source, and no longer has to conflict with another write to the group record.

- Updated dependencies:
  - @kumiai/hub-protocol@0.14.0
  - @kumiai/rpc-conformance@0.14.0
