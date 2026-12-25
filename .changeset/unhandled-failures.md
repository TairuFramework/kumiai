---
"@kumiai/hub-client": patch
"@kumiai/hub-tunnel": patch
"@kumiai/rpc": patch
---

Handle and report failures that were silent or unhandled before.

An `onEvent` or `onSessionEnd` callback that throws or rejects no longer stops a hub tunnel. The error goes to the logger, or to the console if logging is not set up.

A hub tunnel also closes a hub subscription that has its own `return()` but no `return()` on its iterator. A peer-scoped hub view closes its subscription once and handles a close that fails.

When the group lane rejects or throws before an adoption notice is delivered, the peer now passes that error to `onError`, and the original error is kept.
