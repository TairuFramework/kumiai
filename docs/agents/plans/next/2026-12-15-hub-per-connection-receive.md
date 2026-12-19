# Hub receive ownership per connection

Date: 2026-12-15. Status: open; follow-up PR after activation PR 5 (`feat/spec-h-activation`).

## Problem

`HubClientRegistry.bindReceiveWriter` keeps one receive writer per DID, so two same-DID devices
online together evict each other. Activation supports them one at a time.

Restarting a client under the same DID within milliseconds can hit the same eviction. The host's
`resync()` then rejects once with "Lifecycle connection changed" or "Proof context changed", and the
adapter reconnects by itself. The activation test fixture waits for its receive writer to bind, which
hides this window. Remove that wait as part of this work.

## Goal

Own receive writers per authenticated connection. Mailbox rows and acknowledgement stay per DID:
any same-DID device may acknowledge, and acknowledgement is final for that DID. No per-device rows
or delivery guarantees.

## Open design items

- A hub port change: run hub-conformance and rpc-conformance against real implementations and
  every double, including authenticated adapters.
- Connection identity and writer ownership across reconnect, replacement, close and disposal.
  Closing an old connection must not detach another device's writer.
- Per-connection receive credit and bound-topic proof authority; how per-DID acknowledgement
  retires work outstanding on other connections.
- Retained pending-row and expiry rules. Reconnect must not revive acknowledged rows.
- Wake registration, routing and debounce under concurrent same-DID connections, keeping current
  wake authority unless separately agreed.

## Acceptance

Failing tests first: concurrent same-DID receivers, reconnect and replacement, old-writer close,
cross-connection acknowledgement, credit, proof-gated held rows and expiry, on real
hub/store/adapter and strict doubles. Then restore concurrent same-DID rows in the activation
integration matrix (protocol/inbox/reply sealing, repeated advances, future-mailbox delivery),
keep alternating connections as a takeover regression, and run both MLS crypto paths.

See the [slice 3 plan](2026-12-09-spec-h-slice-3-peer-integration.md).
