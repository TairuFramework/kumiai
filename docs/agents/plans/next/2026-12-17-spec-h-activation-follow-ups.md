# Spec H activation follow-ups

Work deferred from PR 5 (#163). The completed summary is `docs/agents/plans/completed/2026-12-17-spec-h-slice-3-pr-5-activation.complete.md`.

## Open

- **Unstick a device whose recovery history is gone.** Decide how a device recovers when the hub has trimmed the history that its recovery needs.
- **Idle retry for non-anchored peers.** When applying a commit throws in an idle group, nothing retries until the next event. Anchored peers retry since #177.
- **Startup catch-up without `crypto.pending`.** An anchored peer without durable pending storage does not receive frames published while it was closed until something triggers a pull. The unanchored equivalent does.
- **Walk retry during an app pull.** From reading `peer-commit-walk.ts`, a commit failure that arrives while an app pull is active, but past its own walk, may not arm the retry. Not reproduced.
- **Cursor node checks.** No crash or cursor test fails when a commit cursor is matched without its node, or when an app cursor is saved under the wrong node.
- **Silent disarm after a refused lookup.** When the hub refuses a `chain.info` lookup outside a lifecycle check, for example with access denied, the peer disarms its proof. Nothing re-arms it until the next lifecycle check, and the host gets no error. A lookup that gets no answer no longer disarms.
- **Hosts that wrap the hub adapter.** `events` is optional on the port. A wrapper that drops it leaves an anchored peer unaware of disconnects, with no warning. Consider a warning.
- **Abandoned recovery identities.** Anchored peers never prune this list. It grows by one entry per abandoned recovery. Nothing reads it, so the cost is space only.
- **Recovery observability.** Recovery build completion and erasure of the delegated key are not observable through public seams. Find an observable signal or record the limit.
- **Exact subscription count under load.** The integration test `recovery rearms refused commit coverage before runtime activation` expects exactly seven app subscriptions. Under load it sometimes records six, on main too. Find out whether one subscription is merged or lands after the journal clear.

## Accepted limits

- **Skips rely on hub status.** The walk skips a losing commit because the hub reports it as dead or reports another adopted child. Verifying the rotation first would not help. A valid signature shows that the rotation is genuine, not that it lost.
- **The rotation does not cover the commit bytes.** A hostile hub can swap the bytes of an adopted commit and push peers into recovery. It can already strand them by claiming a retention gap. Since #177 recovery starts without a host call, so the hub can trigger it repeatedly.
- **Every strand recovers automatically.** This covers an unreadable adopted commit, a refused commit and a retention gap.
- **An undecided unreadable commit is polled.** While its parent has no adopted child, the peer checks again at most every 60 seconds.
- **Missing ledger entries never strand.** A commit that lacks them is retried without limit.
- **Topic retention is not released.** App-lane coverage is pruned, but the mux has no way to release a retained topic.

## Low priority

- The blake3-keyed hub caches store values. Concurrent misses are not deduplicated. Caching the promise would remove the duplicate work.
- `drainedOwedIntent` in `packages/rpc/src/recovery-journal.ts` is used only by tests.
- The adoption coordinator receives the shared lifecycle error handler, but no test covers it.
