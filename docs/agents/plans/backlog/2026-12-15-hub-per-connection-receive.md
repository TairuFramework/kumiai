# Several devices online under one DID

Date: 2026-12-15. Updated: 2026-12-19. Status: deferred. Each device has its own DID, so no
consumer needs this.

## Today

The hub keeps one receive connection per DID. A second one evicts the first, and both adapters then
keep reconnecting. Established subscriptions lose no messages, because the hub stores deliveries
per DID. `tests/integration/test/hub-adapter-eviction.test.ts` pins this.

Restarting a client under the same DID within milliseconds can hit the same eviction. The host's
`resync()` then rejects once with "Lifecycle connection changed" or "Proof context changed", and the
adapter reconnects by itself. The activation test fixture waits for its receive lane to bind
(`openReceiveLane`), which hides this window.

## What support would need

- **Receive connections.** An optional receiver ID on `hub/v1/receive`, so a reconnect replaces only
  its own connection, with a cap per DID.
- **Acknowledgement.** Same-DID devices share an inbox and acknowledge each other's frames. The hub
  reads chain-bound frames from the store just before sending, so the first acknowledgement can
  remove a frame before another device gets it. The hub would have to keep a frame until every
  connected device has acknowledged it, disconnected or timed out.
- **Own messages.** The hub never delivers a frame to its sender's DID, and the app lane skips frames
  from its own DID. One device would not see what another sent.
- **Directed requests.** Every connected device would run the handler for a request to the DID.
- **Subscriptions.** They belong to the DID, so one device can unsubscribe a topic for the others.
- **Wake.** Registrations are per DID.

This changes the hub port, so both contract suites must run against real implementations and doubles.
