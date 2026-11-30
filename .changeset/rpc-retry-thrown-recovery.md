---
"@kumiai/rpc": patch
---

Schedule the automatic recovery retry when a recovery attempt throws (`onRecovery` reason `error`), as `no-responder`, `deadline` and `unconfirmed` already do. A peer stranded by an `ahead` or `fork-losing` frame has already stepped past that frame, so before this fix a quiet group never asked again and the peer stayed stranded. A `recover()` call that throws now also schedules the retry.
