# B4c - Kubun registry adoption

Kubun replaces its registry, handle access and crypto fast path with `@kumiai/mls-rpc` in the linked Yosura development stack.
This follows B4a and B4b. The stack stays in development mode until 0.14.
All source references below use Kubun commit `4e711835`, read with `git -C /Users/paul/dev/yulsi/kubun show 4e711835:<path>`.
Source filenames abbreviate `packages/plugin-p2p/src/groups/`. Test filenames abbreviate `packages/plugin-p2p/test/`.

## Intent

Keep Kubun's host behaviour in adapters and a wrapper around `GroupHandleRegistry<StoreProvider>`.
Use the published package root exports. Preserve error identity, transaction ordering and commit-time publication.

## Design

Each port implementation runs over `KubunDB` and store-p2p.

| Port | Kubun implementation |
| --- | --- |
| `GroupStateScopes<StoreProvider>` | Set `base: db`. Delegate `isTransactionBound`, `withTransaction`, `onCommit` and `onRollback` to the supplied provider. |
| `store(scope)` | Return `createGroupStateStore({ store: await getP2PStore(scope), deviceID, now })`. |
| `GroupStateStore.saveOpened` | Map to `saveOpenedAppFrame`, including `frameID`, `topicID`, `protocol`, `segment`, `position`, `payload` and `senderDID`. Preserve atomic state and record writes. |
| `GroupStatePrecondition` | Close over `controllerHeads` and the recovery condition. Preserve the body in `group-handle-registry.ts:1894-1912`, including `ControllerHeadAuthorityUnavailableError`. |
| Crypto `beforeWrap` | Preserve the own-agents membership check from `group-crypto.ts`. When pending storage exists, reject an `ownAgents` group whose status is not `joined`. |
| Crypto `pending` | Supply `scope`, `list` over `listPendingAppFrames`, and `complete` over `completePendingAppFrame`. Map stored fields to pending frame records. |

| Hook | Kubun code it holds |
| --- | --- |
| `saveNeedsTransaction` | `(info.handle != null && info.epochAdvanced) || (scope.hasStore('graph') && (info.epochAdvanced || info.ledgerChanged))`. |
| `beforeSave` | Invalidate projections when `epochAdvanced || ledgerChanged`, retaining the graph-store guard. Then call `markGroupProjectionsDirty` with `${epoch}:${stateVersion}` when `epochAdvanced`. Then call `recordBindingEvidence` when `handle` is set. |
| `afterSave` | Call `setGroupKind` when `handle != null && epochAdvanced`. |
| `beforeSeedSave` | Call `recordBindingEvidence`. |
| `afterSeedSave` | Look up the kind, use `previous()` for displaced own-agents state, invalidate projections, then write the kind. |
| `beforeDelete` | Invalidate projections and retain `#retainAccessDefaultRevocations` for an `ownAgents` group. |

Hook source bodies are `group-handle-registry.ts:2362-2408`, `group-handle-registry.ts:2130-2156` and `group-handle-registry.ts:1951-1955`.

The wrapper holds the S-bucket behaviour:

| Surface | Retained responsibility |
| --- | --- |
| `backfillBindingEvidence` | Preserve `group-handle-registry.ts:2039-2063`. |
| `groupKind` | Preserve `group-handle-registry.ts:2065-2067`. |
| `invalidateGroupAccessDefaultProjections` | Rebuild `group-handle-registry.ts:2307-2352` using `readControlSnapshot`, followed after commit by `settled` and `refresh` before recomputation. |
| `ControlSnapshot.effectiveOwnAgents` | Keep the host field on Kubun's snapshot type. |
| Error exports | Re-export kumiai's error classes so existing `instanceof` checks retain identity. |
| Access refusal | Translate `'Group state precondition refused'` back to `'Recovery head condition refused'`. |
| Registry logger | Inject `getKubunLogger('plugin-p2p:group-handle-registry').with({ deviceID })`. The registry params have no `deviceID`. |

The following params-object signatures require call-site migration:

| API | Params |
| --- | --- |
| `readHandle` | `{ groupID, fn, scope? }` |
| `withHandle` | `{ groupID, fn, scope? }` |
| `withHandleReplacing` | `{ groupID, fn, scope? }` |
| `withHandleReplacingInTransaction` | `{ groupID, scope, fn, options? }`, with `fn` receiving `{ handle, scope, expected }` |
| `replaceHandle` | `{ groupID, handle, scope?, requireNewerEpoch?, precondition?, guard? }` |
| `deleteHandle` | `{ groupID, scope, expected?, authoritativeHandle? }` |
| `isPersistedEpoch` | `{ groupID, epoch, scope }` |
| `seed` | `{ groupID, handle, scope, replace? }` |
| Access factory `adoptHandle` callback | `{ handle, guard, precondition? }` |

Rename access factory `stores` to `scope` and `recoveryHeadCondition` to `precondition`, closing over the host condition.
`adoptHandle` is a factory callback, not a method on the returned `HandleAccess`.
At the pinned SHA, 68 matching method-call lines occur in plugin-p2p production source.
Nine belong to the three modules being replaced. The remaining 59 call sites need review, including existing object calls.
This count excludes tests and custom adoption callbacks. Re-point their imports and migrate their calls separately.
Re-point the registry import in `packages/test-p2p-integration/test/peer-share-commit-hub.test.ts` to the wrapper.

## Steps

1. Implement the scope, store, hooks, precondition and pending adapters above.
2. Build the wrapper and migrate production callers, test fixtures and integration imports.
3. Run the A-bucket adapter coverage below, targeting about 0.9k lines of host-specific coverage.
4. Delete the D-bucket cases listed below after their replacements pass.
5. Delete the old `group-handle-registry.ts`, `group-handle-access.ts` and `group-crypto.ts` implementations after replacing their imports.
6. Delete the K-bucket cases now covered in kumiai. Keep the S-bucket host cases and the restore variants below.
7. If a conformance clause fails, report the clause to the kumiai session. Do not change the suite or adapter to pass it.

Run `testGroupStateScopesConformance` over SQLite with `concurrentBaseReads: false` and `concurrentTransactions: false`.
Run it over Postgres with both flags `true`. The stale-version case runs on both backends.
Run `testGroupStateStoreConformance` with `listOpened` on both backends.
Shrink the durable-open runners to those adapter suites and the retained real-DB cases.
Keep both pending-crypto runners and slim `support/pending-group-crypto-fixture.ts` to adapter wiring.

| A-bucket file | Kept ranges or coverage |
| --- | --- |
| `group-mutex-db-deadlock.test.ts` | 77-111, 175-202, 203-240, 241-276, 277-300, 301-331 |
| `support/durable-open-registry-suite.ts` | 467-493 |
| `durable-delivery-e2e.test.ts` | 482-531 |
| `receive-drain-intent-race.postgres.test.ts` | 36-219 |
| `mls-write-yield.test.ts` | 152-231 |
| `group-state-store.test.ts` | 36-65, plus store conformance on both backends |
| `group-crypto.test.ts` | 1829-1891 |
| `ratchet-persistence.bench.test.ts` | 24-227, environment-gated measurement |
| `group-crypto-conformance.test.ts` | Keep the pending-crypto registration and adapter fixture. |
| `group-crypto-conformance.postgres.test.ts` | Keep the pending-crypto registration. |

The durable-open suite does not prove that a crash between opening and `saveOpened` leaves no partial state.
Atomicity is covered only by the `GroupStateStore` conformance `saveOpened` clauses.
The retained real-DB durable-open cases are where that crash path matters.

| D-bucket file | Delete ranges or registrations |
| --- | --- |
| `group-handle-registry.test.ts` | 1872-1918 |
| `group-crypto.test.ts` | 227-249, 699-721, 1496-1529, 1584-1615, 1631-1642, 1704-1736, 1778-1790, 1791-1810, 1811-1828 |
| `sender-ratchet-restore.test.ts` | 141-174 |
| `handle-access-composition.test.ts` | 118-173, 247-264 |
| `group-handle-read.test.ts` | 114-124 |
| `group-crypto-conformance.test.ts` | Delete all three `testGroupCryptoConformance` registrations: host crypto, entry seal and composed access. Keep pending coverage. |

Delete these 16 duplicate encryptor cases. Keep the two transferred K cases until their kumiai replacements pass.

| D-bucket file | Delete ranges |
| --- | --- |
| `mls-encryptor.test.ts` | 234-256, 257-277, 278-303, 304-364, 365-509, 510-694, 695-714, 742-751, 752-857, 858-877, 878-912 |
| `mls-encryptor-duplicate.test.ts` | 97-117, 118-135, 136-153, 154-175 |
| `mls-encryptor-multi.test.ts` | 99-138 |

The `mls-encryptor.test.ts` cases starting at 715 and 727 are K cases, outside this D-bucket deletion list.

Seven restore variants stay in Kubun. They test `adoptCommitJournalBlob` in `commit-adoption.ts`, not the registry, and are not deleted:

| File | Retained helper coverage |
| --- | --- |
| `group-handle-restore.test.ts:905-943` | A row matching the local handle triggers no restore. Two variants cover restore count and restart state. |
| `group-handle-restore.test.ts:944-999` | Each row-versus-handle mismatch falls back to a store restore. Five variants cover epoch, tree hash, crash replay, corrupt epoch and unsafe epoch. |

The mismatch label summarises the triage. The source rejects corrupt and unsafe epochs without restoring, and restores the three valid mismatch variants.

Observations for the Kubun session:

- After deletion, `groupEpoch` keeps returning the stale epoch. The port copies this behaviour, so adoption leaves it unchanged.
- The durable-open suite's atomicity limitation is described above. Keep the real-DB cases alongside store conformance.
- The inherited access tests do not observe the guard directly. This matches the source. They assert refusal and unchanged state.

## Verify

Run `pnpm run lint`, repo-wide `test:types` and plugin-p2p `test:unit` in the adopting session.
Require the 110 fixture-only files to remain green as the acceptance gate.
Retain backend coverage and report failing conformance clauses to the kumiai session before changing implementation assumptions.

## Deliberate divergences from the pinned source

These changes deliberately differ from Kubun at `4e711835`:

| Item | Kubun behaviour | New behaviour | What Kubun must expect |
| --- | --- | --- | --- |
| C | A same-epoch seed revives a tombstone and can reuse sender generations. | `seed` refuses same-or-older epochs with `GroupHandleConflictError`; newer epochs can revive. | Any same-epoch seed test in the pinned group-handle-registry tests now expects refusal. A replayed old Welcome into `joinGroup` (`manager.ts:827-859`) is refused by the registry. Fresh Welcome rejoins use a newer epoch. |
| I1 | A cold transaction read publishes restored state before commit, including state later rolled back. | Transaction-scope restores remain private until an onCommit callback publishes them. Base reads retain their existing behaviour. | Rolled-back reads cannot warm the shared cache; committed reads can. |
| I2 | Delete detaches the store method from its receiver. | Both delete paths call the method through the store. | Store adapters may use `this` in `delete`. |
| I3 | The delete commit callback can publish a tombstone after a failed CAS. | Only a written deletion publishes a tombstone. | Catching a delete conflict and committing the transaction leaves live state readable. |
| I4 | A receive callback completing after disposal can return unpersisted plaintext. | It rejects with exported `GroupHandleRegistryDisposedError` with message `Group handle registry is disposed`, without returning plaintext or persisting the consumed state. | Disposal does not await host callbacks, including a callback that invokes disposal itself. A restarted registry can open the undelivered frame once. |

Kubun adapters must also pass the new read-your-writes scopes conformance clause: a transaction store sees its own just-written value, while the base scope sees the old value until commit.
The crypto conformance fixtures expose offset epoch hints for both registry and HandleAccess crypto ports.
The frozen same-epoch receive replacement test explicitly asserts refusal.
