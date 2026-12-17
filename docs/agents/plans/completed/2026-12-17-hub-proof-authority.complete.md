# Exact-epoch read authority at the hub

A hub PR before Spec H slice 3 activation, merged as #160. One problem caused four failures: the hub used a single node selected per DID in place of every epoch key that DID had proved. That stamped the wrong node on a second device's publications. It also hid winning sibling commits after an adoption and granted frames for unproved epochs between two proofs. Frames that were not yet visible were acknowledged away for good.

## What was built

- Read authority is the set H of nodes the DID has proved, per audience and chain. Adoption never removes a node from H. A bound frame is readable only when its tagged node is in H. No ancestor, descendant or epoch interval grants more.
- A member publication declares its sealing `node`. The hub requires that node to exist, to be in H and to be live, inside the insert transaction. A commit frame is tagged with its rotation parent.
- Fetch takes an optional `node` filter. Metadata (`head`, `oldest`, `gap`) applies the same filter before pagination.
- A durable maximum removed position per `(topicID, nodeID)` replaces bound tombstones and their ageing floor.
- `ChainProofRecord` carries `epochProven` and `revision` in place of first and latest node. Read scopes and path classification are gone. The store resolves H itself.
- Pending rows that are not yet proved stay queued. A new proof restarts the pending scan from the beginning.

## Design decisions

- **Possession, not selection.** This replaced Spec H ruling 7 and removed the ancestor cut. A removed member keeps the frames of nodes it proved, and a re-admitted member loses the unproved interval.
- **Rotation CAS uses the explicit parent's head** from `chain.info`. It never uses `liveHead` or the head of a normal fetch.
- **Breaking wire and store contracts with fresh stores.** There is no migration and no legacy fallback.
- **No hard per-recipient quota on held rows.** Storage is bounded only by deletion policy and input limits. This residual is accepted.
- **The mailbox guarantee is unchanged.** A directed message can still be lost if its recipient passes the epoch before opening it.
- **Peer-side prerequisites went to PR 5:** node-qualified cursors, adoption-based sibling handling, sealing-node capture and the installed-node status watcher. See `docs/agents/plans/completed/2026-12-17-spec-h-slice-3-pr-5-activation.complete.md`.

## Follow-on work

- `docs/agents/plans/next/2026-12-13-hub-proof-authority-follow-ups.md`.

## Status

Complete.
