# ts-mls 2.0.0 ciphersuite performance probe (for PQ adoption in kumiai)

> Research snapshot, 2026-12-02. `/private/tmp/...` paths name throwaway working copies (library clones, benchmark install) that no longer exist. The benchmark scripts and result tables are kept in `ciphersuite-bench/`.


Date 2026-12-02. Node v26.14.0, Apple M2 Max (12 cores), macOS. Shared machine: load average 8–14 during runs.
All runs were single-threaded and sequential, with warm-up and adaptive repetitions (5–20 for group ops,
3–5 at N≥50, 20–200 for messages, 20–1000 for primitives). Times are in ms, given as median (p90 where shown).

Install note: the worktree `kumiai.worktrees/ts-mls-2.0.0` has no ts-mls installed (`packages/mls/node_modules`
contains only `.vite*`). I used the fallback: `npm i` in `/private/tmp/claude-501/cs-perf/` with ts-mls@2.0.0 and
the exact peer pins (@hpke/core 1.10.1, @hpke/chacha20poly1305 1.8.1, @hpke/dhkem-x448 1.8.0,
@hpke/hybridkem-x-wing 0.7.1, @hpke/ml-kem 0.3.1 (uses `mlkem` 2.7.2), @noble/ciphers, curves and hashes 2.4.0,
@noble/post-quantum 0.7.1). Nothing under /Users/paul/dev/yulsi was modified.

**Noise.** Suite 1 was run first and last in every run as a drift control:
- **Run A (all suites, N=2 and N=10):** the closing suite 1 was 0.8–0.9x the opening one.
- **Run B (N=50):** the closing suite 1 hit a load spike. Its medians were 1.4–7.2x the opening ones; for example,
  join was 59.5 ms against 8.3 ms, with a p90 of 258 ms.
- **Run C (N=100):** the closing suite 1 was 0.3–0.8x the opening one on most metrics. The opening run was slow, so
  N=100 ratios are given against both.

Treat ratios under about 1.5x as noise. ML-DSA signing uses rejection sampling, so its p90 is typically 2–3x its
median.

Suites share one Node process, so the first suite to use a primitive pays the cold-code (JIT warm-up) cost. In run A
this inflated 0xf007–0xf00a: ML-KEM-512 looked slower than ML-KEM-1024. Run B measured them after 0xf00b had run, and
the order reversed. Section 2 uses the run B key generation figures for 0xf007 and 0xf009, and the 0xf007–0xf00a rows
in `tables-A.md` should be read as upper bounds.

## 1. Supported suites and backends (from the code at tag v2.0.0, not the README)

The default provider (`src/crypto/implementation/default/provider.ts`) uses these backends:
- **Hash/HMAC:** WebCrypto `subtle`.
- **AES-GCM:** WebCrypto, through @hpke/core.
- **ChaCha20-Poly1305:** @noble/ciphers, through @hpke/chacha20poly1305.
- **Ed25519:** WebCrypto when `crypto.subtle` exists (true on Node), otherwise @noble/curves.
- **P-256/384/521 and Ed448:** @noble/curves.
- **ML-DSA-44/65/87:** @noble/post-quantum.
- **KEMs:** all through @hpke/*:
  - X25519 and P-curve DHKEM use the native WebCrypto path (`XCurveNativeDhkemPrimitives`).
  - X448 uses @hpke/dhkem-x448.
  - ML-KEM uses @hpke/ml-kem, which runs on the pure-JS `mlkem` package.
  - X-Wing uses @hpke/hybridkem-x-wing, which combines `mlkem`'s ML-KEM-768 with a **pure-JS X25519** from @hpke/common and a SHA3 combiner.

The `nobleCryptoProvider` export differs **only in its hash**, which uses noble. HPKE still comes from
`default/makeHpke`, and nothing imports `noble/makeAead` at v2.0.0.

kumiai's own provider (`packages/mls/src/crypto.ts`) is all-noble and accepts **only suites 1 and 3**. It is the
default for every kumiai context: `resolveMlsContext` (`mls/src/group-context.ts:154`) passes
`createNobleCryptoProvider(...)` unless the caller overrides it. The Node group numbers below use ts-mls's default
provider, whose WebCrypto Ed25519 and X25519 are 5–10x faster than noble. **Ratios against suite 1 therefore
overstate the relative PQ cost kumiai would see.** Section 5 gives ratios against noble.

| ID | Name | KEM | AEAD | KDF | Sig | Optional deps |
|---|---|---|---|---|---|---|
| 1 | MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519 | X25519 | AES128 | SHA256 | Ed25519 | – |
| 2 | …P256 | P-256 | AES128 | SHA256 | P-256 | noble/curves |
| 3 | MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 | X25519 | ChaCha | SHA256 | Ed25519 | hpke/chacha |
| 4/6 | …X448 AES256 / ChaCha, SHA512, Ed448 | X448 | | SHA512 | Ed448 | |
| 5 | …P521 | P-521 | AES256 | SHA512 | P-521 | |
| 7 | …P384 | P-384 | AES256 | SHA384 | P-384 | |
| 0xf007/08 | MLKEM512 (AES / ChaCha) | ML-KEM-512 | **AES256** (named AES128) / ChaCha | **HKDF-SHA512** (hash SHA-256) | Ed25519 | hpke/ml-kem |
| 0xf009/0a | MLKEM768 | ML-KEM-768 | AES256 / ChaCha | **HKDF-SHA512** (hash SHA-384) | Ed25519 | |
| 0xf00b/0c | MLKEM1024 | ML-KEM-1024 | AES256 / ChaCha | SHA512 | Ed25519 | |
| 0xf00d/0e | XWING …SHA512 | X-Wing | AES256 / ChaCha | SHA512 | Ed25519 | hpke/x-wing |
| 0xf00f/10 | MLKEM1024 …MLDSA87 | ML-KEM-1024 | AES256 / ChaCha | SHA512 | ML-DSA-87 | + noble/pq |
| 0xf011/12 | XWING …MLDSA87 | X-Wing | AES256 / ChaCha | SHA512 | ML-DSA-87 | |
| **0xf013/14** | MLS_256_XWING_{AES128GCM,CHACHA20POLY1305}_SHA256_Ed25519 | X-Wing | AES128 / ChaCha | SHA256 | Ed25519 | hpke/x-wing (+chacha) |
| 0xf015/16 | XWING …MLDSA44 | X-Wing | AES128 / ChaCha | SHA256 | ML-DSA-44 | + noble/pq |
| 0xf017/18 | XWING …MLDSA65 | X-Wing | AES256 / ChaCha | SHA256 | ML-DSA-65 | + noble/pq |

All 25 suites load and run with the default provider.

**Code and README disagree.** For 0xf007/0xf008 the code configures AES256GCM and HKDF-SHA512, while the name and
README say AES128GCM and HKDF-SHA256. At runtime `impl.hpke.keyLength` is 32, which confirms the code. For
0xf009/0xf00a the code uses HKDF-SHA512 where the README says SHA384. The README dependency column is also wrong for
0xf00d–0xf012 (it lists @hpke/ml-kem; the code imports @hpke/hybridkem-x-wing).

The 0xf0xx IDs are private-use code points, so this is an interop risk: another MLS implementation using the same
private IDs could configure them differently. This matters most for the ML-KEM-only suites. The X-Wing suites
0xf013 and 0xf014 match their names.

## 2. Key generation and key packages

The key package uses a basic credential with a 56-byte identity. The hub limit is the base64 string `encodeKeyPackage` returns, at most 16384 chars (`hub-protocol/src/protocol.ts:207`).

| Suite | sig keygen | HPKE keygen | KP generate (p90) | KP bytes | base64 chars | headroom vs 16384 |
|---|---|---|---|---|---|---|
| 1 | 0.07 | 0.05 | 0.39 (0.48) | 390 | 520 | 15 864 |
| 3 | 0.06 | 0.05 | 0.38 | 392 | 524 | 15 860 |
| 0xf007 ML-KEM-512 (run B) | 0.06 | 0.10 | 0.46 (0.51) | 1 924 | 2 568 | 13 816 |
| 0xf009 ML-KEM-768 (run B) | 0.06 | 0.16 | 0.60 (0.67) | 2 700 | 3 600 | 12 784 |
| 0xf00b ML-KEM-1024 | 0.07 | 0.26 | 0.80 | 3 470 | 4 628 | 11 756 |
| 0xf013 X-Wing/AES128 | 0.06 | 1.01 | 2.4 (2.5) | 2 754 | 3 672 | 12 712 |
| 0xf014 X-Wing/ChaCha | 0.06 | 1.02 | 2.4 (5.0) | 2 764 | 3 688 | 12 696 |
| 0xf015 X-Wing+ML-DSA-44 | 1.06 | 1.01 | 15 (23) | 8 747 | 11 664 | 4 720 |
| 0xf017 X-Wing+ML-DSA-65 | 1.9 | 1.1 | 25 (53) | 11 171 | 14 896 | **1 488** |
| 0xf011 X-Wing+ML-DSA-87 | 2.7 | 1.0 | 33 (56) | 14 441 | 19 256 | **−2 872 (exceeds the limit)** |
| 0xf00f ML-KEM-1024+ML-DSA-87 | 2.7 | 0.26 | 27 (48) | 15 151 | 20 204 | **−3 820 (exceeds the limit)** |

A key package carries one signature public key, two signatures (LeafNode and KeyPackage), and two HPKE public keys
(the init key and the leaf encryption key).

kumiai's real credential is larger than the 56-byte test identity: `makeMLSCredential` with a DID and, when a
controller is set, a capability token. I did not measure its size. Subtract it from the headroom column.

- **ML-DSA-87:** does not fit at all.
- **ML-DSA-65:** fits only if kumiai's credential and extensions stay under about 1.1 KB raw (1.5 K base64 chars).
- **ML-DSA-44:** has about 3.5 KB raw headroom.
- **X-Wing and ML-KEM with Ed25519:** fit comfortably.

## 3. Groups (default provider)

Method:
- **"create+add":** createGroup plus `processKeyPackage` for N−1 packages plus one `createCommit` adding them, with
  `ratchetTreeExtension: true` as kumiai uses (`group-commit.ts:721`, `group-device.ts:184`).
- **"process Add":** setup is that the creator adds N−2 members, member 1 joins, then the creator adds the last
  member. The time is member 1 processing that last Add commit.
- **"path":** an empty full-path commit on a freshly built tree. Many parent nodes are blank, so the path encrypts to
  nearly every leaf. This is the **worst case**, not steady state.
- **Repeated runs:** these reuse immutable states. I checked that a second run from the same state gives the same epoch.

Full tables for all 25 suites at N=2 and N=10, and the priority set at N=50 and N=100:
`ciphersuite-bench/results/tables-A.md` and `ciphersuite-bench/results/tables-BC.md`.

### N=10 (all suites measured; key ones shown). Times in ms; bracketed values are the ratio to suite 1.

| Suite | create+add 9 | join (RT ext) | process Add | path create* | path process* | app enc 1 KiB | app dec | app overhead B | member state B |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 6.9 | 2.4 | 1.16 | 3.3 | 1.9 | 0.40 | 0.41 | 141 | 7 406 |
| 3 | 6.7 (1.0x) | 2.2 | 1.05 | 3.0 | 1.7 | 0.37 | 0.39 | 141 | 7 424 |
| 0xf00b ML-KEM-1024 | 8.8 (1.3x) | 2.7 (1.1x) | 1.0 | 7.0 (2.1x) | 3.0 (1.6x) | 0.37 | 0.40 | 141 | 38 411 |
| 0xf013 X-Wing | 24.5 (3.6x) | 4.5 (1.9x) | 1.05 | 29.6 (9.0x) | 8.1 (4.3x) | 0.40 | 0.41 | 141 | 29 935 |
| 0xf014 X-Wing ChaCha | 24.6 (3.6x) | 4.5 | 1.08 | 28.8 (8.8x) | 7.9 (4.2x) | 0.37 | 0.39 | 141 | 29 905 |
| 0xf015 X-Wing+ML-DSA-44 | 90 (13x) | 20 (8.4x) | 5.6 (4.9x) | 49 (15x) | 10.8 (5.7x) | 6.4 (16x; p90 13) | 1.7 (4.2x) | 2 497 | 101 535 |
| 0xf017 X-Wing+ML-DSA-65 | 137 (20x) | 31 (13x) | 7.6 (6.5x) | 73 (22x) | 12 (6.4x) | 9.5 (24x; p90 20) | 2.4 (5.8x) | 3 386 | 132 004 |
| 0xf011 X-Wing+ML-DSA-87 | 171 (25x) | 42 (17x) | 11.4 (9.9x) | 70 (21x) | 15 (7.9x) | 12.4 (31x; p90 31) | 8.9 (22x) | 4 704 | 171 886 |

### N=50 and N=100 (priority set)

| Suite | N | create+add N−1 | add-all commit B | Welcome B (RT / no RT) | join RT | process Add | path create* | path process* | path commit B | app enc/dec | member state B |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 50 | 32 | 19 190 | 20 207 / 6 003 | 8.3 | 1.4 | 7.3 | 2.2 | 4 701 | 0.46 / 0.46 | 33 442 |
| 0xf007 ML-KEM-512 | 50 | 43 (1.4x) | 94 602 | 96 504 / 43 784 | 8.2 | 1.2 | 12.6 (1.7x) | 2.6 | 47 826 | 0.44 / 0.46 | 110 357 |
| 0xf009 ML-KEM-768 | 50 | 40 (1.3x) | 132 242 | 132 206 / 60 296 | 9.0 | 1.0 | 16.9 (2.3x) | 2.9 | 66 228 | 0.44 / 0.46 | 150 465 |
| 0xf00b ML-KEM-1024 | 50 | 46 (1.5x) | 169 923 | 175 836 / 84 700 | 10.0 | 1.2 | 22 (3.0x) | 5.0 | 92 464 | 0.39 / 0.40 | 190 765 |
| 0xf013 X-Wing | 50 | 132 (4.2x) | 135 392 | 132 904 / 59 366 | 10.4 | 1.2 | 128 (17.6x) | 15.6 (7x) | 66 369 | 0.44 / 0.46 | 150 917 |
| 0xf014 X-Wing ChaCha | 50 | 136 (4.3x) | 135 274 | 132 792 / 59 366 | 12.5 | 1.4 | 124 (17x) | 10.7 (4.9x) | 66 375 | 0.45 / 0.43 | 150 693 |
| 0xf015 +ML-DSA-44 | 50 | 463 (15x) | 431 365 | 317 064 / 61 722 | 96 (12x) | 6.1 | 144 (20x) | 15.4 | 72 356 | 7.3 / 1.8 | 513 399 |
| 0xf017 +ML-DSA-65 | 50 | 636 (20x) | 550 772 | 394 445 / 62 611 | 128 (15x) | 8.5 | 154 (21x) | 17.8 | 74 780 | 10.5 / 3.1 | 666 314 |
| 0xf011 +ML-DSA-87 | 50 | 952 (30x) | 712 643 | 497 041 / 67 311 | 212 (26x) | 13.1 | 158 (22x) | 21.9 | 79 739 | 13.2 / 4.5 | 866 002 |
| 1 | 100 | 93 | 38 666 | 40 389 / 11 903 | 24 | 3.2 | 14 | 2.8 | 8 834 | 0.54 / 0.53 | 66 383 |
| 0xf00b ML-KEM-1024 | 100 | 164 (1.8x) | 343 007 | 352 982 / 170 800 | 19 | 1.5 | 56 (3.9x) | 8.3 | 176 650 | 0.53 / 0.65 | 381 513 |
| 0xf013 X-Wing | 100 | 270 (2.9x / 2.2x) | 273 248 | 266 666 / 119 716 | 19 | 1.5 | 224 (16x / 20x) | 15 (5.5x) | 126 147 | 0.55 / 0.51 | 302 126 |
| 0xf015 +ML-DSA-44 | 100 | 919 (10x / 7.6x) | 868 941 | 632 754 / 122 072 | 174 (7x) | 6.0 | 244 (17x) | 17 | 132 142 | 5.9 / 1.8 | 1 028 462 |

At N=100, a pair of ratios is (vs opening suite 1 / vs closing suite 1). The closing row is 121 ms create+add,
16 ms join, 1.1 ms process Add, 11.1 ms path create, and 2.3 ms path process.

N=50 ran first for the 12-suite priority set (run B). The remaining 13 suites (2, 4, 5, 6, 7, 0xf008, 0xf00a, 0xf00c,
0xf00e, 0xf010, 0xf012, 0xf016, 0xf018) were added in run D: `/private/tmp/claude-501/cs-perf/results/runD.json`, with
tables in `ciphersuite-bench/results/tables-D.md`. N=100 covers only 1, 0xf00b, 0xf013 and 0xf015.

**Run D caveat:** its opening suite 1 was noisy (join 18.9 ms against 8.4 ms closing), so run D ratios are understated
by up to 2x. Compare absolute times instead. The ChaCha twins match their AES counterparts from run B within noise:
- 0xf00e: create+add 141 ms, path create 122 ms.
- 0xf016: create+add 467 ms.
- 0xf018: create+add 641 ms.
- 0xf010: create+add 814 ms.

The classical high-security suites are the slowest of all at N=50:
- P-521: create+add 5.1 s, join 0.73 s.
- X448: create+add 0.9–1.4 s.

These do not matter for kumiai.

\* The path figures are the fresh-tree worst case. In a tree where members have committed, a path commit encrypts to
about log2(N) copath resolutions, not about N leaves. Expect roughly 6–7 encapsulations at N=100 instead of 99.

## 4. Primitive microbenchmarks (noble, direct)

The second figure on each line is the same operation under `node --jitless`, a rough interpreter proxy for Hermes on iOS.

| Primitive | pk / sig-or-ct bytes | keygen | sign / encap | verify / decap | jitless sign/encap · verify/decap |
|---|---|---|---|---|---|
| Ed25519 WebCrypto (ts-mls default on Node) | 32 / 64 | 0.07 | 0.08 | 0.10 | 0.21 · 0.21 |
| Ed25519 noble (what kumiai's provider uses) | 32 / 64 | 0.21 | 0.41 | 1.02 | 1.9 · 2.3 |
| ML-DSA-44 | 1 312 / 2 420 | 1.07 | 6.6 (p90 14.6) | 1.35 | 77 · 36 |
| ML-DSA-65 | 1 952 / 3 309 | 1.76 | 8.1 (p90 20.6) | 2.1 | 155 · 65 |
| ML-DSA-87 | 2 592 / 4 627 | 2.7 | 11.0 (p90 26.7) | 3.2 | 211 · 117 |
| X25519 noble (DH) | 32 / 32 | 0.26 | 1.16 | 0.89 | 1.7 · 1.2 |
| ML-KEM-512 noble | 800 / 768 | 0.23 | 0.32 | 0.40 | 9.9 · 12.5 |
| ML-KEM-768 noble | 1 184 / 1 088 | 0.37 | 0.48 | 0.62 | 15.3 · 20.4 |
| ML-KEM-1024 noble | 1 568 / 1 568 | 0.56 | 0.69 | 0.87 | 23.9 · 27.2 |
| X-Wing noble (`ml_kem768_x25519`) | 1 216 / 1 120 | 0.66 | 1.94 | 2.2 | 17.4 · 38.2 |

ts-mls HPKE seal/open of a 32-byte path secret, which runs once per recipient in UpdatePath and Welcome:

| Suite | Seal | Open | Jitless seal · open |
|---|---|---|---|
| Suite 1 (WebCrypto X25519) | 0.22 | 0.19 | 0.60 · 0.36 |
| ML-KEM-512 | 0.22 | 0.35 | 11.5 · 22.1 |
| ML-KEM-768 | 0.31 | 0.52 | 18.0 · 40.7 |
| ML-KEM-1024 | 0.44 | 0.75 | 27.4 · 54.6 |
| X-Wing (@hpke) | 2.16 | 2.39 | 21.7 · 38.1 |

X-Wing costs about 5x ML-KEM-1024 under the JIT. The cause is its pure-JS X25519, not ML-KEM. Under jitless the gap
closes because ML-KEM's typed-array loops lose the most without a JIT.

## 5. Interpretation

### Against kumiai's real (all-noble) baseline

These ratios come from `micro.json` and `micro-jitless.json`.

| Comparison | JIT (Node) | jitless (interpreter proxy) |
|---|---|---|
| X-Wing encap / decap vs noble X25519 | 1.7x / 2.5x | 10x / 32x |
| ML-KEM-768 encap / decap vs noble X25519 | 0.4x / 0.7x (faster) | 8.8x / 17x |
| ML-DSA-44 sign / verify vs noble Ed25519 | 16x / 1.3x | 41x / 16x |
| ML-DSA-87 sign / verify vs noble Ed25519 | 27x / 3.1x | 112x / 52x |

**Reading:**
- Against kumiai's real provider on a JIT, the PQ KEMs are cheap: X-Wing costs about 2x X25519, and ML-KEM is
  faster than noble X25519.
- On an interpreter they become expensive.
- noble's curves run on BigInt, which executes natively in V8 even under `--jitless`. The lattice code runs on
  typed-array loops that the JIT optimizes. That is why the classical primitives barely slow down under jitless while
  the PQ ones slow down 10–40x.
- Hermes BigInt performance is a separate unknown. If Hermes BigInt is slow, the noble Ed25519/X25519 baseline also
  slows on device, and the PQ-vs-classical ratio there could be **smaller** than jitless V8 suggests.

### Where the cost lands (chat workload: rare joins, frequent messages)

- **Application messages.** Suites with an Ed25519 signature (1, 3, 0xf007–0xf00e, 0xf013, 0xf014) all cost 0.4 ms
  for 1 KiB, and all add 141 B overhead at every N. A PQ KEM never touches the message path. Messages use only the
  symmetric ratchet plus a signature.
- **ML-DSA moves cost onto the message path.** Every application message is signed by the sender and verified by
  each receiver:
  - Encrypt costs 6–13 ms against 0.4 (16–31x), with p90 up to 31 ms.
  - Decrypt costs 1.7–4.5 ms (about 4–10x). One N=10 0xf011 sample read 8.9 ms, which is noise; micro verify is 3.2 ms.
  - Overhead per message is 2.5 KB (ML-DSA-44), 3.4 KB (ML-DSA-65) or 4.7 KB (ML-DSA-87), against 141 B.
  - For a chat app this is the main cost: CPU per send plus about 18–33x message size.
- **Joins and commits with X-Wing and Ed25519 (0xf013/0xf014):**
  - Create+add is 3–4x suite 1 (132 ms for 49 adds; 270 ms for 99).
  - Joining is 1.3–1.9x.
  - Processing an Add is the same as suite 1.
  - The path commit is the costliest step: 9–18x in the worst case, 128 ms at N=50 against 7 ms. In steady state
    expect about 15–25 ms on Node.
  - All of this is rare work in a chat workload, so it is acceptable on desktop and Node.
- **ML-KEM-only suites (0xf007/0xf009/0xf00b):** 1.3–3x suite 1 on join and commit, the cheapest PQ option for CPU.
  They give up the classical X25519 hedge, and the misconfiguration noted in section 1 affects 0xf007 and 0xf009.
  If you want pure ML-KEM, 0xf00b (ML-KEM-1024) matches its name. Its key package, commits and state are about 30%
  larger than X-Wing's.

### Sizes

- **Key packages:** X-Wing is 3.7 K base64 chars against 0.5 K, well within 16 384. ML-DSA-65 is near the limit,
  and ML-DSA-87 exceeds it before kumiai's credential is even added.
- **Commits and Welcomes:**
  - Add commits carry each KeyPackage by value, so adding k members costs about k × KP size: 2.7 KB each for
    X-Wing, 8.7–14.4 KB for ML-DSA.
  - Path commits carry one HPKE public key per direct-path node plus one ciphertext per copath resolution, about
    1.1–1.6 KB each for PQ KEMs against 32 B for X25519.
  - Ratchet-tree-in-Welcome (kumiai's setting) roughly doubles the Welcome for KEM-only PQ suites: 133 KB against
    59 KB at N=50 for X-Wing.
  - The `hub/v1/publish` payload limit is 1 048 576 base64 chars, about 786 KB raw (`hub-protocol/src/protocol.ts:38`).
    - X-Wing: 273 KB raw at N=100, OK.
    - ML-KEM-1024: 343 KB at N=100, OK.
    - ML-DSA-87: a 49-member add-all commit is 713 KB, already about 950 K chars.
    - ML-DSA-44: a 99-member add-all commit is 869 KB, **over the limit**. Large ML-DSA groups would have to be
      built in batches.
- **Persisted ClientState per group (member):**

  | Suite | N=10 | N=50 | N=100 |
  |---|---|---|---|
  | Suite 1 | 7.4 KB | 33 KB | 66 KB |
  | X-Wing | 30 KB (about 4x) | 151 KB (about 4.5x) | 302 KB (about 4.5x) |
  | ML-KEM-1024 | – | 191 KB | 382 KB |
  | ML-DSA-44 | 102 KB | 513 KB | 1.03 MB (about 15x) |
  | ML-DSA-87 | – | 866 KB | – |

  This is per group per device, so a user in many large groups pays this repeatedly.

### React Native and Hermes

This was not measured on Hermes, and I did not look up published noble-on-Hermes ratios, so the real Hermes cost
is **unknown**. As a proxy, V8 with `--jitless` slows primitives by different amounts:

| Primitive | Slowdown under `--jitless` |
|---|---|
| Ed25519 and X25519 | 1.3–4.6x |
| Ed25519 via WebCrypto | 2–2.7x |
| ML-KEM | 30–40x |
| X-Wing | 9–22x |
| ML-DSA | 11–44x |

Hermes is a different interpreter, so treat these ratios only as the shape of the risk. Also note that kumiai's RN
path is all-noble (no WebCrypto), and Node's default-provider baseline uses WebCrypto Ed25519, about 5–10x faster
than noble. Against kumiai's real provider the PQ ratios would be smaller.

If Hermes behaves like jitless V8:
- **X-Wing:** an HPKE seal/open costs about 22/38 ms.
  - A joiner pays about 1 open (fine).
  - A steady-state path commit at N=50 costs about 6 seals plus about 6 key derivations (about 0.2–0.3 s to create).
  - A receiver pays 1 open plus derivations (about 50 ms).
  - The fresh-tree worst case reaches seconds.
  - Messages are unaffected.
- **ML-DSA-44:** about 77 ms to sign and about 36 ms to verify **per message**. This is likely unacceptable for
  chat on iOS, and per-member verification of 49 key packages on a large add would take seconds.

Before committing to anything, measure on a device: Hermes release build, iOS, with `ml_kem768_x25519` and
`ml_dsa44` microbenchmarks.

## 6. Recommendation

1. **Adopt X-Wing with Ed25519 first: 0xf013 (AES128GCM/SHA256), or 0xf014 for the ChaCha variant matching suite 3.**
   - It gives a PQ-hybrid KEM (harvest-now-decrypt-later protection for group secrets) while keeping the X25519
     classical hedge.
   - It has zero message-path cost and fits easily under the key-package limit.
   - Its cost is on joins and commits: 2–4x on Node, worst-case path commits up to about 17x, and 4–4.5x the
     persisted state.
   - It keeps Ed25519 signatures, so kumiai's identity model is unchanged.
     - kumiai signs key packages with the identity keypair (`generateKeyPackageWithKey` with
       `identity.privateKey`, `group-credential.ts:108`).
     - That identity keypair is the kokuin Ed25519 DID key.
   - Prerequisite: kumiai's provider currently rejects every suite except 1 and 3. It needs an X-Wing HPKE (noble
     `ml_kem768_x25519` or @hpke/hybridkem-x-wing) plus SHA-256 and AES-128/ChaCha, which it already has.
   - Gate the decision on a Hermes measurement of X-Wing seal/open.
2. **ML-KEM-1024 with Ed25519 (0xf00b)** is the faster fallback on Node: 1.3–4x. It is pure PQ with no classical
   hedge and has the largest commits and state of the KEM-only suites. Avoid 0xf007 and 0xf009 because of the
   code/name mismatch.
3. **ML-DSA suites (0xf00f–0xf012, 0xf015–0xf018): not now.** Four things block them:
   - **Sizes:**
     - ML-DSA-87 key packages exceed the 16 384-char hub limit.
     - ML-DSA-65 has about 1.5 K chars of headroom before kumiai's credential is added.
     - Every message grows by 2.5–4.7 KB.
     - State grows about 15x.
     - Large add commits approach or exceed the 1 MiB payload limit.
   - **Speed:**
     - Message-path cost is 16–31x on Node, with high p90 from rejection sampling.
     - It could be about 80–200 ms per send on an interpreter.
   - **Architecture:** the MLS signature key is the kokuin Ed25519 identity key. ML-DSA needs PQ identity or
     device keys and a did:kokuin binding for them.
   - **Interop:** these are private-use code points.

   If PQ authentication becomes necessary, ML-DSA-44 (0xf015/0xf016) is the only variant with workable sizes. It
   would need hub limit changes and a device-level measurement.

## Appendix: scripts and raw data (all in /private/tmp/claude-501/cs-perf/)

- `ciphersuite-bench/bench.mjs`: group benchmarks (sections 1–4). Args: `--suites --ns --steady --out --provider --smoke`.
- `ciphersuite-bench/micro.mjs`: primitive microbenchmarks. Run it a second time under `node --jitless`.
- `ciphersuite-bench/summarize.mjs`: turns the JSON into markdown tables.
- Raw JSON:
  - `/private/tmp/claude-501/cs-perf/results/runA.json`: all 25 suites at N=2 and N=10.
  - `/private/tmp/claude-501/cs-perf/results/runB.json`: N=50.
  - `/private/tmp/claude-501/cs-perf/results/runC.json`: N=100.
  - `/private/tmp/claude-501/cs-perf/results/micro.json` and `/private/tmp/claude-501/cs-perf/results/micro-jitless.json`: microbenchmarks.
  - Smoke run: `/private/tmp/claude-501/cs-perf/results/smoke.json`.
- Full tables: `ciphersuite-bench/results/tables-A.md`, `ciphersuite-bench/results/tables-BC.md`.
- Raw JSON for run D (N=50, remaining 13 suites): `/private/tmp/claude-501/cs-perf/results/runD.json`.
- Total benchmark wall time: about 12 minutes.
