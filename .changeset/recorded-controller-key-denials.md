---
'@kumiai/mls': patch
---

Refuse admission and renewal grants signed by controller keys denied in the group's recorded log.
Keep unchanged leaves and other Welcome leaves usable after a controller key denial.
Check the joining leaf as an admission in Welcome and external joins by its ratchet tree index.
Pass the explicit EdDSA algorithm and public key when signing with an MLS leaf.

Raise the recorded-history budget to 1 MiB for measured hybrid controller logs.
Keep the KeyPackage upload cap unchanged.
