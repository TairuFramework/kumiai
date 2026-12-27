# MLS engine, group state and group workflows

**Status:** complete, 2026-12-01 to 2026-12-06, part of 0.14. Main PRs: #125 and #126 (registry), #128 (registry split), #131, #132 and #134 (group workflows).

## Goal

Move the generic MLS state and group code that Kubun carried into kumiai, and keep `ts-mls` behind one module, so that a later engine change needs no breaking change for hosts. Engine state never ports between libraries: such a move would run over the wire, as a rejoin.

## What was built

- **Group state codec** in `mls`: serialise, restore and merge, with a kumiai-owned envelope (version 4).
- **Engine module** in `mls`: every `ts-mls` call is in `src/engine/`, enforced by a lint rule, and no public type comes from `ts-mls`. `ts-mls` moved to 2.0.0.
- **`GroupHandleRegistry`** in `mls-rpc`, with handle access and crypto on top. Hosts supply transactions, storage and hooks through ports, checked by conformance suites.
- **Group workflows:** the recovery driver in `rpc`, and commit builders and lifecycle publishers in `mls-rpc`.
- **[MLS standards mapping](../../../reference/mls-standards-mapping.md)**, from each kumiai addition to its RFC 9420 or draft counterpart.

Kubun adopted each part and deleted its own copy, except for creating groups and joining by Welcome. That part was not moved, because almost all of it is host work.

## Decisions

- **Ports, not redesigns.** Behaviour stayed the same as in Kubun, apart from defects found in review: for example, a deleted group cannot be revived at an old epoch, and a failed delete publishes no tombstone.
- **Old stored groups are refused**, never migrated.
- **Standalone Add and Update proposals are refused** at receipt, restore, commit creation and commit processing. Otherwise a commit could deny a device and add it again through a pending proposal.
- **The HPKE label was wrong** since June: `shared_secret` instead of `eae_prk` (RFC 9180). Tests between kumiai peers hid it. Tests against a separate stock `ts-mls` peer found it and now stay in the suite.
- **`mergeReceiveState` refuses** states of another member, group, epoch or fork, and never restores a consumed reservation.
- **Dispose guards the receive path instead of draining it**, because draining host callbacks can deadlock.
- **Host callbacks receive the registry as `this`.** Two tests pin that.
- **A host's `adopt` callback replaces the default installation of a commit**, so the host can do everything in one transaction.
- **`rpc` never imports `mls`.** Publishers take a commit callback instead of choosing a peer.

## Constraints for later work

- A Welcome for a group that the device already holds needs a strictly newer epoch.
- `processWelcomeFromSources` releases the stored private bundle as soon as decryption succeeds, so it must not back a flow whose storage can still fail.
- A cold read inside a transaction puts the restored state into the shared cache before the commit. A rollback can leave it there. Keeping it private until the commit was tried and reverted, because a consumed frame could then decrypt again.

Engine and post-quantum research: [backlog](../backlog/2026-12-02-mls-engine-and-ciphersuite-research.md).
