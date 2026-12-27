---
"@kumiai/hub-client": patch
"@kumiai/hub-tunnel": patch
"@kumiai/rpc": patch
---

Handle and report failures that were silent or unhandled before.

An `onEvent` or `onSessionEnd` callback that throws or rejects no longer stops a hub tunnel. The error goes to the logger, or to the console if logging is not set up.

A peer-scoped hub view handles a hub subscription that fails to close.

When the group lane rejects or throws before an adoption notice is delivered, the peer now passes that error to `onError`, and the original error is kept.
