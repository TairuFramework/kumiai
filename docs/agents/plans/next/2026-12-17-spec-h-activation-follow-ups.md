# Spec H activation follow-ups

Work deferred from PR 5 (#163). The completed summary is `docs/agents/plans/completed/2026-12-17-spec-h-slice-3-pr-5-activation.complete.md`.

## Accepted limits

- **Two recovery steps are not observable.** No public signal shows that a recovery build finished or that the delegated key was erased. A signal would exist only for tests.
- **Skips rely on hub status.** The walk skips a losing commit because the hub reports it as dead or reports another adopted child. Verifying the rotation first would not help. A valid signature shows that the rotation is genuine, not that it lost.
- **The rotation does not cover the commit bytes.** A hostile hub can swap the bytes of an adopted commit and push peers into recovery. It can already strand them by claiming a retention gap. Since #177 recovery starts without a host call, so the hub can trigger it repeatedly.
- **Every strand recovers automatically.** This covers an unreadable adopted commit, a refused commit and a retention gap.
- **An undecided unreadable commit is polled.** While its parent has no adopted child, the peer checks again at most every 60 seconds.
- **Missing ledger entries never strand.** A commit that lacks them is retried without limit.
- **A commit failure during an app pull relies on recovery's retry.** With durable pending storage, a newly delivered commit that fails after the pull's own walk, while the pull is still active, does not arm the pull retry. The only wait in that window is a running recovery, and a failed recovery retries and walks again.
- **Topic retention is not released.** App-lane coverage is pruned, but the mux has no way to release a retained topic.

## Low priority

- The blake3-keyed hub caches store values. Concurrent misses are not deduplicated. Caching the promise would remove the duplicate work.
- The adoption coordinator receives the shared lifecycle error handler, but no test covers it.
