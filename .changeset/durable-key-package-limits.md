---
"@kumiai/hub-protocol": minor
"@kumiai/hub-store": minor
"@kumiai/hub-server": minor
"@kumiai/hub-conformance": minor
---

Keep key package fetch limits in the hub store, so they survive restarts and hubs sharing a database share them. `HubStore.consumeQuota` is required: custom stores, and wrappers that list store methods, must add it. `createHandlers` now throws a `TypeError` for invalid `keyPackageFetchLimits`, including `Infinity` and a `windowMs` above one hour.
