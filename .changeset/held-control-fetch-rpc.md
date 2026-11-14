---
'@kumiai/rpc': patch
---

Suspend buffered control fetches during safety holds, including replay, ingress and retries.
Keep pending demand and resume intake only after a proven safety release.
