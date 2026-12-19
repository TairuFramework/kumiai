---
'@kumiai/rpc': patch
---

Finish a pending recovery whose place in the commit log the hub has already deleted. Before, the recovery record stayed open forever and the device could neither commit nor recover. The device now completes the recovery if it had already adopted it, and otherwise drops it and can recover again. Anchored groups were not affected.
