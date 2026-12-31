---
"@kumiai/device": patch
"@kumiai/device-conformance": patch
"@kumiai/device-testing": patch
---

Run the waiting retries, checks and limits of a device in a `device` scope of the scheduler of its runtime, so that they are listed in `pending()` and end with the device. The delays do not change. Report every status of a hub connection as `hubStatus`, also when the settlement of a group opened the connection. Export `DeviceHandlerMap`, the type of the handlers of a group.
