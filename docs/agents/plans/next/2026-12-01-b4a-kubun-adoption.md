# Kubun adoption: persisted group-state codec (milestone slice B4a)

Kubun replaces its own persisted group-state codec and restore wrapper with the ones in `@kumiai/mls`,
then deletes its copies. The change does not break any kumiai API. It needs the kumiai release that
carries `serializeGroupState` (`@kumiai/mls` 0.13.7 or later). Apply it after the B1-B3 adoption
(`yosura/kumiai-port-b1-b3`) has merged, and use that branch's line numbers.

## What moved

| Kubun (`packages/plugin-p2p`) | `@kumiai/mls` |
|-------------------------------|---------------|
| `src/groups/mls-state.ts` `SerializedMLSGroupState` | `SerializedGroupState` |
| `serializeMLSGroupState` | `serializeGroupState` |
| `deserializeMLSGroupState`, `MLSGroupState` | `deserializeGroupState`, `DeserializedGroupState` |
| `mergeReceiveState` | `mergeReceiveState` |
| `parseLedgerEntries` (private) | private inside `deserializeGroupState` |
| `src/groups/mls-group-handle.ts` `restoreMLSGroupHandle`, `RestoreMLSGroupHandleParams` | `restoreGroupState`, `RestoreGroupStateParams` |
| `LedgerEntryResolver`, `LedgerEntrySink` | same names |
| `MLSGroupHandle` | `GroupHandle` |

Behaviour and error messages are unchanged. Kubun's `'Could not decode ClientState'` still appears
for a state that decodes to nothing. Bytes with a wrong codec version throw the codec's own error, as
before.

## Steps

1. Bump the `@kumiai/mls` catalog entry to the release that carries this port.
2. In `src/groups/mls-state.ts`, delete everything except `fromMLSStateRow` and `toMLSStateInsert`.
   Retype both on `SerializedGroupState` from `@kumiai/mls`.
3. Delete `src/groups/mls-group-handle.ts`.
4. Migrate the source call sites:
   - `src/groups/commit-adoption.ts:17,19,52,79,344,471`
   - `src/groups/group-handle-registry.ts:30-41` (imports). Lines 36-41 import `mls-state.js`:
     edit that block to keep `fromMLSStateRow` and `toMLSStateInsert`, do not delete it. Then the uses at `:84,86,476,667,679,1127,1497-1498,1581,1620,1728,1750,1774,1813-1814,2303,2331,2553,2639`
   - `src/groups/group-peer-manager.ts:103,2486,3063`
   - `src/groups/manager.ts:59,1280,1445,1559`
   - `src/index.ts:313` and `:315-320` (public re-exports, see below; `:314` is the unrelated
     `mls-json` export)
5. Migrate the tests. Run `git grep -l "mls-state.js\|mls-group-handle.js" -- packages/plugin-p2p/test`
   to list the files that import either module (27 on origin/main 9d53f326 and on the B1-B3 branch). Delete
   `test/mls-group-handle.test.ts`: its cases now live in kumiai `packages/mls/test/group-state.test.ts`.
   Also migrate `packages/test-p2p-integration/test/admit-join-request.test.ts`, which imports
   `restoreMLSGroupHandle` from `@kubun/plugin-p2p`, to `restoreGroupState` from `@kumiai/mls`.
6. Add the app-lane witness test the user approved on 2026-12-01:
   1. Deliver one app frame. Crash after `pending.complete` and before the cursor save, by failing
      `putAppCursor` once.
   2. Restart the peer.
   3. Assert that the frame was delivered once and that the cursor is past it.

## Public re-exports

`src/index.ts:313` and `:315-320` re-export the old names from `@kubun/plugin-p2p`. Grep the Yosura stack for
any consumer first.
- With no consumer, delete the re-exports.
- With a consumer, re-export the kumiai functions under the old names, and record the follow-up.

## Verify

1. `pnpm run lint`
2. Repo-wide `test:types`. A per-package filter is not enough.
3. plugin-p2p `test:unit`
4. Follow the heavy-run protocol before running the full suite. Then run the Yosura check on a
   `yosura/<topic>` branch.
