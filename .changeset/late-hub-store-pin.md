---
'@kumiai/hub-client': patch
---

Allow an existing hub adapter to pin its store identity without replacing subscriptions or receivers. Check the current connection and every reconnect before dispatching pinned work. Preserve offline subscription retention and prompt request rejection for pinned adapters. Expose current connection state consistently with lifecycle events.
