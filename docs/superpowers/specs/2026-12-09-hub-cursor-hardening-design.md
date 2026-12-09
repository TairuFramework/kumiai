# Hub cursor hardening - design

Approved 2026-12-09. Small change before Spec H slice 3.

## Intent

Close two slice 2b correctness gaps so slice 3 starts from a clean base. Neither affects path visibility today.

## Goals

1. **Cursor collation.** Hub sequence IDs are 12-digit zero-padded decimals (`store.ts` `nextSequenceID`). The wire accepts any string up to 64 characters as a cursor. ICU Postgres compares non-digit strings with its collation, the memory store and SQLite compare by code point, so a crafted `after` gives different pages and gaps per store. Reject non-digit cursors at the wire.
2. **`readScope` null `acceptedSeq`.** In `hub-protocol/src/chain-rules.ts`, a non-root path node with null `acceptedSeq` makes its ancestor's `through` null (unbounded). Throw `InvalidStatementError` instead.

## Non-goals

- Bound-fetch client pacing. The client has no bound fetch until slice 3 adds the proof parameter, so the pacer token moves into slice 3.
- `COLLATE "C"` in SQL. Rejected: four query sites, and junk cursors would still be accepted.
- Output fields (`sequenceID`, `head`, `logPosition`) and `expectedHead` (compared by equality, not order).

## Design

- One shared `sequenceIDSchema` in `hub-protocol/src/protocol.ts`: `{ type: 'string', pattern: '^[0-9]+$', maxLength: 64 }`. Use it for `hub/v1/topic/fetch` `after`, `hub/v1/receive` `after`, and receive ack items.
- Digit-only strings of any length compare identically under C, ICU and code-point ordering, so every store agrees.
- `readScope`: when building `through` from `path[index + 1]`, a next node whose `acceptedSeq` is null throws `InvalidStatementError`. The last path node keeps `through: null`.
- Stricter schema, but clients only send hub-issued cursors. Kumiai is unpublished until 0.14.

## Tests

- hub-protocol: schema rejects a non-digit `after` on fetch and receive and a non-digit ack; accepts a 12-digit value.
- hub-store: ICU Postgres regression showing the server path now rejects the cursor that previously gave a divergent page (or, at store level, digit cursors give identical pages on ICU and memory).
- hub-protocol: `readScope` throws on a non-root null `acceptedSeq`; existing root behaviour unchanged.
