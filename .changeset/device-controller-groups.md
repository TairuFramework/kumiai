---
'@kumiai/device': minor
---

Create, invite into and join unanchored groups with a controller. Bind members through controller grants, management grants or memberships, with direct grants required by default.

Add `renewBinding`, durable renewal settlement and `controllers.renew` for replacement bindings during recovery. Waiting renewals follow late acceptance and competing commits. Renewals lost after a restart or through recovery report their full binding through `commitLost`.

Recovery requester and candidate authorisation callbacks are not included.
