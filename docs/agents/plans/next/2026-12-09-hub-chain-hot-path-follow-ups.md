# Hub chain hot path follow-ups

Context: `docs/agents/plans/completed/2026-12-09-hub-chain-hot-path.complete.md`.

1. **Bound fetch client pacing.** Part of Spec H slice 3: the client gains a bound fetch only when slice 3 adds the proof parameter, and that call takes one pacer token. Unbound fetches keep zero-token pacing.
2. **Global sequence ceiling.** Every publish still serialises briefly on the `hub_sequence` row. Revisit only if a benchmark shows it limits throughput after slice 3.
3. **Fence rows are never removed.** `hub_topic_fences` grows with distinct topic IDs. Rows are small; add cleanup with topic purge if growth matters.
4. **CI timing watch.** The ICU Postgres bounded-reads test builds a 1000-node chain inside a 120 s budget. Two Postgres tests (depth-bound conformance, depth eviction alongside trim and purge) timed out once under machine load and passed on rerun. Watch CI times.
5. **Bound subscribe locking.** Bound subscribe still takes the chain `FOR UPDATE`. Shared locking was scoped to member and rendezvous publishes only.
6. **Chain information proof gating.** `chain/info` with nodes loads the whole chain view, including statement bytes, before the server checks for a recorded proof. Check the proof before loading that view where possible.
