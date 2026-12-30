# kumiai roadmap

**Created:** 2026-07-23. **Updated 2026-12-27** for the 0.14 release. The backlog was not triaged again in this update.

Goals and sequencing only. Each item links the document that holds the detail.

## Where this repo is

Eighteen published packages share one version band, now 0.14. Releases are manual by decision (2026-07-23).

0.14 adds two larger parts:

- **Hub authorisation.** A hub can verify which members may read and write a group's topics, without learning the member list. See the [summary](./completed/2026-12-22-hub-authorization.complete.md).
- **The device layer.** `@kumiai/device` runs a device's groups, hub connections, joining, recovery, presence and tunnels, including groups managed by their creator or by a controller, with storage from the host app. See its [README](../../../packages/device/README.md) and the [summary](./completed/2026-12-27-device-layer.complete.md).

0.14 needs new hub, anchor and cursor stores. Older data is not migrated.

**1.0 is intended but distant.** The pre-1.0 API milestone is a checklist to consult when a package's surface is already open, not a queue to drain.

## What is open

### `next/`

- [Device layer follow-ups](./next/2026-12-25-device-follow-ups.md)
- [Hub authorisation: activation follow-ups](./next/2026-12-17-spec-h-activation-follow-ups.md)
- [Hub proof authority follow-ups](./next/2026-12-13-hub-proof-authority-follow-ups.md)
- [Hub chain hot path follow-ups](./next/2026-12-09-hub-chain-hot-path-follow-ups.md)
- [Recovery durability follow-ups](./next/2026-12-08-recovery-durability-follow-ups.md)

After 0.14, the messaging layer and own-device groups are the next larger pieces. Neither has a design yet.

### API surface

- [Pre-1.0 breaking API surface](./milestones/pre-1.0-breaking-api.md). Every item costs a `minor` before 1.0 and a `major` after it.
- [Non-breaking API work](./milestones/non-breaking-api.md)

### `backlog/`

Hardening, test hygiene and design questions, best taken while the affected files are already open. Many of these documents are from July, and their line numbers have drifted.

## External dependencies

- **`exportSecret` in hosts.** A host that writes its own `GroupCrypto.exportSecret` wrongly can let a removed member keep reading a rotated topic, and nothing fails loudly. `rpc-conformance` is the check that hosts must run.
- [**The commit-lane `ahead` storm**](./backlog/2026-07-29-commit-lane-ahead-storm.md). The fix belongs to whoever authorises publishing on the commit topic.
- [**ts-mls exports**](./backlog/ts-mls-upstream.md). Check them with each new ts-mls version.
