---
"@kumiai/hub-server": minor
---

Check a device's access before every wake ping, including the trailing one. Bound topics need the same proof as reading the frame, and other topics ask the `authorize` hook with `receive/deliver`. `createWakeDispatcher` now requires `canWake`, and `count` covers only frames on topics the device may still read. The `wake.schedule` parameter of `createHandlers` is removed.
