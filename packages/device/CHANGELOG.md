# @kumiai/device

## 0.14.0

First release: groups, storage and hub connections for one device identity.

- `createDevice` runs local and hub groups over one storage port, with transactional hooks, durable delivery and restart recovery.
- Groups: create, invite, join, rejoin, remove, forget, `catchUp`, `recover` and `health`.
- Hubs: `setHub` moves an unanchored group from the local log to a hub or between hubs, and every member follows. A device can use several addresses and local networks (`networkChanged`, `checkHubConnection`), and private HTTP hubs by opt-in.
- Presence profiles, with member listing and live queries.
- Tunnels: direct encrypted sessions between two members for any `@enkaku` protocol.
- Creator-managed groups: only the creator invites and changes roles or the hub.
- Controller groups: join through controller or management grants, renew bindings, remove members or management devices, reset, leave, and choose services per group with `servicesFor`. These groups are unanchored only.
- Every error has a `KM` code and a reason in `DeviceErrors`.
