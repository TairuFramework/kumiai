---
'@kumiai/broadcast': minor
'@kumiai/hub-client': minor
'@kumiai/hub-conformance': minor
'@kumiai/hub-http': minor
'@kumiai/hub-protocol': minor
'@kumiai/hub-server': minor
'@kumiai/hub-store': minor
'@kumiai/hub-tunnel': minor
'@kumiai/hub-wake': minor
'@kumiai/mls': minor
'@kumiai/mls-hub': minor
'@kumiai/mls-rpc': minor
'@kumiai/rpc': minor
'@kumiai/rpc-conformance': minor
---

Record the intent to move all fourteen publishable packages from the 0.13 band to the 0.14 band together.
This is a pending band intent, not an assertion that 0.14 is already published. Patch versions may still differ within the band.

The band includes the delivery-owner rewrite and its host migration, alongside existing pending package intents.
RPC and MLS-RPC document generation-bound bindings, completion versus finishing, failure observations, protected teardown and operation-scoped drains.
Peer method signatures remain unchanged, but the delivery-owner rewrite requires host migrations before adopting the matched band.
See `record-delivery-owner-rpc.md` and `record-delivery-adapter-mls-rpc.md`: supply `captureCancel`, migrate `abandon` / `onAbandon` to `captureAbandon` / `onCaptureAbandon`, capture binding generation, and implement `attemptStopped` / `finishStopped` on custom owners.
Admission data and durable schemas remain unchanged.

Existing 0.13 notes and consumed ledger entries remain historical records. This intent does not consume or rewrite them.

Add new delivery owner/executor/adapter contract suites in `@kumiai/rpc-conformance`.
