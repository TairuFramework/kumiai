---
'@kumiai/hub-protocol': patch
'@kumiai/mls': patch
---

Refuse admission and renewal grants signed by controller keys denied in the group's recorded log.
Keep unchanged leaves and other Welcome leaves usable after a controller key denial.
Check the joining leaf as an admission in Welcome and external joins by its ratchet tree index.
Pass the explicit EdDSA algorithm and public key when signing with an MLS leaf.

Set the history horizon to 786,432 bytes, publish payloads to 2,097,152 characters and KeyPackage uploads to 65,536 characters each.
Upgrade hubs to the new limits before clients send larger messages.
