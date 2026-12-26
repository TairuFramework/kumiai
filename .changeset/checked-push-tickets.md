---
"@kumiai/hub-wake": patch
"@kumiai/hub-client": patch
---

`createExpoSender` checks the shape of the push ticket it receives. A registration is removed only for a ticket that has a status and says `DeviceNotRegistered`. The ticket may be a list of one or a single object.

The `HUB_INFO_INVALID` error for an answer that is not JSON has no `cause`.
