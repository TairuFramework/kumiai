# Hub cursor hardening

Status: complete (2026-12-09). Package: `hub-protocol` (patch intent).

Two slice 2b correctness gaps closed before Spec H slice 3.

- **Digit-only wire cursors.** A shared `sequenceIDSchema` (`pattern: ^[0-9]+$`, `maxLength: 64`) now validates `hub/v1/topic/fetch` `after`, `hub/v1/receive` `after` and receive ack items. Hub sequence IDs are zero-padded decimals, and digit-only strings order identically under C, ICU and code-point comparison. A crafted non-digit cursor previously gave different pages and gaps on ICU Postgres than on the memory store. Rejecting it at the wire was chosen over `COLLATE "C"` in SQL, which would have touched four query sites and still accepted junk cursors.
- **`readScope` fails closed.** A non-root path node with null `acceptedSeq` now throws `InvalidStatementError`, instead of giving its ancestor an unbounded read range.

Bound-fetch client pacing moved into slice 3, because the client has no bound fetch until slice 3 adds the proof parameter.
