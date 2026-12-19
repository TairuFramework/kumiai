# Spec H path-reads follow-ups

Parked review findings from slice 2b. None affects path visibility. The slice summary is `docs/agents/plans/completed/2026-12-09-spec-h-path-reads.complete.md`.

## API and docs

- Name `listPendingChains` params as `ListPendingChainsParams`. Make `scope` and `liveHead` mutually exclusive in `FetchTopicParams`.
- The scoped member-topic `head` can fall after its tombstones are pruned. Document it in `hub-protocol/README.md`, or state that clients treat `head < after` as no newer visible frame.
