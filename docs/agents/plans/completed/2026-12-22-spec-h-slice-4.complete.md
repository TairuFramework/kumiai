# Spec H slice 4: wake, discovery, default hub policy, key-package counters

Slice 4 closes the last four hub access gaps left by slices 1 to 3. A device could be woken for a frame it may not read. Discovery topics had no owner rule and no quota. A topic the hub knew nothing about was open unless the host supplied a hook. Key-package limits reset on restart and were counted per process. It shipped as six PRs, #189, #190, #192, #193, #194 and #195, merged 2026-12-21 to 2026-12-22. The source design is section 6 and rulings 5 and 6 of `docs/agents/plans/completed/2026-12-08-spec-h-hub-authorization.complete.md`.

## What was built

- **Counters (#189).** `HubStore.consumeQuota` is a required port method, implemented in the memory store, SQLite and Postgres with migration 7, and covered by hub conformance. Key-package fetch limits use it, so they survive restarts and are shared between hub processes on one store.
- **Wake gate (#190).** One topic policy module decides reads for delivery and wake. The wake dispatcher runs every check, first and trailing, through a required `canWake`, and makes a last check immediately before each send.
- **Discovery (#192).** `discoveryTopic` moved to `@kumiai/hub-protocol`. A hub opts in with the `discovery` option. The hub records the owner on its first subscribe (migration 8), and then only the owner may subscribe, fetch, receive or be woken. Non-owners may publish only through `allowSender`, the quotas, a subscribed owner and mailbox retention.
- **Topic refusals (#193).** Refused subscribe and fetch on unbound topics fail with `HUB_TOPIC_DENIED` (`TopicDeniedError`). The hub-client adapter drops a refused topic without retry and stays up for its other topics. rpc and mls-hub treat the code as a permanent refusal.
- **Explicit hooks in tests (#194).** Every test hub that uses unbound topics on purpose passes `authorize: () => true`. Fixtures forward `authorize` and never default to allow.
- **Default deny (#195).** With no `authorize` hook, unbound topics refuse `publish` (`EK02`), `subscribe` and `topic/fetch` (`HUB_TOPIC_DENIED`) and `receive/deliver`, and therefore wake. Every other action stays allowed.

## Design decisions

- **Topic class order.** Bound, then discovery, then other unbound. The host hook is never asked about bound or claimed discovery topics.
- **Unanchored groups get no exception.** They need a host hook under default deny, with no warning mode. Kubun and Yosura now pass explicit hooks (kubun#308, yosura#215).
- **No open-hub helper.** A host that wants open topics writes `authorize: () => true`. The hook signature did not change.
- **Hook advice.** A hook should refuse the four topic actions on topics it does not recognise, and allow any action it does not recognise, so that a new non-topic action is not refused by an older hook.
- **Discovery is opt-in and needs a subscribed owner**, so the hub never stores dead letters. Every refusal reason gives the same open refusal.
- **Counters are a required port method.** An optional one would let a store silently keep the old reset. Windows are fixed, on the store's wall clock, and `purge` removes rows over two hours old.
- **One refused topic never ends the adapter.** A first subscribe that is refused rejects the call without emitting an event. A refused connection still ends it.

## Accepted residuals

- An inherited subscription refused later cannot be unsubscribed, because there is no generation and the lookup subscribe is refused. The earlier code could not either.
- A pending removal whose lookup subscribe is permanently refused retries on each flush. This predates the slice.
- An offline device is woken by the commit that starts a new epoch, and by nothing else in that epoch until it has applied the commit and proved the epoch. Hosts must run catch-up in the background, as `docs/reference/wake-notifications.md` says.
- Kubun's own hub store throws `ChainsUnsupportedError`, so anchored groups cannot run on it, and Sakui's relay needs a hook until that store is retired.

## Status

Complete. All six PRs are merged. Kubun and Yosura tested against the default-deny PR and needed no further change.
