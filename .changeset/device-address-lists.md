---
'@kumiai/device': minor
'@kumiai/device-conformance': patch
'@kumiai/device-testing': patch
---

Follow hubs across network addresses, preferring the last verified working address.
Keep identity refresh and store verification on the refused address, and isolate each registry opening to one lease.
Extend the storage port and its conformance suite with independent durable address hints.

Add bounded networkChanged() checks, shared registry health checks, and generation-based lookup invalidation.
Add stable hubAliasURL() names and refuse unmapped .invalid addresses before requests.
