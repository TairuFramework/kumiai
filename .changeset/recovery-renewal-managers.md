---
"@kumiai/mls": minor
"@kumiai/mls-rpc": minor
---

Recovery accepts a renewed binding from a controller member that joined after the device's own state. The recovered group judges a renewed binding in full, so the binding may also name a newer controller head or rest on a renewed lease. The own group checks that it keeps the identity and the controller and is not older than the own leaf.

A reply is refused without ending the attempt when the recovered group does not know the granting member yet, or when its tree time is behind the own one. The binding is kept for the next reply.

The `recoveryBinding` request has a new field `recorded` with the controller head and generation of the group that asks. `@kumiai/mls` exports `recordedController` and `RecordedController` to read them from a group.
