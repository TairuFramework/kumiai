---
"@kumiai/mls": patch
---

`openSealedGroupInfo` and `openRecoveryGroupInfo` now refuse a recovery reply whose GroupInfo was not signed by the key that signed the responder attestation (`SealedGroupInfoError`, reason `unauthenticated`).
They also refuse a GroupInfo that is not canonically encoded (nonminimal length prefixes, trailing bytes), or that fails to re-encode, as `malformed`.
Before, a responder that passed the membership check could vouch for a GroupInfo signed by another leaf, so the membership and eligibility checks judged one leaf while the join trusted another.
