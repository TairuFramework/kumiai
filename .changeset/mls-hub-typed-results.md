---
'@kumiai/mls-hub': minor
---

Use the typed results of `@sozai/result` 0.3. `ensureStocked` and `ensureProvisioned` still give an `AsyncResult` with the same values and errors, but its methods changed: check `ok` instead of calling `isError()`, and call `orThrow()` instead of reading `value`.
