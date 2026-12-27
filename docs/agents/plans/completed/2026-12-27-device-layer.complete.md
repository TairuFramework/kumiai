# Device layer

**Status:** complete for 0.14, 2026-12-22 to 2026-12-27. First PR #200, last feature #256.

## Goal

Kumiai supplied the parts of a group messaging device, but each app had to compose them, including the order of steps around crashes and shutdown. `@kumiai/device` owns that composition. An app supplies an identity, storage and its own protocols. The [package README](../../../../packages/device/README.md) describes the behaviour.

## What was built

- Groups with a local log, on a hub, or anchored to a hub chain, with commits, joining, rejoining, removal, forgetting and recovery.
- Shared hub connections, several addresses per hub, and private HTTP hubs by opt-in.
- Presence and encrypted tunnels between two members.
- Moving a group from the local log to a hub, and between hubs.
- Groups managed by their creator, and groups with a controller: grants, renewal, removal, reset, leaving, and services per group.
- `@kumiai/device-conformance`, the suite for storage implementations.

## Decisions

- **The device owns the lifecycle and the app adds hooks.** A toolkit of parts would leave the difficult ordering to every app.
- **One identity per device.** A hub authenticates each connection per DID, so sharing an instance saves nothing.
- **One storage port, implemented by the app** and generic over its transaction, so app writes and device writes commit together.
- **Hub groups are anchored by default.**
- **Joining is a manual exchange** of a request and an invite. Delivery through a hub can come later with the same steps.
- **Tunnels have their own session keys.** MLS messages share one ratchet per sender, so a long tunnel would stop other members from reading that sender.
- **A hub move is a signed ledger entry**, and members follow by themselves. In a group managed by its creator, only the creator moves it. In a controller group, a management device does.
- **A refused commit that still reaches the hub is installed**, although it was reported as refused.
- **Controller groups:** a ban by a management device is final. A removed management device stays out until a new `add` is recorded, whatever grant it holds.
- **Creator-managed and controller groups are unanchored only**, because anchored peers cannot run `catchUpCommits()`.

## Follow-ups

[Device layer follow-ups](../next/2026-12-25-device-follow-ups.md).
