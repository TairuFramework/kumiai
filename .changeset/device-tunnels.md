---
'@kumiai/device': minor
---

Open direct encrypted sessions between two members of a group that carry any `@enkaku` protocol. `createDevice({ tunnels })` names the protocols, with `serve` and an optional `accept` for incoming tunnels. `group.tunnel({ protocol, memberDID, signal })` returns a transport for an `@enkaku/client`. `device.refreshTunnels()` asks `accept` again and ends sessions that are no longer allowed. A tunnel needs a group with a hub, and the hub's `authorize` hook has to allow unbound mailbox topics, also for anchored groups. Tunnel errors have reasons in `DeviceErrors`, and `TunnelClosedError` and `TunnelRefusedError` also have a short `detail`.
