---
'@kumiai/rpc': patch
'@kumiai/rpc-conformance': patch
---

Add durable controller adoption ports, security notices and a standalone coordinator.
Reconcile journal, MLS history and hub evidence before requesting signatures or clearing duties.
Keep signing outside the peer lane, revalidate before submission and retry pending work with bounded backoff.
Scope obligations to their hub audience and drain started operations safely during disposal.
Add reusable adoption store and durable controller signer contract suites.
