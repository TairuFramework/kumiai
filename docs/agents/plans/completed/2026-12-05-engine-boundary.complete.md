# Engine boundary

**Status:** complete

## Goal

Keep kumiai on ts-mls, but make a later move to a Rust engine (mls-rs) possible without a breaking change for Kubun. Engine state never ports between libraries, so such a move runs over the wire, as a rejoin by external commit. The work did not rely on upstream ts-mls fixes. It used exported ts-mls APIs where they cover a reach, and kept a reach where none does.

## What was built

| Slice | What it did | Summary |
| --- | --- | --- |
| Slice 1 | Added kumiai-owned accessors and validated state functions, plus the monotonic handshake-reservation merge | `2026-12-03-engine-boundary-slice-1.complete.md` |
| Slice 2 | Moved every ts-mls call into one engine module, enforced by a lint rule, and removed ts-mls types from the public API. Added the kumiai-owned persisted-state envelope (codec v4) and made the ratchet tree travel only in the Welcome | `2026-12-04-engine-boundary-slice-2.complete.md` |
| Standards doc | `docs/reference/mls-standards-mapping.md` maps each kumiai addition to its RFC 9420 or `draft-ietf-mls-extensions` counterpart, with ts-mls 2.0.0 support | none |

## Key decisions

- Kumiai sends only RFC 9420-conformant wire objects: private-use extensions `0xf100`-`0xf102`, basic credentials, opaque AAD and standard Remove.
- ts-mls 2.0.0 implements none of the draft mechanisms (components, `AppDataUpdate`, SafeAAD, `SelfRemove`, last-resort semantics), so the mapping is documentation only.
- The standards doc cites draft codepoints only from repo sources, and marks every other draft equivalence as unverified.
- The user approved the Biome lint rule that confines ts-mls imports. A review grep of the emitted declarations replaces a build-time `.d.ts` check.
