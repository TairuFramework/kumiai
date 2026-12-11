# @kumiai/mls-rpc-testing

Fixtures for testing code built on `@kumiai/mls-rpc`. Use it as a development dependency only: it creates throwaway identities and keeps group state in memory.

## Exports

- `createRealGroupFactory(createLedgerEntrySlot, params?)`: returns a function that creates a real MLS group with a given number of members.
- `buildRealCommit(group, options?)` and `buildRealExternalCommit`: build commits from such a group.
- `sealRealRecoveryVerdict`: seals a recovery verdict with a real group.
- `independentPeer(params)`: a peer built directly on `ts-mls`, for checking frames without going through `@kumiai/mls-rpc`.
- `boundAuthor(params)`: authors commits for recovery tests.
- `createMemoryGroupStateStore()`: an in-memory group state store.
- `createMemoryGroupStateWorld(params?)`: in-memory group state with transactions and lock timeouts.

## License

MIT
