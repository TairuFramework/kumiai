---
"@kumiai/device": minor
---

Group snapshots have a new field `registry`: an independent copy of the group's device registry, including the recorded controller log. `StateChange.before` and `StateChange.after` carry it too.
