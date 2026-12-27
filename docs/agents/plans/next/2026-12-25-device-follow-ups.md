# Device layer follow-ups

Open points after the first release of `@kumiai/device` (0.14). The [package README](../../../../packages/device/README.md) documents the limits that apps meet.

## Planned after 0.14

- **Subscription retries.** A subscription that keeps failing is given up after a few attempts, and one that the hub never answers does not show in `group.health()`. Both need one design for retries, limits and health.
- **Anchored groups.** `device` allows creator-managed and controller groups only without a hub anchor, because anchored peers cannot run `catchUpCommits()`. Anchored controller groups also need a way to show commits that wait for a controller signature.
- **Own-device groups.** Groups of one user's devices still need a design on top of controller groups.
- **Native X-Wing.** Add it to `@kokuin/crypto-napi`. The main gain is faster commits in large groups. Measure native ChaCha20-Poly1305 for tunnels at the same time.

## To decide

- **Resending an unanswered `gather` or `request`.** `rpc` could repeat it until its deadline. That hides requests lost right after a membership change, but adds traffic, and responders must recognise repeats.
- **Tunnels after a lost commit reply.** The device ends all tunnels of the group. It could check each member instead.
- **Plain HTTP over Tailscale.** `allowPrivateHTTP` refuses 100.64.0.0/10, because some internet providers share that range between customers.

## Known gaps in presence

- **Clock after a crash.** After a crash, a device that no longer uses `servicesFor` can reuse a presence time.
- **Several filtered groups.** Announcements can repeat when `servicesFor` filters more than one group.

## Known gaps in `rpc`

- **Unanswered commit log subscription.** The check of the commit log before queued app messages are sent has no time limit, so they wait while the hub does not answer.
- **`reconcileAdoptions()` during a subscription.** Not reproduced on its own: a call while a commit waits for its controller signature may cost a topic subscription that is in progress.
