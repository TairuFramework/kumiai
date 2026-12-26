# Spec H slice 3 PR 5: activation

PR 5 of Spec H slice 3 activates the four earlier slice 3 PRs through ordinary `createGroupPeer`. A hub-anchored group now registers its chain, proves every adopted epoch, uses bound topic IDs on all four lanes, signs rotations, retains controller duties across crashes and recovers through delegated commits. It merged as #163 on 2026-12-17. The slice 3 design and its decisions are in `docs/agents/plans/completed/2026-12-09-spec-h-slice-3-peer-integration.complete.md`.

## What was built

- `@kumiai/mls-rpc`: `createHubAnchoredGroup` creates a group with a fresh genesis key, signs genesis once and stores it before persisting the group. Anchored `applyCommit` requires transition metadata.
- `@kumiai/rpc`: registration replay, installed-handle proofs saved in `AnchorSlot.proved`, bound topic resolution, sealing-node capture, guarded historical reads, a node status watcher, signed normal commits with exact replay, an anchored incoming commit walk, confirmed recovery finalisation and `reconcileAdoptions()`.
- Ports: `RegistrationStore`, source-qualified `AppCursorStore` and `CommitCursor`, required `logSource`, optional `hubStoreID`, `GroupCrypto.hubAnchor()`.
- Hub packages: authenticated `hub/v1/info` returns the durable store ID. Fetch and subscribe accept `requireBound`, which fails with `TopicNotBoundError` (`HUB_TOPIC_NOT_BOUND`). The adapter validates the store ID on each new connection before any other work. Retained subscriptions are owner-scoped, so a disposed peer releases only its own proof.
- Both conformance suites cover the new ports. Integration scenarios run through real peers and a real hub, with crash matrices for creation, commit, recovery, app, rollback and drain.

## Design decisions

- **One activation PR.** No anchored path activates until the whole lifecycle is in the same merge. There is no activation flag.
- **Proof comes after confirmation in recovery.** The rejoiner proves the child only after confirmation and durable adoption. This amends Spec H section 7, so speculative possession is never recorded.
- **Saved proof is rollback evidence, not read selection.** A missing saved node or chain on startup or reconnect raises `rollbackSuspected` and blocks without timer retry.
- **A mismatched cursor means no coverage.** It does not set the strand flag. Only an exact-key or already-stranded record blocks, and recovery is the only exit from a strand. Four tasks hit stuck cursors before this rule was settled.
- **Log source identity is host-supplied.** `logSource` is at most 128 printable ASCII characters. A hub log uses `hub:<storeID>`. A changed store raises `HubStoreChangedError`, and a source switch needs journal settlement and durable clearance on the original log first.
- **Hub status decides branch loss.** Only a `dead` installed node establishes loss. Sequence order never does. A superseded ancestor catches up without a notice.
- **Same-DID devices go online one at a time.** The hub keeps one receive writer per DID. Per-connection receive is a separate follow-up.
- **Unanchored accepted replay trusts the epoch.** Unanchored journals carry no child identity, so an already-installed epoch skips the handle advance.
- **Accepted replay republishes before the walk.** This avoids the walker refusing the peer's own commit.

## Follow-on work

- `docs/agents/plans/next/2026-12-17-spec-h-activation-follow-ups.md` lists the deferred review findings, coverage gaps, the CI split and the `peer.ts` split.
- `docs/agents/plans/backlog/2026-12-15-hub-per-connection-receive.md` covers receive per connection for same-DID devices.

## Status

Complete. Spec H slice 3 is finished. Slice 4 (wake, discovery, defaults) and the Kubun wiring follow.
