---
'@kumiai/mls': patch
---

Reuse verified controller folds within MLS operations while rechecking candidate policy and denials.
Authenticate changed signatures and mutable resolver answers independently, and return copies of folded states.

Preserve scopes across external join, publication, survivor checks, sending, recovery and KeyPackage creation.
Reuse a recorded projection's own verified fold across operations only while its complete signed log, controller and provider match.

Export `createControllerHeadCache` so that callers can share one scope across several checks of one request.
