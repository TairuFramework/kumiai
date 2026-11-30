---
"@kumiai/hub-tunnel": patch
---

Add `createSharedHub` so group peers and directed tunnels can share one host receive lane per DID.
Topic-scoped consumers retain independent acknowledgements and lifetimes, keeping control traffic and directed replies live together.
