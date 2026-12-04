# Engine boundary Slice 2: engine module, public API, envelope v4 (complete)

Slice 2 of the engine-boundary design moves every ts-mls reach of `@kumiai/mls` behind
`packages/mls/src/engine/` and removes ts-mls types from the public API. It is breaking and ships in
the 0.14 band. Kubun and Yosura adopt it in one coordinated upgrade, see
`docs/agents/plans/next/2026-12-04-engine-boundary-slice-2-kubun.md`. The remaining standards doc
(section 6) is in `docs/agents/plans/next/2026-12-03-engine-boundary-slices-2-3.md`.

## What was built

- The engine module owns every ts-mls call. Engine functions take bytes or owned values and return
  `{ state, ...bytes }`. `EngineState` and `EngineContext` are opaque symbol brands outside `engine/`.
- The public API carries no ts-mls type. `GroupHandle` is built from an opaque construction token.
  A declaration-walker test fails if any public export reaches a ts-mls declaration.
- Persisted state uses the v4 envelope (engine ID 1, format 1). A v3 row raises
  `UnsupportedStateVersionError`. There is no legacy reader.
- Welcomes embed the ratchet tree. Invite side-channel trees are gone.
- One RFC 9180 DHKEM in `engine/suites.ts`, pinned by the RFC A.1.1 and A.2.1 vectors.
- A Biome `noRestrictedImports` rule limits ts-mls imports in `packages/*/src/**` to `engine/`, with
  four exact-file exemptions for independent-peer fixtures.
- Private test packages `@kumiai/mls-testing`, `@kumiai/rpc-testing` and `@kumiai/mls-rpc-testing`
  replace cross-package relative test imports. A repo-wide test forbids such imports.

## Design decisions

- WIRE BREAK: the DHKEM extract label was `shared_secret` instead of RFC 9180 `eae_prk`. Self-interop
  and a copied provider hid it. An interop test against an independent stock ts-mls peer found it.
- Hostile frames in tests come from an independent stock ts-mls peer forging as itself. Nonmember
  signers forge from public `exportGroupInfo` bytes. No test reads or forges kumiai engine state.
- A failure after a new checkpoint is installed and before it is persisted restores the previous
  checkpoint exactly. Only the abandoned epoch's fresh secrets are zeroed.
- `deriveGroup` clones state, so no two live handles share secret buffers. It throws unless the epoch
  advanced, because it drops the reservation.
- Self-removal reserves, persists and consumes its handshake generation before it returns the frame.
  It requires a persist callback.
- Restore uses the persisted ciphersuite and refuses a reservation when the own handshake leaf is
  missing.
- The `ciphersuites` provider option and the noble provider exports are engine-internal. Ciphersuite
  descriptor exports remain public.

## Known gaps

- Two timing-sensitive tests can flake under heavy concurrency: `advance-sender-generation.test.ts`
  and the rpc recovery-lifecycle deadline test.
