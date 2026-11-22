---
'@kumiai/mls': minor
---

Preserve sender and receiver ratchet progress when adopting speculative commits, using constant-time retained resumption-PSK identity checks. Carry adoption writes through state persistence and encode recovery registry state for durable candidates.

For the 0.14 host migration, preserve registry authentication during public recovery tree inspection.
Allow key rotation and retained recovery authentication to carry a per-call yield policy, including `yield: false` within host transactions.

For the 0.14 host migration, forward per-call yield policy when opening retained roster-absence replies and sealing recovery verdicts.
Scope yield-observation spies to individual tests so recovery fixtures retain the ordinary scheduler outside each witness.
