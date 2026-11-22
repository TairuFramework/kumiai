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

Keep requested-turn start guards direct and retain finishing-backoff precedence without a redundant finishing-debt hint.

For the 0.14 host migration, preserve restored-record classification on generation-bound opened sources.
Allow completion-coverage advancement to observe its admitted prepare snapshot without changing existing no-argument callers.
Pin every live delivery-executor backoff expression, including both stored and live retry bands.

Observe the final retained-frame handler directly in the pull-budget regression, preserving the 1,001-frame assertion, four-fetch budget and existing test deadline under CPU contention.

Add the attemptStopped owner transition and DeliveryAttemptStopped signal for rolled-back source disposal. Release admitted execution without fabricating completion or failure; source drainage joins its stopped body and later admission can deliver the retained row. Custom RecordDeliveryOwner implementations must supply attemptStopped; createRecordDeliveryOwner supplies it automatically.

Require DeliveryAttemptStopped to carry a copied group key, record IDs and generation. Expose the executor's captured generation and accept a stop only for its named record when that candidate is no longer eligible; foreign or live-candidate stops remain observable failures.

For the 0.14 host migration, pass the failing record ID to optional delivery-adapter retry-policy selection.
Retain that record’s exponential backoff across turns when an ineligible protocol head has a different retry policy.
Pin live and registry executor retry literals and preserve foreign-scope stopped-body rejections during disposed-lane drainage.
