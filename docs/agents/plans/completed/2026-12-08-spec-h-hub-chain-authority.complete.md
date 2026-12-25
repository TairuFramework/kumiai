# Spec H slice 2a: hub chain authority (complete)

Slice 2a of Spec H gives the hub durable, transactional chain authority. The hub registers chains, binds topics to them, records proofs, accepts rotations and adopts children, and enforces those rules on bound topics. Unbound topics keep the host authorise hook and their earlier behaviour. The spec and the remaining slices (2b path-scoped reads, 3 peer binding, 4 wake and discovery) are in `docs/agents/plans/completed/2026-12-08-spec-h-hub-authorization.complete.md`.

## What was built

- `@kumiai/hub-protocol`: chain records, nine new non-terminal error codes, and pure chain rules (`src/chain-rules.ts`) that both stores share. Five wire procedures: `hub/v1/chain/{register,bind,prove,info,control}`. Publish gains optional `rotation`, `handover`, `delegation` and `proof`. Subscribe and topic fetch gain optional `proof`.
- `@kumiai/hub-store`: migration `3-hub-chain` with chain, node, binding, proof, proof-history, handover, nonce and path-head tables. `HubStore` gains ten chain methods (a port change).
- `@kumiai/hub-server`: the memory store implements the same methods. A chain layer (`src/chain.ts`) verifies signed statements before the store rules run. `createHandlers` now requires `serverDID`.
- `@kumiai/hub-client`: `registerChain`, `bindChain`, `proveChain`, `chainInfo` and `controlChain`.
- `@kumiai/hub-conformance`: `testHubChainConformance`. It runs on memory, frozen memory, SQLite, Postgres and an ICU-collated Postgres database.
- An over-the-wire integration test drives registration, binding, proofs, rotation with handover, witness and controller adoption, and a stale publish.

## Design decisions

- Time is Unix seconds. A proof's `issuedAt` must be within 300 s of the hub clock. A delegation needs `now <= notAfter <= now + 900`.
- A witness is a DID that has ever proved at the exact parent. The committer is never a witness.
- Node state is `live`, `superseded` or `dead`. Adopting a child supersedes the parent and kills every sibling subtree in one transaction.
- The rotation head for a publish from `p` is the highest commit frame tagged `p`, else `p`'s accepted sequence, else `null` at the root. Heads live in `hub_chain_heads`, keyed by chain and node, so they survive trim and do not depend on database collation.
- The current controller key lives on the chain row. Every adoption recomputes it from the adopted path. With no handover on that path, it returns to the initial controller key, so a dead branch's handover dies with the branch.
- `controllerSeq` increments only on a controller adoption.
- A rotation is replayed by `(chainID, publishID)`. A replay returns the original sequence only when the signed bytes and the issuer match. Replay runs before the host hook, the limiters, attribution and fan-out.
- Every rotation publish carries `publishID` and `expectedHead`, and is always stored with `log` retention.
- Node records keep the delegation, so a delegated node stays verifiable from genesis.
- The hub fails closed. A failed binding read, a missing chain row, or a topic bound while an unbound write was in flight refuses the request. A bound topic never falls back to the host hook.
- Every SQL chain transaction locks the chain row first, then the topics in sorted order. Postgres serialises topics with transaction advisory locks, so no permanent row is written. Memory chain methods never await between a check and its write.
- Interim reads: until slice 2b, any recorded proof on the chain authorises reads of a bound member or commit topic. This is incomplete path security, so peer binding (slice 3) must not ship before 2b.
- Rate limits: the five chain procedures and bound publish, subscribe and fetch consume the per-DID budget before chain checks. Unbound publish and subscribe consume it after the host hook, and unbound fetch stays free, as before.

## Follow-on work

- `docs/agents/plans/next/2026-12-08-hub-chain-hot-path.md`: bound actions load the whole chain under a lock, and registration fences hub-wide sequence rows. This must land before slice 3.
- `docs/agents/plans/backlog/2026-12-08-memory-store-publish-dedup.md`: the memory store dedups unbound publishes globally, but SQL dedups them per topic.
- `createMemoryStore({ now })` takes milliseconds, while `createHub` and `createHandlers` take seconds. A mixed-up clock fails closed.

## Status

Complete. Slice 2b (path-scoped reads) needs its own plan.
