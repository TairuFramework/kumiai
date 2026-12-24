---
"@kumiai/hub-tunnel": patch
---

Release a write that still waits on the hub when its tunnel is torn down. Before, closing a tunnel while the hub did not answer a publish or a subscription waited for the hub request to end.
