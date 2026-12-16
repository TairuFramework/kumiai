# Hub receive ownership per connection

Date: 2026-12-15. Status: follow-up PR after activation PR 5 on `feat/spec-h-activation`.

## Problem

`HubClientRegistry.bindReceiveWriter` keeps one receive writer per DID. Binding another writer
for that DID evicts the previous one. Two same-DID devices online together therefore evict each
other. Activation supports these devices online one at a time, each on its own authenticated
adapter connection. A newly connected device takes over.

## Goal

Own receive writers per authenticated connection so same-DID devices can stay online together.
Keep mailbox storage and acknowledgement per DID. Any authenticated same-DID device may
acknowledge a row. Acknowledgement remains final for that DID. Do not duplicate mailbox rows
per device or imply independent per-device delivery guarantees.

## Constraints and design work

- Treat receive ownership as a hub port change. Run both hub-conformance and rpc-conformance
  against real implementations and every double, including authenticated adapters.
- Define connection identity and writer ownership across reconnect, replacement, close and
  disposal. Closing an old connection must not detach another device's live writer.
- Preserve per-connection receive credit and bound-topic proof authority. Define how concurrent
  transmission and per-DID acknowledgement retire outstanding work on other connections.
- Preserve retained pending-row and expiry rules. Reconnect must not revive acknowledged rows.
- Review wake registration, routing and debounce semantics for concurrent same-DID connections.
  Keep existing wake authority and per-DID mailbox acknowledgement unless separately agreed.

## Acceptance

Write failing tests for concurrent authenticated same-DID receivers, reconnect and replacement,
old-writer close, cross-connection acknowledgement, credit, proof-gated held rows and expiry.
Exercise real hub/store/adapter implementations and strict doubles through both contract suites.
Then restore concurrent same-DID device rows in the activation integration matrix, including
protocol/inbox/reply sealing, repeated advances and future-mailbox delivery. Keep alternating
connection coverage as a separate takeover regression. Run both MLS crypto paths.

See the [slice 3 plan](2026-12-09-spec-h-slice-3-peer-integration.md) and
[architecture](../../architecture.md) for activation and contract obligations.
