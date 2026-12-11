---
'@kumiai/mls': patch
---

Refuse admission and renewal grants signed by controller keys denied in the group's recorded log.
Keep unchanged leaves and Welcome usable after a controller key denial.
Pass the explicit EdDSA algorithm and public key when signing with an MLS leaf.

Raise the recorded-history budget to 1 MiB for measured hybrid controller logs.
Keep the KeyPackage upload cap unchanged.
