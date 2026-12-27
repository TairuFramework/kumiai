---
"@kumiai/hub-client": minor
---

Change onAccessDenied to return Promise<boolean>. A true decision reconnects after the host updates credentials or the hub audience. Preserve topics, proof factories, receive subscriptions and reconnect backoff. Quiesce the refused connection during the decision, ignore stale denials, and allow disposal without waiting for the host. False, runtime undefined, handler errors and absent handlers remain terminal.
