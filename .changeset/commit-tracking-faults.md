---
"@kumiai/rpc": patch
"@kumiai/rpc-conformance": patch
---

Keep the commit cursor correct in two rare cases.

A commit whose companion data cannot be decoded is now treated like a commit with missing ledger entries: the peer moves on, remembers that it skipped a change, and `catchUpCommits` reports `stranded` until a recovery. Before, it could report `current`.

After a crash between installing a commit and saving its cursor, the peer can now finish saving the cursor when the anchor store or the commit journal identifies the installed step. The pending record in the anchor store gains an optional `cursor` field. Hosts that validate stored records must accept it.
