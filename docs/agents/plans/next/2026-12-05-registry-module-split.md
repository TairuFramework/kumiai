# Split the group handle registry module

**Trigger:** start after Kubun adoption of the B4c registry port passes. The registry port is a behaviour-exact copy of Kubun at `4e711835`. Splitting earlier makes adoption failures harder to compare against the source.

## Goal

Keep each module in `@kumiai/mls-rpc` under 1,000 lines. `packages/mls-rpc/src/group-handle-registry.ts` is about 2,400 lines, and almost all of it is one `GroupHandleRegistry` class.

## Approach

The class keeps shared state in `#private` fields, so a plain file split cannot work. Extract internal collaborator classes. Each one owns its own state and receives a small shared core: entries, scopes, store and the lock. `GroupHandleRegistry` stays the public facade. The exported API does not change.

Proposed modules:

| Module | Contents |
|---|---|
| `registry-types.ts` | exported parameter types, errors and constants |
| `registry-sender-lease.ts` | `withSenderHandle`, lease renewal, sender snapshot and `awaitRowOwner` |
| `registry-receive.ts` | `withReceiveHandle`, flush scheduling and draining, and the receive-state merge |
| `registry-snapshots.ts` | control snapshots, committed publication, epoch publication, listeners and events |
| `registry-durable-open.ts` | `openStaged`, the uncertain open and the flush after an open |
| `registry-mutations.ts` | durable mutation, the locked-handle path and the locked runner |
| `registry-lifecycle.ts` | `replaceHandle`, `deleteHandle`, `seed`, load and persist |
| `group-handle-registry.ts` | facade: constructor, entries, reads, `settled`, `refresh` and `dispose` |

## Constraints

- This is a pure refactor with no behaviour change. The existing registry tests and the conformance suites are the gate.
- Collaborators follow kigu conventions. Use `#private` fields, not `readonly`. A constructor takes one `<Name>Params` object.
- Do not export the new internal modules from the package root.
- Run the repo-wide gate under the heavy-run protocol before the PR.
