---
'@kumiai/mls': patch
'@kumiai/rpc': patch
'@kumiai/mls-rpc': patch
---

Carry bounded controller chains in the encrypted commit companion and preserve them during commit replay.
Validate chains through the operation-local head cache without changing recorded policy.
Return verified chain cuts after successful application for host ingestion.
The companion format requires a coordinated upgrade.
