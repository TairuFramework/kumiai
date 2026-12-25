# Spec H slice 3 PR 4: delegated recovery

PR 4 of Spec H slice 3 lets a member that lost its epoch rejoin a hub-anchored group. The hub accepts a recovery commit only with a rotation from the live parent epoch, and the rejoiner cannot derive that epoch's key. A current member therefore signs a short-lived permission for a one-use key that the rejoiner holds, and the rejoiner signs the rotation with it. The PR also makes the recovery journal durable and required for every group. The slice 3 design, its decisions and the remaining PR are in `docs/agents/plans/completed/2026-12-09-spec-h-slice-3-peer-integration.complete.md`.

## What was built

- `@kumiai/mls`: the recovery request carries an optional delegate key. The signed attestation carries the delegation and the parent epoch's public key.
- `@kumiai/mls-rpc`: `PendingRecovery` signs the rotation with the delegated key and erases that key after signing or on discard.
- `@kumiai/rpc`: delegated publication, replay after restart, replacement of unconfirmed commits, and the required `RecoveryJournal` with opaque content.
- Hub packages: `chain/info` node status reports the node's own commit `head`, only to a caller with a recorded proof on the chain.
- Both conformance suites cover the new behaviour. `tests/integration/test/delegated-recovery.test.ts` recovers through a real hub with rendezvous-only authority.

## Design decisions

- **The hub anchor selects the delegated path.** `hubController()` does not, because an anchored group may have no controller. Groups without an anchor keep the undelegated exchange.
- **Membership checks run before any signing.** A non-member never receives a delegation.
- **A delegation lasts 600 seconds.** This tolerates a responder clock up to 300 seconds ahead of the hub, or 600 seconds behind it, less delivery time.
- **Replay comes first after a restart.** The peer sends the exact signed bytes again before it reads any commit frame. A failed lookup never clears an attempt.
- **The candidate handle is never persisted.** Storing it would put fresh epoch secrets in the journal. An accepted attempt whose handle was lost is abandoned, and recovery starts again.
- **An unconfirmed commit is replaced when its request key expires.** That is 120 seconds, or the recovery deadline when that is longer. The old record is abandoned durably first. A commit whose local adoption has started is never replaced.
- **A malformed stored record blocks recovery only.** Commit catch-up continues. The host is told once through `onRecovery`, and a wanted recovery resumes after the repair. A failed `recover()` call counts as wanting recovery.
- **A live attempt is not blocked by a journal read.** The intent is read at startup and while it blocks. Reading it on every pass could stall a healthy peer.
- **A late landing after a clear is an accepted risk.** The hub checks expiry before its store transaction, so a stalled publish can still land after the rejoiner saw a refusal. The next attempt continues from a current member.

## Follow-on work

- PR 5 owns the wiring. Its section in the slice 3 plan lists two items from this PR: a delegated publish must not need a working subscription, and the refused commit topic must be re-armed after the rejoiner proves at the child.
- `docs/agents/plans/next/2026-12-09-hub-chain-hot-path-follow-ups.md` has an item on checking the proof before `chain/info` loads the chain view.
- `docs/agents/plans/backlog/2026-12-11-topic-fetch-store-byte-limit.md` proposes a byte limit in the store's topic fetch.

## Status

Complete. PR 5 of slice 3 remains.
