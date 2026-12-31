---
"@kumiai/mls-rpc": patch
"@kumiai/device": patch
---

A commit, a rejoin and forgetting a group no longer fail with `GROUP_HANDLE_CONFLICT` when the device saves received messages of the same group at that moment. This affected stores that run transactions side by side, such as Postgres.

Add `holdGroupWrites` to `GroupHandleRegistry`. It lets running saves of received messages finish and holds back new ones until the given function ends. Use it around a transaction that changes the group state. The function must not wait for a read, send or received message of the same group outside its transaction.
