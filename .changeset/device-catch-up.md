---
"@kumiai/device": minor
---

Add `group.catchUp()`, which reads the commit log to its end and returns `current` or `behind`. A result always covers the commits that the hub held when the call was made. A group that cannot follow its log any more starts its automatic recovery, also when it is not managed by its creator. Anchored groups reject with `GROUP_OPERATION_UNSUPPORTED`.
