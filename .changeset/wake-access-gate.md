---
"@kumiai/hub-server": minor
---

Check a device's access before every wake ping, including the trailing one. Bound topics, now including rendezvous topics, need the same proof as reading the frame. Other topics ask the `authorize` hook with `receive/deliver` for each frame, and again for each topic at the end of the debounce window. `createWakeDispatcher` now requires `canWake`, and `count` covers only frames on topics the device may still read. The `wake.schedule` parameter of `createHandlers` is removed.
