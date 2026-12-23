# Reserved namespaces

What a host may not define. kumiai reserves application prefixes, hub procedure and storage names, and five MLS extension types.
It also explains one MLS extension type it uses without reserving.

**Application entry types and topic labels must not start with `kumiai.` or `kumiai/`.** Everything else is
yours, including `group.` - reserved until 2026-07-20, now application space.

## `kumiai.` - control-ledger entry types

`kumiai.role`, `kumiai.device`, `kumiai.hub`, `kumiai.recovery-request`, `kumiai.recovery-groupinfo` and `kumiai.recovery-verdict`.

`kumiai.device` operations are `register`, `add`, `revoke` with or without proof, `reset`, `clock`, `label` and `beacon`.
Lifecycle groups accept only proven revoke, reset, clock and advisory beacon, and reject role and hub entries.
Other groups retain the management operations with registry/tree agreement.
`kumiai.hub` records the hub of a group without a controller. An admin signs it, its subject is the group ID, and the last one wins.
See [bound-leaf lifecycle](./mls-lifecycle.md) for proof authority, immutable anchor fields and exact-release peers.

The envelope fold **fails closed** on an unknown `kumiai.*` type: it rejects the whole commit rather
than surfacing the entry unread. An entry in a reserved, authority-bearing namespace that no one
understands must never be passed on.

## `kumiai/` - labels and domain separators

Three different kinds of string share this prefix. They are not interchangeable, and the grouping
below is by _what the string is used for_, not by which package holds it.

### Topic labels

Fed to `deriveTopicID` as the `label` argument, and defined in `packages/rpc/src/topic.ts`. Discovery is the exception:
`discoveryTopic` in `packages/hub-protocol/src/discovery.ts` hashes its prefix with the DID, so that a hub can derive it too.

| Label                  | Constant           | Lane                     |
| ---------------------- | ------------------ | ------------------------ |
| `kumiai/app-topic/v1`  | `APP_TOPIC_LABEL`  | App                      |
| `kumiai/inbox/v1`      | `INBOX_LABEL`      | Inbox (directed 1:1 RPC) |
| `kumiai/commit/v1`     | `COMMIT_LABEL`     | Commit                   |
| `kumiai/rendezvous/v1` | `RENDEZVOUS_LABEL` | Rendezvous               |
| `kumiai/discovery/v1`  | not exported       | Discovery                |

### Exporter labels

Passed as the caller-supplied `label` to `GroupCrypto.exportSecret`, which is why they are reserved
rather than merely conventional - a host passing one of these would be handed key material that is
not its to hold.

| Label                      | Constant                                                 | Purpose                              |
| -------------------------- | -------------------------------------------------------- | ------------------------------------ |
| `kumiai/recovery/v1`       | `RECOVERY_LABEL` (`packages/mls-rpc/src/mls.ts:27`)      | The lifelong recovery secret         |
| `kumiai/ledger-entries/v1` | `ENTRY_SEAL_LABEL` (`packages/mls-rpc/src/export-labels.ts`) | Sealing a commit's ledger-entry blob |
| `kumiai/hub-epoch-key/v1` | `HUB_EPOCH_KEY_LABEL` (`packages/mls/src/hub-epoch-key.ts`) | A 32-byte MLS exporter seed for the epoch's Ed25519 hub key, with empty context |
| `kumiai/tunnel/v1/seal-key` | `packages/mls/src/tunnel-keys.ts` | Sealing tunnel openings and answers, with the group ID as context |
| `kumiai/tunnel/v1/session-salt` | `packages/mls/src/tunnel-keys.ts` | HKDF salt of tunnel session keys, with the group ID as context |
| `kumiai/tunnel/v1/topic-secret` | `packages/mls/src/tunnel-keys.ts` | Topics of tunnel openings and answers, with the group ID as context |

Both `createGroupCrypto` and `createRegistryGroupCrypto` in `@kumiai/mls-rpc` refuse
`kumiai/ledger-entries/v1`, `kumiai/hub-epoch-key/v1` and every label that starts with `kumiai/tunnel/` through `exportSecret`.
These labels expose ledger-entry, hub signing and tunnel keys.
The shared guard lives in `packages/mls-rpc/src/export-labels.ts`.

Recovery confirmation also uses the reserved exporter label `kumiai.rejoin-confirm`, despite its historical dotted spelling.
Its framed context binds group, publication position and commit digest at the speculative target epoch.

### Derivation domain separators

Internal to the derivation they name; never passed by a caller. Listed because they occupy the
reserved prefix and a host must not collide with them.

| String                               | Where                                                     | Role                                      |
| ------------------------------------ | --------------------------------------------------------- | ----------------------------------------- |
| `kumiai/topic/v1`                    | `packages/broadcast/src/topic.ts:5` (`TOPIC_INFO_PREFIX`) | HKDF `info` prefix inside `deriveTopicID` |
| `kumiai/mls/ledger-head/v1`          | `packages/mls/src/head.ts:14` (`DOMAIN`)                  | Ledger-head domain separator              |
| `kumiai/mls/recovery/v1`             | `packages/mls/src/recovery.ts:73`                         | Recovery HPKE `info`                      |
| `kumiai/mls/recovery-aad/v1`         | `packages/mls/src/recovery.ts:74`                         | Recovery AAD domain                       |
| `kumiai/mls/recovery-ledger/v1`      | `packages/mls/src/recovery.ts:80`                         | Recovery-ledger HPKE `info`               |
| `kumiai/mls/recovery-verdict/v1`     | `packages/mls/src/recovery-verdict.ts`                    | Recovery-verdict HPKE `info`              |
| `kumiai/mls/recovery-verdict-aad/v1` | `packages/mls/src/recovery-verdict.ts`                    | Recovery-verdict AAD domain               |
| `kumiai/mls/recovery-ledger-aad/v1`  | `packages/mls/src/recovery.ts:81`                         | Recovery-ledger AAD domain                |
| `kumiai/hub-chain/v1` | `packages/hub-chain/src/chain.ts` | SHA-256 chain identifier domain |
| `kumiai/hub-node/v1` | `packages/hub-chain/src/chain.ts` | SHA-256 node identifier domain |
| `kumiai/hub-topic/v1` | `packages/hub-chain/src/chain.ts` | SHA-256 bound-topic identifier domain |
| `kumiai/hub-rendezvous/v1` | `packages/hub-chain/src/chain.ts` | Rendezvous key HKDF info |
| `kumiai/hub-controller/v1` | `packages/hub-chain/src/chain.ts` | Controller key HKDF info |
| `kumiai/hub-statement/v1` | `packages/hub-chain/src/hub-statement.ts` | Signed statement domain |
| `kumiai/tunnel/v1/open`, `/accept`, `/refuse` | `packages/mls/src/tunnel-encoding.ts` | Signed tunnel statement domains |
| `kumiai/tunnel/v1/seal` | `packages/mls/src/tunnel-encoding.ts` | Tunnel message AAD domain |
| `kumiai/tunnel/v1/session` | `packages/mls/src/tunnel-encoding.ts` | Tunnel session HKDF `info` |
| `kumiai/tunnel/v1/topic/incoming`, `/topic/answer` | `packages/mls/src/tunnel-keys.ts` | Tunnel topic HMAC domains |

> `kumiai/topic/v1` was previously documented as a topic label. It is not one - it is the HKDF `info`
> prefix that _every_ topic derivation is built on, one level below the labels in the first table.

`kumiai/conformance/export-a` and `kumiai/conformance/export-b` also exist, in
`@kumiai/rpc-conformance` only, as arbitrary distinct labels for asserting that two labels derive
two different secrets. They are test fixtures, not part of the reserved surface a host must respect.

## `hub/v1/chain/` - chain procedures

Reserved by `hubProtocol` in `packages/hub-protocol/src/protocol.ts`.
Hosts must not register their own procedures under this prefix.

| Procedure | Purpose |
| --- | --- |
| `hub/v1/chain/register` | Register signed genesis and its initial topic bindings. |
| `hub/v1/chain/bind` | Bind member-topic tags to a chain. |
| `hub/v1/chain/prove` | Record an epoch or rendezvous proof. |
| `hub/v1/chain/info` | Read genesis, current controller and ordered handovers. |
| `hub/v1/chain/control` | Adopt a child using a signed controller statement. |

## Hub chain storage names

Reserved within each hub store's database namespace. `HozonDB` applies its configured table prefix.
Migration `3-hub-chain` in `packages/hub-store/src/migrations.ts` introduces these tables.

| Table | Purpose |
| --- | --- |
| `hub_chains` | Genesis, initial topics and current controller state. |
| `hub_chain_nodes` | Persistent nodes, delegation bytes, liveness, adopted edges and accepted-rotation identity. |
| `hub_chain_heads` | Per-node commit path heads, preserved after frame deletion. |
| `hub_chain_handovers` | Ordered controller handovers. |
| `hub_chain_nonces` | Spent delegation nonces. |
| `hub_chain_bindings` | Topic-to-chain bindings and topic kinds. |
| `hub_chain_proofs` | First/latest epoch proof and rendezvous proof state per DID. |
| `hub_chain_proof_nodes` | Historical proven nodes per DID. |

The migration also reserves `node_id` on `hub_messages` for internal frame tags.

## MLS extension types

A reservation of a different kind. Five type numbers, advertised by every new member leaf through `controlCapabilities()` in
`packages/mls/src/anchor.ts`:

| Number   | Constant                      | Carries                 |
| -------- | ----------------------------- | ----------------------- |
| `0xf100` | `GROUP_ANCHOR_EXTENSION_TYPE` | The genesis anchor      |
| `0xf101` | `LEDGER_HEAD_EXTENSION_TYPE`  | The control-ledger head |
| `0xf102` | `RESERVED_EXTENSION_TYPE`     | Reserved, unused today  |
| `0xf103` | `CAPABILITY_TOKENS_EXTENSION_TYPE` | Capability token closure in KeyPackage, Welcome GroupInfo and exported GroupInfo |
| `0xf104` | `HUB_CONTROLLER_EXTENSION_TYPE` (`packages/mls/src/anchor.ts`) | Append-only hub-controller handover chain in GroupContext; positions are 1-based, starting at 1 |

RFC 9420 requires a leaf to advertise a custom extension type before it can be installed, and leaves
cannot be rewritten - so a type introduced after members have already joined can never be installed
into their group, and the only remedy is re-admitting everyone. `0xf102` is reserved now, for that
reason, before anything needs it.

**What the reservation does and does not buy.** It buys the extension _type_ surviving into existing
groups' extension lists and every member's capabilities. It does **not** buy a data channel that can
be opened later without a flag day: `packages/mls/src/policy.ts:99-118` admits the added entry only
when it is not already installed, the list grew by exactly one, and its data is a zero-length
`Uint8Array` - then strips it before the positional compare. _Populating_ `0xf102` remains a policy
change every peer must ship before any peer can commit it.

## The one MLS extension type kumiai uses but does not reserve

`0x000A` (`LAST_RESORT_EXTENSION_TYPE`, `packages/mls/src/group-credential.ts`) is not in the
`0xf10x` reserved block, because kumiai did not define it: it is `last_resort_key_package` from
draft-ietf-mls-extensions, and the number is the draft's.

**The rule above does not apply to it.** A leaf must advertise a custom extension type before it can
be installed - that is what makes the reserved GroupContext types work - but `last_resort` is a
**KeyPackage** extension (`Message(s): KP`), and RFC 9420's capabilities rule binds leaf-node
extensions only. ts-mls follows the RFC here, checking a peer's declared capabilities against leaf
extensions alone. So `controlCapabilities()` does not list `0x000A`, and that is correct rather than
an omission. Neither draft -05 nor -08 adds an advertisement requirement of its own.

**Version drift to watch.** Draft -08 moved the feature out of the extension registry entirely: it
is now MLS Component Type `0x00000004`, carried inside the `app_data_dictionary` extension. `0x000A`
is nonetheless what deployed implementations use (OpenMLS `main`: `ExtensionType::LastResort => 10`),
so it stays. Whoever migrates to the component form must revisit `controlCapabilities()` at the same
time, because -08 _does_ ask clients to advertise `app_data_dictionary` support in their LeafNodes.
