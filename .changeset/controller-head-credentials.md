---
'@kumiai/mls': patch
'@kumiai/mls-rpc': patch
---

Name an authenticated controller head in leaf credentials instead of carrying the controller chain.
Resolve exact heads through the recorded log or an injected host resolver, preserving recorded policy.
Keep unavailable heads distinct from refusals and preserve unprocessed commits.
Count ledger proofs alone in lifecycle history.
Bind registry controller-head resolution to the caller's scope and rebind published handles to the base scope without losing events or adoption state.
