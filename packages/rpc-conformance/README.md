# @kumiai/rpc-conformance

Contract suites for `@kumiai/rpc` consumer ports, control storage, migration, registry leases, recovery and safety.
Run each applicable suite against real implementations and their doubles.

## The rule

**Every implementation of these ports passes this suite, and so does every double that stands in for
one.** Not a nicety — it is why the package exists. A double that answers where its real port
refuses hides a production defect behind a green suite: the code under test is exercised against a
world that is more permissive than the one it will run in, so the bug it has cannot fail.

That is not hypothetical here. Six defects in one session had exactly that root cause, and the worst
two made the app lane fail to deliver a single message over real MLS while 288 tests stayed green —
the fake's `unwrap` was a pure XOR where the real one spends a ratchet key. Every clause in this
package is one of those, or something found by running the two implementations against each other. A
clause only one side can pass is a divergence, and finding one is the point.

The ports are `GroupCrypto` and `GroupMLS`, both declared in `packages/rpc/src/crypto.ts`, and both
say there that implementing them obliges running this suite. If you arrived here from those types,
"Exports" and "Both suites take a harness" below are what you need to wire it.

## Exports

- `testGroupCryptoConformance({ label, createGroup })`
- `testGroupMLSConformance({ label, createGroup })`
- `testDeliveryOwnerConformance`, `testDeliveryExecutorConformance` and `testDeliveryAdapterConformance` cover delivery ownership, execution and adapter contracts; `testDeliveryBindingConformance` covers real opened bindings; `testEmptyDeliveryConformance` covers hosts without pending storage.
- `testControlStoreConformance`, `testControlConsumptionConformance` and `testControlSafetyInputConformance` cover atomic control storage and build saving.
- `testLegacyControlMapping` and `testControlMigrationActivation` cover legacy activation.
- `testRegistryLeaseConformance` covers reservation, send admission and receive bounds.
- `testPendingGroupCryptoConformance` and `testRegistryCryptoConformance` cover persisted opens and registry crypto.

`deliveryDebt` and `deliveryAttempt` supply delivery test data. `createDeliveryControls` installs fixture middleware before executor construction; `deliveryTurn` yields one event-loop turn.

Further suites cover anchor, outbox, checkpoint, recovery, safety, ownership and device storage contracts.
See the exported harness types in `src/index.ts` for each adapter's required members.

`createVersionedDoubles()` supplies a shared clock for portable doubles.
`bind(owner)` counts object methods in place, including captured writers and nested ports.
It freezes each instrumented owner to prevent later method additions or replacements.
Configure writers before binding. Accessor members and inherited clock brands raise `DurableClockError`.
`write(fn)` returns a frozen counted wrapper and leaves the raw function unbranded.
Use `bindDurableClock` with explicitly counted mutators when fixture reads must leave the clock unchanged.
Peer instrumentation lives at `@kumiai/rpc-conformance/testing`.
It rejects mixed brands and requires explicit function bindings.
It instruments object methods, nested writer ports and returned callbacks.
`peerDurableWriterKeys` is a frozen readonly tuple.
Unfinished opaque calls conservatively invalidate every clock snapshot.

For the two consumer-port suites, `label` prefixes the describe block and names the implementation.
`createGroup(size, id)` is called once per case, with a unique `id` so an implementation keyed by
group id gets a clean one.

`vitest` is a peer dependency: the suites call `describe`/`test`/`expect` directly, so they run
inside the caller's own vitest run.

For pending-backed GroupMLS implementations, run `testGroupMLSConformance` with `obligated: true` and also run unobligated mode. Supply `createOwnAdmission` and `createReplacementAdmission`; obligated mode throws `TypeError` without these fixture factories. `createGroup` receives the `obligated` option. Its `ConformanceMLSGroup.observeSubmission(admission, close)` fixture observes submission closure. `ConformanceAdmissionContext.settled(token)` observes token settlement. The dedicated clauses test missing admission, refusal, validation, closure and settlement; ordinary lifecycle clauses supply valid coverage.

## Consumer-port suites take a harness

A `GroupCrypto` on its own cannot be asked what happens at another epoch — moving between epochs is
`GroupMLS`'s job, and on a real handle it is a whole MLS commit. So each suite asks for a _group_ it
can rotate. The `GroupCrypto` harness returns the members plus `advance()` (every member moves one
epoch) and `removeMember(index)` (everyone moves but the one dropped, which holds its last epoch for
life) — the removal boundary _is_ the epoch boundary this port is asked about, which is why it is a
separate operation from a bare advance. The `GroupMLS` harness returns the members plus a
`committerDID` outside them and a `buildCommit()` that frames at the current epoch and advances only
the author, so `processCommit` is only ever asked about a _received_ commit — the case the port's
contract is about, and the one the memory double got wrong. `buildExternalCommit` is optional: an
implementation with no way to build a rejoin says so by omitting it, and the two external clauses
are skipped rather than faked.

Both harnesses also return `setEpochHintOffset(offset)`: the implementation's synchronous `epoch()`
must then report its locked epoch plus `offset`. The epoch clauses set it one behind and one ahead
and expect the same answers, because no port result may depend on the hint.

The harness builds commits through an outside author. Durable control builds use one authoring permit and a commit-once slot.
Implementation-specific frame tests verify imported reservation skipping and exact replay after a lost compare-and-set.

```ts
import { testGroupCryptoConformance } from '@kumiai/rpc-conformance'

testGroupCryptoConformance({
  label: 'createGroupCrypto over a real GroupHandle',
  createGroup: async (size, id) => {
    /* ... */
  },
})
```

## The port shapes are re-declared structurally, on purpose

`ConformanceGroupCrypto` and `ConformanceGroupMLS` are written out here rather than imported from
`@kumiai/rpc`, because `@kumiai/rpc`'s own suite runs this over its doubles and the import would put
a cycle in the package graph. Structural typing means a real port satisfies them without a cast.

What keeps the copies honest is a pair of assignments in each caller's test file, checked by the
compiler rather than by eye — and they run **both ways**:

```ts
const _mlsIsAPort = (mls: GroupMLS): ConformanceMLSMember['mls'] => mls
const _mlsCoversPort = (mls: ConformanceMLSMember['mls']): GroupMLS => mls
```

The first says the suite asks for nothing the port lacks. The second is the tripwire: it fails to
compile the moment a port grows a member the conformance shape does not carry. Without it the gap is
invisible by construction — a port member with no clause produces no failure — and it was real:
eight of `GroupMLS`'s twelve members had no contract at all, across the recovery and ledger lanes,
which carry the group's whole authority state.
