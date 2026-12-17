# Spec H activation follow-ups

Work deferred from PR 5 (#163). The completed summary is `docs/agents/plans/completed/2026-12-17-spec-h-slice-3-pr-5-activation.complete.md`.

## CI and structure

- **Split unit and integration tests in CI.** The root `test` script runs `turbo run test:types test:unit --concurrency=50%`, which includes `@kumiai/integration-tests`. Integration then mixes with the unit suites inside one "Unit tests" step. Run fast unit suites first, then integration in its own step. Do not change the shared kigu workflow without approval.
- **Split `packages/rpc/src/peer.ts`.** It is over 4,000 lines. Proposed modules: peer-recovery, peer-commit-log, peer-anchored, peer-bootstrap, peer-rendezvous, peer-app-delivery. Keep `peer.ts` as composition. Audit the receiver of every host callback, because a facade split can silently change `this`. Start with recovery.
- **Speed up the slow cursor test.** The exact-key cursor case takes about 27 seconds alone and is near its 30-second limit under load.

## Decisions for the user

- **Cancel a queued fresh recovery request after catch-up?** A refused recovery queues a fresh request. Spec H section 7 does not say whether the request is cancelled when the peer catches up through ordinary commits.

## Deferred review findings

- **A thrown apply wedges the walker.** The anchored walk stops when commit application throws. A restart recovers. A fix must not turn a transient error into a permanent strand, which the first attempt did.
- **Rotation verification before a skip.** The walk skips candidates from hub-reported `dead` or `adoptedChild` status without verifying the rotation statement. A fix must accept valid delegated losing rotations, which the first attempt parked forever.
- **App-lane coverage pruning.** Old app-lane coverage entries are not pruned.
- **Lifecycle error routing.** Some lifecycle catch paths do not route through the same error sink.
- **Fixture CAS conformance.** The anchored-hub fixture should pass the commit CAS contract cases of the real handler.

## Coverage gaps

- The crash-matrix review found missing rows for creation, app, rollback and drain boundaries.
- Recovery build completion and erasure of the delegated key are not observable through public seams. Find an observable signal or record the limit.

## Low priority

- The blake3-keyed hub caches store values. Concurrent misses are not deduplicated. Caching the promise would remove the duplicate work.
