# Hub proof authority - follow-ups

Findings from the exact-epoch read authority work that were reviewed and judged not to block it. None discloses a frame under an unproved node. Two whole-branch reviews raised them, one with the design in hand and one blind.

## Work and cost

- **Pump rescans held rows on every publish.** Rows a DID cannot read are now held rather than dropped. Each live publish on a chain restarts the receive pump at `from = undefined`, so the work per publish grows with the held set. Fix: on a plain trigger with an unchanged generation and expectation, resume from the last scan cursor. Restart only on a proof or a stale expectation - H only grows, so this is safe.
- **Pump re-reads the summary per frame.** The recheck after the credit wait calls `getChainVersion` and `getProof` for every delivered frame. Recheck only when `credit.acquire` actually waited.
- **Legacy fetch scans held rows on reconnect.** The non-chain `fetch` path pages through all pending rows, including held bound rows it then skips. There is no recipient quota, so reconnect cost is unbounded.
- **Test worker oversubscription across packages.** Vitest defaults to `availableParallelism() - 1` workers per package, and turbo runs packages side by side. hub-store is now capped at two workers, which removed its PostgreSQL timeouts. Other packages with timing-sensitive tests (rpc, integration) likely need the same cap.

## Consistency between stores

- Unbound `fetchTopic` messages: the memory store sets `nodeID: null`, the SQL store omits it.
- `hasMore`: the memory store omits it when false, the SQL store always returns it.
- `liveHead` on a non-commit topic with a stale expectation: the memory store throws `InvalidStatementError`, the SQL store throws `StaleViewError`.
- `bindTopics` throws `StaleEpochError` and `SupersededError` with a DID where every other site passes a node ID.

## Disclosure surface accepted by the design

- `liveHead` and `chain.info` report heads of nodes the caller has not proved, to support parent compare-and-swap and adopted tips. Sequence IDs are global, so this is still a position under an unproved node. Revisit if PR 5 does not need it.
- Publishing under an unknown node gives `NodeUnknownError`, under a known unproved node `ProofRequiredError`. Node IDs are chain-public, so the oracle is low value.
- The member publication dedupe key is `(topic, publishID)` without the sender. A different DID with a live proof who learns a publishID gets the original receipt and its own publish is dropped.

## Defence in depth

- The receive gate admits any bound topic for a DID with an epoch proof and relies on bound publishes always carrying `chainID` to route through the pump. Check the frame node at the gate too.

## Documentation and test output

- `packages/hub-server/README.md` links into `docs/agents/plans/next/`, which breaks in the published README and rots when the plan moves. Package READMEs also carry PR 5 and Kubun handoff text that belongs in the plan documents.
- Passing integration runs print push-lane-ended warnings and proof-required refusal stack traces from existing app-lane and recovery fixtures. Capture and assert them in the responsible fixtures.
- Gate logs print `WARNING IO error: Operation not permitted (os error 1)` from the turbo cache under the sandbox. Harmless to test results, but noise.
