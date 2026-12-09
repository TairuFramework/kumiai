# Spec H path-reads follow-ups

Parked review findings from slice 2b. None affects path visibility. The slice summary is `docs/agents/plans/completed/2026-12-09-spec-h-path-reads.complete.md`.

## Correctness

- **Cursor collation.** SQL scoped fetch compares `after` with the database collation. A non-decimal `after` gives a different page and gap on ICU Postgres than on the memory store. Fix with a `COLLATE "C"` comparison, or a decimal `pattern` on the wire cursor. Add the ICU reproduction as a regression.
- **`readScope` null `acceptedSeq`.** In `hub-protocol/src/chain-rules.ts`, a non-root path node with null `acceptedSeq` makes its ancestor unbounded. Both stores always set it. Throw `InvalidStatementError` instead.

## Performance

- **Held rows cost credit.** The pump acquires credit before classifying, so held and dropped rows wait for credit and every trigger rescans them. Classify against the cached scope first, acquire credit only for writes, then re-check the generation before writing.
- **Unbound drain.** Each row calls `getTopicBinding` and awaits its write. Cache the binding per topic within a page and keep the end-of-page await only.
- **Purge transactions.** Purge opens one locked transaction per topic with tombstones. Use one `DELETE ... RETURNING` and update floors per topic.

## API and docs

- Name `listPendingChains` params as `ListPendingChainsParams`. Make `scope` and `liveHead` mutually exclusive in `FetchTopicParams`.
- The scoped member-topic `head` can fall after its tombstones are pruned. Document it in `hub-protocol/README.md`, or state that clients treat `head < after` as no newer visible frame.
