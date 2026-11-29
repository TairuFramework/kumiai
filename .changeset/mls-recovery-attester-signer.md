---
"@kumiai/mls": patch
---

`openSealedGroupInfo` and `openRecoveryGroupInfo` now refuse a recovery reply whose GroupInfo was not signed by the key that signed the responder attestation (`SealedGroupInfoError`, reason `unauthenticated`).
Before, a responder that passed the membership check could vouch for a GroupInfo signed by another leaf, so the membership and eligibility checks judged one leaf while the join trusted another.
