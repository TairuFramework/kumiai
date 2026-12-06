# B5 - group workflows

**Status:** complete (2026-12-06). Slice 3 closed without a port, by user ruling.

## Goal

Port the generic group-workflow mechanics that Kubun's `plugin-p2p` still held into kumiai, then delete them from Kubun. This was the last Path B slice, and it was a port, not a redesign.

## What landed

- **Slice 1 - recovery driver** (kumiai #131, Kubun #269).
  - `@kumiai/rpc` gained `commitThroughPeer`, `commitWithRecovery`, `recoverThroughPeer`, `reissueLedgerTokens`, `settleLaneResult` and `createRecoveryScheduler`.
  - `@kumiai/mls` gained `isRatchetWindowExceeded`.
  - The recovery-once rules, reenact ordering and the 60-second per-group cooldown are preserved exactly.
  - Kubun net change: -369 lines.
- **Slice 2a - pending-commit builders** (kumiai #132, Kubun #271).
  - `@kumiai/mls-rpc` gained `buildLedgerCommit`, `buildInviteCommit` and `buildRemoveCommit`.
  - Each attempt reads the live handle and forwards the MLS carried tokens. Each operation keeps its own bodies rule.
  - The host serializes an opaque journal. Adoption runs only on acceptance.
  - Kubun net change: +2 lines, because host work moved into callbacks rather than being deleted.
- **Slice 2b - lifecycle publishers** (kumiai #134, Kubun #274).
  - `publishLeafRenewal` and `publishLapseRemoval` build through a host-bound commit, so the host keeps its own lane selection and recovery.
  - Lapse keeps its preflight, the rebase no-work outcome and a pre-journal hook on the pre-removal handle.
  - Kubun net change: -14 lines. The "not adopted" error copy became generic.
- **Slice 3 - group creation and Welcome intake:** not ported.

## Key design decisions

- **Adoption seam:** builders and publishers take `access: HandleAccess`, not `GroupMLS`. A host that holds only a handle registry calls them through `createRegistryHandleAccess`.
- **Host adoption:** a host `adopt` callback fully replaces the default `guardedReplace`. It is not a hook that runs after it. This keeps the host's handle swap, membership rows and request settlement in one transaction.
- **Per-attempt material:** host material is prepared per attempt through `prepare` callbacks. A rebuilt invite cannot reuse a discarded Welcome.
- **Lapse adoption policy:** lapse adoption stays unguarded, as before. Forwarding the effect guard there would be a strengthening, not a port.
- **Commit routing:** `@kumiai/rpc` never imports `@kumiai/mls`. Lifecycle publishers take a commit callback instead of choosing a peer.

## Why slice 3 was closed

The recon against kumiai `fb43bc5c` and Kubun `5fca2498` measured slice 3 against its 100-350-line estimate. The generic part was 25-50 lines of orchestration. Kubun's net line change would have been about zero.

Kubun's create and Welcome flow is mostly host work:
- the adoption transaction;
- consent checks;
- registry hooks;
- error copy.

Kumiai's existing MLS create, seed and Welcome helpers already cover the mechanism. A public helper would have cost more to maintain than it saved.

## Invariants to keep

These rules constrain any future Welcome work:
- Kubun accepts a Welcome for a group it already holds, but only when the Welcome's epoch is strictly newer. The registry seed is the final authority.
- Private join material is released only after the host finishes the join.
- `processWelcomeFromSources` releases private bundle storage at crypto success. So it must not back a managed flow whose persistence can still fail.
