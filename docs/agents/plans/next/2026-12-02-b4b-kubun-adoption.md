# Kubun adoption: group-state store adapter (milestone slice B4b)

Kubun adds a `GroupStateStore` adapter over its `store-p2p` MLS rows and proves it with the kumiai
conformance suite. Kubun code that calls the store does not change in this slice. The registry
switches to the port in the later B4 registry slice. Apply it after the B4a adoption, in the
linked Yosura dev stack. It stays dev-mode only until the batch release publishes
`@kumiai/mls-rpc` and `@kumiai/rpc-conformance`.

## The port

`GroupStateStore` from `@kumiai/mls-rpc` is one device's view of `p2p_group_mls_state`. Each method
maps to one `MLSOps` call with `deviceID` and the clock bound by the adapter.

| Port | `MLSOps` |
|------|----------|
| `get(groupID, { includeDeleted })` | `getMLSState(groupID, deviceID, { includeDeleted })` |
| `save({ groupID, serialized, stateVersion, expected })` | `saveMLSState({ state: toMLSStateInsert(...), nowMS, expected })` |
| `delete({ groupID, expected })` | `deleteMLSState({ groupID, deviceID, nowMS, expected })` |
| `listGroupIDs()` | `listMLSStateGroupIDs(deviceID)` |
| `reserveSenderGenerations(params)` | `reserveSenderGenerations({ ...params, deviceID })` |

The port leaves out three things:
- the upsert mode of `saveMLSState` (`expected` undefined), which plugin-p2p never uses;
- `listMLSStates` and `deleteGroupMLSStates`;
- `saveOpenedAppFrame`, which the B4 registry slice decides.

## Steps

1. Add `createGroupStateStore({ store, deviceID, now })` in `packages/plugin-p2p/src/groups/`.
   It returns a `GroupStateStore`.
2. Map a live row to `{ deleted: false, serialized: fromMLSStateRow(row), stateVersion:
   row.state_version, senderGenerationHWM: row.sender_generation_hwm }`.
3. Map a tombstone (`is_deleted === 1`) to `{ deleted: true, epoch: row.epoch, stateVersion:
   row.state_version }`.
4. Take time from the injected runtime clock, never `Date.now`.
5. Accept a transaction-bound `P2PStoreAPI`. The registry saves the row in one transaction with
   `markGroupProjectionsDirty`, `recordBindingEvidence` and `setGroupKind`, and the adapter must
   not break that.
6. Add a test that runs `testGroupStateStoreConformance` from `@kumiai/rpc-conformance` against the
   adapter, over a fresh SQLite store per test. Add `@kumiai/rpc-conformance` as a dev dependency.
7. If a clause fails, report it to the kumiai session with the clause name. Do not change the
   suite or the store to make it pass.

## Verify

1. `pnpm run lint`
2. Repo-wide `test:types`.
3. plugin-p2p `test:unit`.
