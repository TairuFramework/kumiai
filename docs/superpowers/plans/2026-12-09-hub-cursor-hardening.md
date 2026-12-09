# Hub cursor hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Reject non-digit wire cursors and fail closed on a non-root null `acceptedSeq` in `readScope`.

**Architecture:** Schema-level cursor validation in hub-protocol; one guard in chain-rules.

**Tech Stack:** TypeScript, enkaku protocol schemas, vitest, Kysely stores.

**Spec:** `docs/superpowers/specs/2026-12-09-hub-cursor-hardening-design.md`

## Global Constraints

- Pattern exactly `^[0-9]+$`, keep `maxLength: 64`.
- Inputs only: fetch `after`, receive `after`, receive ack items.
- No code comments; params objects for 3+ args; British spelling in prose.

## Review Focus

- A cursor `""` (empty string): pattern rejects it - assert.
- Server-side validation actually runs for the channel `send` (acks), not only params - test through the server, not just the schema.
- Root-only path (single node) must keep `through: null`.

---

### Task 1: Cursor schema and readScope guard

**Files:**
- Modify: `packages/hub-protocol/src/protocol.ts`, `packages/hub-protocol/src/chain-rules.ts`
- Test: hub-protocol schema and chain-rules tests; hub-server handler test for fetch/receive rejection; hub-store ICU regression if the existing ICU suite can express it
- Docs: `packages/hub-protocol/README.md` cursor format line; changeset patch intent for hub-protocol

- [ ] Write failing tests: non-digit and empty `after` rejected on fetch and receive (through the server), non-digit ack rejected, 12-digit accepted; `readScope` throws `InvalidStatementError` for a two-node path whose child has `acceptedSeq: null`.
- [ ] Run them, confirm failures.
- [ ] Add `sequenceIDSchema` and use it at the three sites; add the guard in `readScope`.
- [ ] Run hub-protocol, hub-server, hub-store test:unit (CI=true, --maxWorkers=2), repo-wide `pnpm exec turbo run test:types`, lint, check:comments.
- [ ] Mutation check: remove the pattern and the guard in turn, confirm tests fail.
