# B2 Kubun adoption: mutex, frame codec, admin roster

Kubun deletes `plugin-p2p/src/util/mutex.ts`, `groups/mls-codec.ts` and `groups/admin-roster.ts`
and imports their replacements from `@sozai/async` and `@kumiai/mls`. The kumiai side shipped in the
`feat/b2-small-extractions` PR, ported from Kubun `fc579e32`. B2 is done only when this Kubun PR
merges.

## Kubun adoption brief (executed by the Kubun session)

**Require** `@sozai/async` `^0.4.6` (it has `createMutex`) and `@kumiai/mls` `^0.13.N`, where N is
the first published 0.13.x containing B2. Confirm with `pnpm view @kumiai/mls version`.

**Step 0: freeze check.** Diff the three files against `fc579e32`. Any later change must be ported
to kumiai or sozai first, or the deletion loses behaviour.

Line numbers below are at `fc579e32`, under `packages/plugin-p2p/`.

### 1. `util/mutex.ts` becomes `@sozai/async` `createMutex`

API: `createMutex(): Mutex`, `run(fn, { signal? })`. No `acquire()` (Kubun never calls it), no
injected scheduler, no `acquireTimeoutMs`/`acquireTimeoutError`. The signal bounds the wait only:
aborted before the turn, `run` rejects with `signal.reason` and `fn` never runs, and the slot passes
on; once `fn` starts, the signal is ignored.

`src/groups/group-handle-registry.ts`:
- `:28-33` import: replace with `import { createMutex, type Mutex } from '@sozai/async'`. Drop
  `MutexRunOptions` and `MutexTimeoutScheduler`.
- `:2414` `createMutex(this.#scheduleMutexTimeout)` becomes `createMutex()`.
- `:1842-1856` `#acquireOptions(groupID)` becomes a per-call timeout signal. Build an
  `AbortController`, arm a timer for `#mutexTimeoutMs` that calls
  `controller.abort(new Error('Group … handle is locked: …'))` with the same message, and clear the
  timer when `run` settles. Unlike the old mutex, nothing cancels the timer when `fn` starts.
  A timer not yet cleared still fires after `fn` started, so move the `logger.error('group handle lock
  not acquired', …)` call out of the timer. Log only when `run` rejects with that same error
  object. A small `#runLocked(groupID, entry, fn)` helper keeps the 12 call sites short.
- Call sites passing `this.#acquireOptions(groupID)`: `:560/575`, `:653/665`, `:1048-1050`,
  `:1466/1583`, `:1635/1639`, `:1712/1732`, `:1800/1825`, `:2195/2232`, `:2328/2366`,
  `:2483/2498`, `:2502/2515`, `:2537/2552`.
- Test hook `scheduleMutexTimeout` (`:112` param, `:399` field, `:430` assignment) used to inject
  the mutex timer. It becomes the scheduler for that abort timer only, so tests still drive the
  deadline: `abort` is caller-owned, never inside the mutex. Callers to keep working:
  `test/support/durable-open-registry-suite.ts:90,113`,
  `test/receive-drain-intent-race.postgres.test.ts:62`. `mutexTimeoutMs` users unchanged:
  `test/runtime-clock-groups.test.ts:64`, `test/support/durable-open-registry-suite.ts:84,103,110,172,1139`,
  `test/group-mutex-db-deadlock.test.ts:67,79`.

**Microtask timing, check this.** `@sozai/async` starts the next `fn` two microtasks after the
previous holder settles (the holder's promise settles, then the tail, then the next `fn`). That is
the same as kumiai's old mutex and, by its code, Kubun's own (`tail = next.catch(…)`). But the
comment at `util/mutex.ts:38-41` claims `fn` "stays one microtask off the previous holder". Check
whether any Kubun test or ordering argument relies on one hop. With a signal, the caller's promise
settles one hop after `fn`'s result (it goes through a deferred), as Kubun's old timeout wrapper
did. Without one, `run` returns the chain promise itself.

### 2. `groups/mls-codec.ts`: `mlsEncryptFramed` becomes `handle.encrypt`, `mlsDecryptFramed` becomes `decryptFramed`

`mlsEncryptFramed(handle, plaintext, aad)` → `handle.encrypt({ plaintext, aad })`.
`mlsDecryptFramed(handle, framed, expectedAAD)` → `decryptFramed(handle, { message: framed,
expectedAAD })` from `@kumiai/mls`. Same error text on an unnamed sender.

- `src/groups/group-crypto.ts:23` import; `:182` encrypt; `:227` decrypt.
- `src/groups/mls-encryptor.ts:16` import; `:107` encrypt.
- `test/durable-delivery-e2e.test.ts:33` import; `:333` encrypt.
- `test/ratchet-persistence.bench.test.ts:18` import; `:135`, `:138` encrypt; `:143`, `:146`
  decrypt.
- `test/group-crypto.test.ts:32` import; `:1975-2000` (`mlsDecryptFramed sender bridge`) fakes a
  handle with `as unknown as GroupHandle`. Delete it. kumiai's `packages/mls/test/frame.test.ts`
  covers the named-sender path with real handles. The unnamed-sender throw is not covered there:
  a real group refuses a leaf without a parsable credential.
- Module spies: `test/support/broadcast-frame-capture.ts:7,12-14` and
  `test/peer-sync-presence-triggers.test.ts:32,153-155` spy on `mlsCodec.mlsEncryptFramed`.
  With the module gone, spy on `GroupHandle.prototype.encrypt` (public class method from
  `@kumiai/mls`) and keep the same capture: plaintext from `{ plaintext }`, `handle` from `this`.

### 3. `groups/admin-roster.ts` → `@kumiai/mls`

Renames: `ADMIN_ROLE_ENTRY_TYPE` → `ROLE_ENTRY_TYPE`, `AdminRoleValue` → `RoleValue` (not ported
as aliases). `AdminRosterState`, `selectRoleEntries`, `PositionedFoldInput` import from
`@kumiai/mls`. `foldAdminRoster(entries, anchor, groupID, through)` becomes
`foldAdminRoster({ entries, anchor, groupID, throughPosition: through })`.

`PositionedFoldInput` is also defined in `src/groups/ledger.ts:30` and re-exported at
`src/index.ts:278`. Delete the local type and import it from `@kumiai/mls` (same shape).

Source:
- `src/index.ts:179-184` re-exports `ADMIN_ROLE_ENTRY_TYPE`, `AdminRoleValue`,
  `AdminRosterState`, `foldAdminRoster`. Re-export from `@kumiai/mls` under the new names, or keep
  the old public names as aliases only if a Kubun consumer needs them.
- `src/context/group.ts:33` import; `:757`, `:762`, `:1390`, `:1392`.
- `src/groups/manager.ts:39` import; `:1532`, `:1534`.
- `src/groups/ledger-ingest.ts:8` import; `:251`.
- `src/groups/circle-reducers.ts:4,7` imports; `:187`; `:202` `foldAdminRoster(adminEntries,
  anchor, groupID, position)` → object form.
- `src/groups/circle-projection.ts:5` import (`selectRoleEntries`), `:22`; calls `:200`, `:281`.

Tests calling `foldAdminRoster` / `selectRoleEntries`:
- `test/admin-roster.test.ts:5-10` imports; folds at `:89`, `:102`, `:121`, `:131`, `:145`, `:162`,
  `:163`, `:182-185`, `:208`; selects at `:250`, `:259`. Most of it is now kumiai's
  `packages/mls/test/roster.test.ts`. Keep only Kubun-specific cases and delete the rest.
- `test/set-member-role.test.ts:17-21`; `:317-318`.
- `test/ledger-ingest.test.ts:11-15`; `:159`, `:161`.
- `test/ledger-catchup-projections.test.ts:10-14`; `:165`.
- `test/ledger-catchup-apply.test.ts:14-18`; `:134`, `:203-204`.
- `test/ledger-catchup-trigger.test.ts:16`; `:266`.
- `test/cross-group-ledger-replay.test.ts:5,9`; `:49`, `:54`, `:59`, `:66`.
- `test/circle-member-propagation.test.ts:28`; `:321`.
- `test/support/ledger.ts:4,8`; `:215-216`.
- `test/circle-projection-fold.test.ts:5,26`; `:74`.

Rename-only importers (`ADMIN_ROLE_ENTRY_TYPE`, `AdminRoleValue`):
`test/leave-self-revoke.test.ts:22`, `test/projection-reconcile.test.ts:8`,
`test/group-owner.test.ts:7`, `test/recovery-lane.test.ts:6`,
`test/revoke-on-removal-gates.test.ts:23`, `test/group-handlers.test.ts:35`,
`test/commit-ingest-rejects-proposals.test.ts:8`, `test/remove-member-request.test.ts:19`,
`test/no-txn-across-lane.test.ts:15`, `test/commit-drive-housekeeping.test.ts:18`,
`test/group-commit-lane.test.ts:13`, `test/own-agents-authority.test.ts:26`,
`test/control-request-settle.test.ts:21`, `test/two-device-commit-lane.test.ts:13`,
`test/roster-role-projection.test.ts:6`, `test/group-graphql.test.ts:18`,
`test/ledger-entry-namespace.test.ts:4`, `test/recovery.test.ts:13`,
`test/commit-build-race.test.ts:8`, `test/admin-authority-moves-on-commit.test.ts:11`,
`test/revoke-on-removal-convergence.test.ts:23`, `test/group-membership-commit-lane.test.ts:18`,
`test/membership-events-on-commit.test.ts:15`, `test/support/member-role.ts:4`.

### Verify

- `util/mutex.ts`, `groups/mls-codec.ts` and `groups/admin-roster.ts` are deleted, and
  `grep -rn "util/mutex\|mls-codec\|admin-roster" packages/plugin-p2p` matches nothing.
- Kubun's own `plugin-p2p` `test:types` and `test:unit` pass, including
  `group-mutex-db-deadlock`, `receive-drain-intent-race.postgres` and the durable-open registry
  suite (timeout behaviour), and `admin-roster`/`circle-projection-fold` (positions).
- Update `docs/agents/plans/backlog/2026-11-07-plugin-p2p-kumiai-client-messaging-adoption.md:43-46`
  rows to done.
