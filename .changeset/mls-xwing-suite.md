---
'@kumiai/mls': patch
'@kumiai/mls-rpc-testing': patch
---

Switch MLS to the X-Wing ciphersuite (ML-KEM-768 + X25519 hybrid KEM, HKDF-SHA512, AES-256-GCM) as the only supported suite.
Group state, KeyPackages, Welcomes and GroupInfo of any other suite are refused with UnsupportedCiphersuiteError, so peers must upgrade together with wiped group state.
Export XWING_KEM, MLS_CIPHERSUITE_ID, MLS_CIPHERSUITE_NAME, UnsupportedCiphersuiteError, UnsupportedKEMKeyError and stateCiphersuiteID, and add the 'ciphersuite' group state mismatch field.
mls-rpc-testing fixtures now depend on the X-Wing libraries.
