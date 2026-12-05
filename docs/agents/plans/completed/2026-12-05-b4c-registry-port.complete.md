# B4c group handle registry port

**Status:** complete

## Goal

Move the group handle registry, its handle-access adapter and its crypto fast path from Kubun into `@kumiai/mls-rpc`. Kubun can then delete its copy and adopt the kumiai one.

## What was built

- `GroupHandleRegistry<TScope>` in `@kumiai/mls-rpc`. It is a behaviour-exact port of Kubun at `4e711835`, apart from the divergences listed below.
- New ports carry every host-specific step:
  - `GroupStateScopes<TScope>` is a passthrough over the host's transaction scope, never a wrapper.
  - `GroupStateStore.saveOpened` is the missing store call.
  - `GroupStateHooks<TScope>` covers save, seed and delete, including `beforeDelete`.
  - `GroupStatePrecondition<TScope>` replaces the host recovery-head check.
  - `settled(groupID)` and `refresh(groupID)` are public.
  - `beforeWrap` is on the crypto fast path.
- The handle-access adapter and `createRegistryGroupCrypto` sit on top. The dependency runs one way: registry, then access, then crypto.
- `GroupHandleRegistryDisposedError` is a new exported error. A receive that completes after dispose throws it, never returns plaintext, and the frame stays deliverable once after restart.
- Doubles live in `@kumiai/mls-rpc-testing`. `createMemoryGroupStateStore` moved there from `rpc-conformance` (breaking).
- `@kumiai/rpc-conformance` gained a `GroupStateScopes` suite, including a read-your-writes clause. The crypto, pending-crypto and GroupMLS conformance suites now also run over the registry.
- Tests were ported by behaviour against the ports. Only cases that are not specific to Kubun moved. Kubun keeps its commit-journal adoption tests.

## Key decisions

- Port exactly. The pinned source wins over the brief. Each assertion keeps its place in the flow, and call arguments that equal the defaults are still passed.
- No Kubun concept enters package code, tests, doubles, README or changeset. Only the adoption brief names Kubun.
- The final whole-branch review found defects inherited from the source. They were fixed here as recorded divergences:
  - `seed` refuses an epoch at or below a tombstone, so revival cannot reuse sender generations.
  - Deleting through the store keeps the receiver attached.
  - A failed delete CAS publishes no tombstone.
  - Dispose is guarded at the receive funnel, not drained, because draining host callbacks deadlocks.
- Keeping cold transaction reads private until commit was tried and reverted. Mixing the base handle with the transaction's state version let a consumed frame decrypt again. Pinned publication stays, as a known limitation.

## Follow-on

- `docs/agents/plans/completed/2026-12-05-b4c-kubun-adoption.complete.md`:
  - Kubun deletes its copy and adopts this registry.
  - Its divergences table and known limitations list what Kubun must expect.
- Known limitation: a cold read inside a transaction publishes the restored state, or a tombstone, to the shared cache before commit. A rolled-back transaction can leave it there. A fix needs a version-consistent design in a later slice.
