---
"@kumiai/hub-client": patch
---

Treat FORBIDDEN, UNAUTHORIZED, HUB_AUTHORIZATION_DENIED and Enkaku ACCESS_DENIED (EK02) connection and subscription recovery failures as terminal. Cancel reconnect timers, close receive subscriptions and surface the original denial on the disconnected status event. Export the shared isAccessDenied predicate and preserve backoff retries for transient failures.
