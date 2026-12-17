# Hub proof authority - follow-ups

Findings from the exact-epoch read authority work that remain open. None discloses a frame under an unproved node. Performance, store consistency, sender-scoped replay, the receive-gate node check, README process text and integration diagnostics were fixed in the same change.

## Disclosure surface accepted by the design

- `liveHead` and `chain.info` report heads of nodes the caller has not proved, to support parent compare-and-swap and adopted tips. Sequence IDs are global, so this is still a position under an unproved node. PR 5 (#163) uses both: rotation CAS reads the parent head through `chain.info`, and rendezvous-only recovery reads the adopted tip through `liveHead`. The disclosure stays.
- The hub has no hard per-recipient quota on held pending rows. Removed and offline members can accumulate rows until deletion policy removes them. A quota or a proof-age subscription policy would be separate work.
- Publishing under an unknown node gives `NodeUnknownError`, under a known unproved node `ProofRequiredError`. Node IDs are chain-public, so the oracle is low value.

## Test infrastructure

- hub-store, rpc and the integration suite are capped at two Vitest workers, because eleven workers per package under turbo overloaded the host. mls-rpc showed a slowdown under the gate but no timeout, so it is uncapped. Revisit the caps if gate duration matters more than timing stability.
- Gate logs print `WARNING IO error: Operation not permitted (os error 1)` from the turbo cache when run under the agent sandbox. Harmless to test results.
