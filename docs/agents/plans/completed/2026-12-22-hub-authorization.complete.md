# Hub authorisation

**Status:** complete, 2026-12-07 to 2026-12-22, part of 0.14. Main PRs: #141 (chain primitives), #160 (exact-epoch reads), #163 (activation), #189, #190 and #192 to #195 (wake, discovery, default policy).

## Goal

A hub used to authorise every topic action for any authenticated DID, and a removed member kept every topic ID it ever derived. The hub now enforces MLS membership without learning the roster.

Each MLS epoch, members derive a signing key from the MLS exporter. Each accepted commit publishes the next epoch's public key, signed by the current one. The hub verifies that chain and the members' proofs. It stores only public keys and signatures.

Current behaviour is described in the [app lane](../../../reference/app-lane.md), [lanes and retention](../../../reference/lanes-and-retention.md), the [architecture](../../architecture.md) and the package READMEs. This summary keeps the decisions and their reasons.

## What was built

- **`hub-chain`:** identifiers, key derivations and seven signed statements, shared by the hub and MLS sides. Neither side depends on the other.
- **Hub:** chains, topic binding, proofs, rotations and controller adoption, checked before the host hook and stored in the same transaction as the messages.
- **Peers:** `createHubAnchoredGroup` creates such a group, and the ordinary `createGroupPeer` runs it. Commits carry signed rotations, and crash replay sends the exact same bytes.
- **Recovery:** a current member signs a permission, valid for 600 seconds, for a one-use key that the returning member holds. `RecoveryJournal` is required for every group.
- **Other topics:** topics outside a chain are refused without a host hook. Discovery topics have an owner rule and quotas, wake checks read access before each ping, and key package limits are stored.

## Rejected approaches

- **Rosters at the hub.** The hub would learn every member and group link.
- **Host policy only.** No host has the evidence, and the default would stay open.
- **One linear chain.** A commit that members refuse would strand the group. A tree isolates refused branches until the group adopts one.

## Decisions

- **Adoption.** A child epoch is adopted when a DID other than the committer proves it and had also proved the parent, or when the group's controller key signs it. The controller is needed when a commit leaves no such witness.
- **Read access is possession.** A DID reads exactly the frames of epochs that it proved. A removed member keeps those, and a member that is added again does not get the interval it missed. An earlier version selected one epoch per DID and lost frames.
- **Publications name their sealing epoch**, and retries keep it with the same bytes.
- **The controller key** is a dedicated key per group and never enters kumiai: the host signs through a port. The anchor fixes the first key. Later keys are a list of at most 64 signed handovers in MLS group state, so joiners need not trust the hub.
- **In a controlled group, any member may commit a controller change** that carries a valid signature by the current key, because such groups have no admin registry.
- **No reopening of a superseded epoch.** MLS state cannot roll back. A lockout by an insider is reported to the host, and the group is created again.
- **Controller duties are stored before publication** and cleared only when the hub shows the result. A failed lookup never clears one.
- **Only authenticated hub status shows that a branch lost.** Sequence order never does.
- **Recovery proves the new epoch only after confirmation and adoption**, and the unconfirmed handle is never stored.
- **The hub fails closed.** Unreadable chain state refuses the action, and a bound topic never falls back to the host hook.
- **The global sequence counter stays** the ordering authority. Publishing reads a fixed number of rows, whatever the chain length.
- **One receive connection per DID.** Each device needs its own DID.
- **Discovery is opt-in and needs a subscribed owner**, so the hub stores no dead letters.
- **No ready-made open hook.** A host that wants open topics writes `authorize: () => true`.

## Accepted limits

- The hub stores which DIDs belong to which chain. Transport DIDs per group would remove that link and need their own design.
- Recovery requests show the hub the group ID and the requester's identity document.
- The hub also sees epoch numbers, commit times, the number of DIDs that proved, and who submits controller statements.
- Rows held for members who have not proved an epoch have no quota per recipient.
- A mailbox message can be lost when its recipient passes the epoch before opening it.
- The receive channel is not signed. Hosts must check a new hub DID before they approve it.
- Restoring an old hub backup makes old epochs live again. Peers detect this and stop publishing.
- An offline device is woken by the commit that starts an epoch, and by nothing else in that epoch until it has applied the commit.
- A device cannot unsubscribe from an inherited subscription that the hub refuses later.

## Follow-ups

- [Activation](../next/2026-12-17-spec-h-activation-follow-ups.md)
- [Proof authority](../next/2026-12-13-hub-proof-authority-follow-ups.md)
- [Hot path](../next/2026-12-09-hub-chain-hot-path-follow-ups.md)
- [Recovery durability](../next/2026-12-08-recovery-durability-follow-ups.md)
