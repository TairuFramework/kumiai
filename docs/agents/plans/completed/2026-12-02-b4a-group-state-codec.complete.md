# B4a: persisted group-state codec (complete)

Milestone slice B4a ported Kubun's persisted group-state codec and restore wrapper into
`@kumiai/mls` as a patch release. The source was Kubun `plugin-p2p` `src/groups/mls-state.ts` and
`mls-group-handle.ts`.

## What was built

`packages/mls/src/group-state.ts` adds these exports:
- the functions `serializeGroupState`, `deserializeGroupState`, `mergeReceiveState` and
  `restoreGroupState`;
- the types `SerializedGroupState`, `DeserializedGroupState`, `RestoreGroupStateParams`,
  `LedgerEntryResolver` and `LedgerEntrySink`.

All changes are additions, and no existing export changed.

## Design decisions

- The slice is a port, not a redesign. The behaviour, the error strings
  (`'Could not decode ClientState'`, `'Could not decode persisted control-ledger tokens'`) and the
  decode order (state, then ledger, then credential) match Kubun. A bad row fails the same way in
  both.
- The only rename drops the `MLS` prefix, because the package is already `mls`.
- The slice adds no new codec. It builds on the ClientState codec v2, `mergeReceiveSecretTree` and
  `restoreGroup`.
- `mergeReceiveState` changes only the secret tree and the epoch. The credential, the ledger and
  any pending proposals come from the durable side.
- Sender-zero was already closed by #67. B4a adds only a regression test: a leaf-zero proposal
  keeps its sender through serialize, merge and restore.

## Verification

- The mls unit suite passed with 1483 tests, the repo-wide type check passed, and lint was clean.
- Mutation checks confirmed that the hook-forwarding test and the merge test fail when the code
  they guard is broken.
- The Kubun adoption ran in the linked Yosura dev stack, and all of these passed:
  - Kubun plugin-p2p: 6202 tests;
  - Yosura runtime-host: 714 tests;
  - Yosura mobile: 845 tests.

## Follow-on

- The Kubun adoption brief is `docs/agents/plans/next/2026-12-01-b4a-kubun-adoption.md`.
- B4b adds the `GroupStateStore` port. The B4 registry slice follows it.
