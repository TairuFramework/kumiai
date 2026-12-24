# @kumiai/hub-chain

Hub chain identifiers and Ed25519 key derivations for Kumiai groups. Domain-separated SHA-256
and HKDF derivations bind identifiers and controller keys to their chain. Public keys require
strict Ed25519 decoding and must not have small order. Invalid derivation inputs throw `TypeError`.

## Exports

- `HubKeyPair` - public key and a 32-byte Ed25519 seed as `secretKey`.
- `hubKeyPairFromSeed` - derive a key pair from a 32-byte seed, copying the secret key.
- `assertHubPublicKey` - validate a 32-byte canonical Ed25519 public key without small order.
- `deriveChainID` - derive a 32-byte chain identifier from its genesis public key.
- `deriveNodeID` / `DeriveNodeIDParams` - derive a 32-byte node identifier from a chain and public key.
- `deriveBoundTopicID` / `DeriveBoundTopicIDParams` - bind a canonical 32-byte base64url tag to a
  chain, returning a base64url topic identifier.
- `deriveRendezvousKeyPair` - derive a key pair from a recovery secret of at least 32 bytes.
- `deriveControllerKeyPair` / `DeriveControllerKeyPairParams` - derive a key pair from a secret
  of at least 32 bytes and a genesis public key.
- `HubStatement` / `HubStatementKind` - seven canonical statement variants and their kind names.
- `encodeHubStatement` / `decodeHubStatement` - encode and decode domain-separated statement bytes.
- `SignedHubStatement` - encoded statement bytes and a 64-byte Ed25519 signature.
- `signHubStatement` / `SignHubStatementParams` - encode and sign a statement with a 32-byte seed.
- `verifyHubStatement` / `VerifyHubStatementParams` - strictly verify Ed25519 and require the
  expected kind.
- `encodeSignedHubStatement` / `decodeSignedHubStatement` - encode and decode a length-prefixed
  statement and signature container without verifying the signature.
- `digestSignedHubStatement` - SHA-256 digest of the signed container.
- `HubStatementError` - every statement encode, decode, sign or verify refusal uses this error.

Use `HubChainErrors.isDirect(error, reason)` on the exported registry to recognise this package’s coded errors.

The seven `HubStatementKind` values are `genesis`, `rotation`, `proof`, `delegation`,
`rendezvousProof`, `controllerAdoption` and `controllerHandover`.
Each statement carries an Ed25519 algorithm byte. Verification uses strict Ed25519 with `zip215: false`.
This package depends on neither `@kumiai/mls` nor `@kumiai/hub-protocol`.

Statement strings use canonical UTF-8, preserve leading BOMs and contain at most 1024 bytes.
Statement integers are non-negative safe integers encoded as big-endian u64 values.
