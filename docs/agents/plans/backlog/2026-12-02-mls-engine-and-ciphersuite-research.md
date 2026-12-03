# MLS engine portability and post-quantum ciphersuites -- research and follow-ups

Reference for future work. Full reports live in `docs/reference/research/` (2026-12-02):
`rust-mls-engines.md`, `ciphersuite-agility.md`, `ciphersuite-performance.md`, `ts-mls-docs-review.md`,
plus the full benchmark tables in `ciphersuite-performance-tables.md`.

## Direction (user, 2026-12-02)

- Stay on ts-mls. The crypto provider may become native per platform (kokuin `crypto-napi` / `crypto-native`).
- Move to a Rust engine eventually, without a breaking change.
- Reduce kumiai's reach into ts-mls internal state. Use exposed ts-mls APIs where they exist, and keep a
  reach where none exists. Do not plan around upstream fixes or API requests.
- Map kumiai additions onto MLS standards where possible: GroupContext extensions, custom proposals,
  the `draft-ietf-mls-extensions` framework.
- Post-quantum: adopt PQ suites only if performance allows. The open concern is sync performance on mobile.
  Hub size limits can be raised if needed.

## Engine portability (Rust)

- Recommended engine if kumiai ever switches: mls-rs (ReInit, `Group: Clone`, async identity provider)
  over openmls (no ReInit, no public clone).
- Engine private state never ports between libraries. Compatibility runs over the wire: a device that
  switches engine rejoins its group by external commit and loses only old-epoch decryption keys.
- Preparation: stop re-exporting ts-mls types from `@kumiai/mls` (`index.ts`, and `ClientState` in
  `mls-rpc/src/recovery.ts`). Wrap the persisted row in a kumiai-owned envelope that tags the engine and
  its version and holds the engine state as an opaque payload.
- Reaches into `ClientState` to review in the engine-boundary design: secret-tree merge
  (`mergeReceiveState`), own-ratchet advance and handshake reservation, `historicalReceiverData` patch,
  `keySchedule.exporterSecret` (replace with `mlsExporter`), `structuredClone` dry-runs, full-state codec.
- Spike once the reach list is small: a ts-mls member and an mls-rs member share one kumiai group; pass
  when both agree on every epoch's exporter secret.

## Ciphersuites and post-quantum

Benchmarks: Node 26 on an M2 Max under load, so ratios under 1.5x are noise.

- **X-Wing + Ed25519 (0xf013, 0xf014 ChaCha):** messages cost the same as suite 1 (about 0.4 ms per 1 KiB).
  Create plus add is 2-4x suite 1, join 1.3-1.9x, a fresh-tree path commit up to about 17x (128 ms at N=50).
  Key package about 3.7K base64 characters. Persisted state about 4.5x (151 KB at N=50).
- **ML-DSA:** each message is 16-31x slower to send (6-13 ms) and 2.5-4.7 KB bigger. Key packages:
  ML-DSA-44 11.7K, ML-DSA-65 14.9K, ML-DSA-87 19-20K characters (hub limit today 16384). An ML-DSA-44
  commit adding 99 members is 869 KB (hub publish limit 1 MiB). Persisted state about 15x.
- **Mobile:** unmeasured. Under V8 `--jitless` as a Hermes stand-in, ML-KEM, X-Wing and ML-DSA slow by
  10-90x, while noble Ed25519/X25519 slow by 1.3-5x. Estimates: X-Wing seal/open 22/38 ms, ML-DSA-44
  sign 77 ms and verify 36 ms. Measure on a device before any adoption.
- **ts-mls defect:** 0xf007/0xf008 are named AES128/SHA256 but use AES256-GCM and HKDF-SHA512.
  0xf009/0xf00a use SHA512, not SHA384. Avoid these private-use suites.

## Follow-ups

1. Fix: restore, Welcome and external join take the ciphersuite from options, not from saved state
   (`group-create.ts`, `group-state.ts`).
2. Fix: a standard-group admin's ReInit proposal is accepted (`policy.ts`) and leaves the group stuck.
   Controller groups already refuse it.
3. kumiai's crypto provider accepts only suites 1 and 3, but capabilities advertise all suites. Align
   them, and add an X-Wing HPKE before adopting 0xf013.
4. Hub key packages need a ciphersuite field. Hubs update first.
5. Suite upgrade for an existing group: a successor group under controller control, not RFC 9420 ReInit.
   Needs a logical group ID, because everything is bound to the MLS group ID today.
6. The anchor decoder drops unknown fields. Reserve new ledger entry types one release ahead.
7. ML-DSA support needs new kokuin key types, because the MLS signing key is the kokuin Ed25519 identity
   key. ML-DSA-87 also needs a larger hub key-package limit.
8. Mobile benchmark: run the ciphersuite benchmark on an iOS and an Android device (Hermes), including
   sync-heavy paths (catch-up over many commits, join with large Welcome).
9. From the ts-mls docs review: memoize the double path-leaf verify; zero `consumed` from our own
   `createCommit`; test that `newState` is not installed after same-epoch work; check
   `proposeSelfRemoval` generation reuse; the DID authentication service ignores `oldCredential`;
   document that GroupStateStore rows hold private keys and must be encrypted at rest.
