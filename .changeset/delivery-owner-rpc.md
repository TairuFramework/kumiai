---
'@kumiai/rpc': minor
---

Prepare the 0.14 breaking host migration for delivery ownership without changing public peer method signatures.
Custom opened-delivery bindings require matching `generation`, `delivery: { owner, executor }`, completion, signal and delegates.
Replace complete failed-generation bindings and reconstruct peers against fresh authority. Retired facades refuse stale capability calls.

Records retain protocol exclusion from dispatch through cursor finishing, even after durable pending removal.
Health joins reject current failure while retries continue. Fresh joins observe recovery, and fingerprint-based notices resume only on final settlement.
Deferred finishing wakes automatically through generation-bound revisions and registration-time revision checks.

After `dispose()`, hosts must await `drained()` for protected completion roots and coverage release.
Portable teardown retains local delivery failure. Registry teardown transfers durable debt and revokes peer captures before closing capabilities.
Registry-owned health does not reject a successful transfer. Repeated teardown preserves the first peer-owned failure, including undefined or null.
A never-settling protected root keeps teardown pending. No retry uses a closed peer facade.

Drain handles retain progress and leases across focus changes. Host detail falls back to unresolved or failed work.
Host skip captures displayed work, control abandon captures control work, and source give-up captures source-slot work.
General retry kicks reset and enqueue every live waiting operation. Actual replacement fences only its operation and preserves submitted notice debt.
Fair scheduling still serializes host I/O across operations, one bounded turn at a time.
Ordinary commits need durable staging rather than handler completion. Preparation remains reversible, with synchronous phase-2 source stop before submission.
