---
"@kumiai/hub-client": patch
---

During connection and subscription recovery, treat `KM04 AUTHORIZATION_DENIED`, `EK04 ACCESS_DENIED`, `EK03 TOKEN_EXPIRED` and a local `EK09 REPLY_IDENTITY_MISMATCH` as terminal. Cancel reconnect timers, close receive subscriptions and surface the original denial on the disconnected status event. Export the shared isAccessDenied predicate and preserve backoff retries for transient failures.
