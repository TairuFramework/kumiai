# Device layer follow-ups

Open points after the first release of `@kumiai/device` (0.14). The [package README](../../../../packages/device/README.md) documents the limits that apps meet.

## Planned after 0.14

- **Own-device groups.** Groups of one user's devices need anchor extensions, controller and recovery secrets at creation, protocols per group, and a way to extend recovery sealing and admission.
- **Controller approvals.** A commit that waits for a controller signature is not visible through the device. Hosts that move groups with controllers need this.
- **Anchored creator-managed groups.** `device` allows creator-managed groups only without a hub anchor, because anchored peers cannot run `catchUpCommits()`.
- **Native X-Wing.** Add it to `@kokuin/crypto-napi`. The main gain is faster commits in large groups. Measure native ChaCha20-Poly1305 for tunnels at the same time.

## To decide

- **Resending an unanswered `gather` or `request`.** `rpc` could repeat it until its deadline. That hides requests lost right after a membership change, but adds traffic, and responders must recognise repeats.
- **Tunnels after a lost commit reply.** The device ends all tunnels of the group. It could check each member instead.
- **Inviting a listed member.** This rejects with the raw MLS error `signature keys not unique`. An error of its own would be clearer.
- **Plain HTTP over Tailscale.** `allowPrivateHTTP` refuses 100.64.0.0/10, because some internet providers share that range between customers.

## Known gaps in `rpc`

- **Refused direct send.** A direct send that is refused during a background adoption check leaves that protocol's stream broken until the next rebuild. Fix this first if a host meets it.
- **Unsaved cursor for another member's commit.** If saving the cursor fails and the app crashes before the next pass, the peer still strands.
- **Unanswered subscription.** If the hub never answers a subscription while the connection stays up, recovery keeps waiting.
- **Cancelled request.** A `gather` or `request` that ends while its message is being encrypted can still be sent.
- **Reopened topic.** Found by reading: when a topic is released and taken up again with other options during its first subscription, a late step of the first one can replace the new one.
- **`reconcileAdoptions()` during a subscription.** Not reproduced on its own: a call while a commit waits for its controller signature may cost a topic subscription that is in progress.
