---
'@kumiai/rpc': minor
---

Prepare the 0.14 host migration with an internal authoritative record-delivery lifecycle owner and per-ID settlement tombstones.
Keep existing host facades and production behaviour unchanged at this checkpoint.

Add shared protocol execution and local completion adapters for the 0.14 breaking host migration.
Finishing retains protocol ownership through retries and waits for published coverage revisions.
Existing live and storage bindings remain unchanged at this checkpoint.

Scope idle observations to admitted attempts and retain canonical completion proof across discovery failures.
Add indexed scheduling queries that avoid copying settled history or payload bytes during execution.

Retain finishing obligations when canonical completion commits and then rejects.
Reconcile candidate state after same-turn finishing before admitting a successor.

Add optional generation and owner/executor migration members to opened-delivery bindings for the 0.14 host migration.
Use real local delivery services in binding fixtures while preserving key validation before registration.

Fail terminally if finishing admission violates protocol ownership, and keep local binding doubles conservative while rows remain pending.
