---
'@kumiai/rpc': minor
---

For the 0.14 breaking host migration, run standalone and registry-bound live and stored opened delivery through one authoritative record owner and shared executor implementation.
Health joins expose delivery failures promptly while durable retries continue; volatile retry, reset, expiry and handoff actions cannot clear those failures.
Completion retains finishing obligations after row removal, including commit-then-reject outcomes, until cursor coverage and projection acknowledgements settle under the same protocol claim.

Capture owner, executor, canonical completion, generation and failure signal together in opened-delivery bindings.
Require explicit replacement of failed generations and reject mixed keys or contexts before registering work.
Preserve completion ownership through disposal, transactional rollback and crash/restart replay; immutable owner notices replace legacy source health callbacks.

Read restored pending rows through the captured generation, prepare healthy protocols independently of stalled protocols, and bound immediate readmission so steady traffic releases protocol claims.
Dispose shared-owner subscriptions without requiring a subsequent drain.

Preserve a retry requested during an expedited attempt for a fresh protocol claim after queued callers are admitted.

Decide each protocol turn with one scheduling policy: expedite only handler dispatch backoff; keep provider retries bounded across notifications while admitting newly proven finishing work.

Retain finishing-backoff precedence.

For the 0.14 host migration, preserve restored-record classification on generation-bound opened sources.
Allow completion-coverage advancement to observe its admitted prepare snapshot without changing existing no-argument callers.

Add the attemptStopped owner transition and DeliveryAttemptStopped signal for rolled-back source disposal. Release admitted execution without fabricating completion or failure; source drainage joins its stopped body and later admission can deliver the retained row. Custom RecordDeliveryOwner implementations must supply attemptStopped; createRecordDeliveryOwner supplies it automatically.

Require DeliveryAttemptStopped to carry a copied group key, record IDs and generation. Expose the executor's captured generation and accept a stop only for its named record when that candidate is no longer eligible; foreign or live-candidate stops remain observable failures.

For the 0.14 host migration, pass the failing record ID to optional delivery-adapter retry-policy selection.
Retain that record’s exponential backoff across turns when an ineligible protocol head has a different retry policy.

For the 0.14 breaking host migration, opened-delivery bindings require generation and delivery authority, and no longer accept source health callbacks.
Custom executors must provide stopAdmission and terminalDrain. Binding detach callbacks may return a promise that joins protected projection work.
Terminal drains seal after opening producers close and include dormant records. Each observation rejoins that scope and can succeed after recovery.
Peer drainage stops local retry admission, joins protected calls, transfers registry finishing debt, and closes peer capabilities once.
Repeated teardown calls preserve the first peer-owned failure, including undefined or null, while ordinary health joins remain independent of ownership.

Hosts must await drained() after dispose() to release completion coverage.

For registry-bound peers, drained() rejects for peer-owned ownership-join, detach, release or close faults.
Handler and finishing failures of bound delivery bodies remain registry-owned, including bodies still running when teardown starts.
Registry-owned record and discovery health remains observable through the registry and cannot reject a successfully transferred peer's teardown.
For standalone peers, local delivery health also rejects drained().
Custom RecordDeliveryOwner implementations must provide finishStopped to release deferred finishing execution without clearing debt, failure or retry metadata.

For the 0.14 host migration, stale drain admissions cannot validate or release a later transition's checkpoint protection.
Contradictory reports for an active selection throw TypeError from admission, yield and submission-retry entry points.

Capture drain cancellation by operation generation, so delayed source or removal cleanup preserves a replacement operation and its checkpoint leases.
Hosts binding removal lifecycles must supply `captureCancel(report)` and migrate `abandon` / `onAbandon` to `captureAbandon(report)` / `onCaptureAbandon` factories.

The host-visible lifecycle returned by `removalLifecycle` exposes `operation(report)` for operation identity and passes the owning exported `DrainOperationHandle` to `onCaptureAbandon` factories. Capturing abandonment registers an operation without claiming a candidate slot. Retirement cleanup runs once per operation; delayed cancellation releases that operation’s preparation resources and preserves successor work.

For the 0.14 host migration, drain operations own give-up queues and freeze every targeted scope and frontier before the first decision write. Retrying an ambiguous or partial write retains the decision ID, timestamp and scope. Replacement rejects queued and unsubmitted work while preserving submitted decisions and durable notice debt. Source fencing and final cancellation address the owning operation handle, including reentrant settlement callbacks. Capturing abandonment after disposal returns an inert closure.

Retained failed drain owners remain actionable through skipAppDrain, control abandon and frame drop; abandoning control closes its saved build. With no open obligation, an adoption discovered during skipAppDrain does nothing, including when topics were requested. Frame drops preserve ongoing traversal and its backoff; submitted staging releases retained bytes even after its turn is interrupted.

Drop decrypted records and finish debt on settlement; snapshots contain only unsettled records while payload-free tombstones preserve late-work rejection and status. Repeated idle/admitted observations share one scope per pending root set without changing health or ownership joins. Idle checks current dormant health separately, so later polls exclude recovered dormant records.

App-lane delivery adapters serialize every protocol claim, including claimOpened fallbacks, and refuse finishing while the durable row remains pending. PendingAppFrames hosts must never list a completed ID again; local adapters retain snapshot absence evidence per protocol to avoid extra finishing reads across concurrent drains.
