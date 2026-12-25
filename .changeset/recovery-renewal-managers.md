---
"@kumiai/mls": minor
"@kumiai/mls-rpc": minor
---

Recovery accepts a renewed binding from a controller member that joined after the device's own state. A renewed binding is now checked against the own group and the recovered group, and a reply behind the own tree time is refused when the own group does not know the member yet.

The `recoveryBinding` request has a new field `recorded` with the controller head and generation of the group that asks. `@kumiai/mls` exports `recordedController` and `RecordedController` to read them from a group.
