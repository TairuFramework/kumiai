---
"@kumiai/device": patch
"@kumiai/hub-client": patch
---

After a network change or resume, `checkHubConnection` also checks the receive stream of HTTP hubs that advertise a heartbeat interval. A silent stream triggers a reconnect even when the hub answers the info request.
