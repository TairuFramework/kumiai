---
'@kumiai/rpc': minor
'@kumiai/mls-rpc': minor
'@kumiai/rpc-conformance': minor
'@kumiai/device-conformance': minor
---

Commits can have the kind `renew`, for a commit that replaces the leaf of its own author. A lost renewal calls `onLostMembership` and hands back no tokens.

Hosts that store or switch over `CommitKind` must accept `renew`. The conformance suites store entries of this kind.
