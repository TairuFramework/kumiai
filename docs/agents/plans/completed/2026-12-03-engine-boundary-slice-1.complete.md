# Engine boundary Slice 1: accessors and reservation merge (complete)

Slice 1 of the engine-boundary design gives Kubun kumiai-owned reads of MLS group state, so B4c
ports the registry without reaching into ts-mls `ClientState`. It is additive and ships as a minor
release of `@kumiai/mls`. The remaining slices are in
`docs/agents/plans/completed/2026-12-05-engine-boundary.complete.md`.

## What was built

- A new `packages/mls/src/engine/` folder holds pure functions over ts-mls state:
  `reservation.ts`, `state-facts.ts` and `proposals.ts`.
- `GroupHandle` gains `ownLeafIndex`, `senderGeneration()`, `receiveGenerations()`,
  `receiveUnusedGenerations()`, `canAdvanceSender` and `pendingProposals()`.
- New public types: `GroupExtension`, `ProposalSender`, `PendingProposal` and `GroupStateSummary`.
- `readGroupStateSummary(serialized)` returns the group ID, the epoch as a `bigint` and the tree hash.
- `mergeReceiveState` merges handshake reservations monotonically and checks its preconditions.

## Design decisions

- Receive maps are keyed by tree node index (leaf index times two), the same as Kubun's helpers.
- Every accessor returns a fresh copy. No map, set or byte array aliases live state.
- `ProposalSender` maps a ts-mls `undefined` sender to `nonMember`.
- Pending Add and Update proposals report as `other`.
- A group context extensions proposal with structured extension data reports as `other`. ts-mls
  exports no encoder for those extensions, and `evaluateGroupContextExtensions` fails closed the same
  way.
- `mergeReceiveState` throws `GroupStateMismatchError` when the two states differ in group, epoch,
  tree hash or member. Checks run in that order, before any mutation.
- A reservation from another epoch is dropped. A reservation ahead of its own side's ratchet throws
  `GroupStateMismatchError('reservation')`. A consumed reservation never reverts.
- `readGroupStateSummary` throws `GroupStateMismatchError('serializedEpoch')` when the epoch column is
  not a safe integer or differs from the decoded epoch.
- The user moved the engine-module move and its lint rule to Slice 2 on 3 December 2026. In Slice 1
  the rule would need about 15 exemptions for files that Slice 2 rewrites anyway.

## Kubun adoption notes

- A same-epoch fork now throws in `mergeReceiveState`, where it used to fold silently. Kubun's merge
  call sites gate on epoch only: `group-handle-registry.ts` lines 674, 1492, 1769 and 1808.
- `readGroupStateSummary` throws on a corrupt epoch column. Kubun's `commit-adoption.ts` lines 337-344
  falls back to `restoreGroupState`, which ignores that column. Catch the error there, or a corrupt
  row wedges the slot.

## Status

Complete. Implemented by Codex, with a Claude review per task and an Opus whole-branch review that
found no Critical or Important issues.
