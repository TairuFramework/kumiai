# @kumiai/hub-chain

Hub chain identifiers and Ed25519 key derivations for Kumiai groups. Domain-separated SHA-256
and HKDF derivations bind identifiers and controller keys to their chain. Public keys require
strict Ed25519 decoding and must not have small order. Invalid inputs throw `TypeError`.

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
