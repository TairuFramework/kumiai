---
'@kumiai/broadcast': minor
'@kumiai/hub-client': minor
'@kumiai/hub-http': minor
'@kumiai/hub-protocol': minor
'@kumiai/hub-server': minor
'@kumiai/mls': minor
'@kumiai/mls-hub': minor
'@kumiai/mls-rpc': minor
'@kumiai/rpc': minor
---

Adopt the published Kokuin 0.9 and compatible Enkaku and Teikyo runtime dependencies.

Keep MLS controller chains in their current generation after resets, preserving deterministic proof references and history budgets.
Expose currentChainSegment for hosts constructing controller bindings.
Canonicalise authenticated hub DIDs and signed requester and committer fields, including identities with X-Wing keys.
