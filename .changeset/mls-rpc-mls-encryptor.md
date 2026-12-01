---
'@kumiai/mls': patch
'@kumiai/mls-rpc': patch
---

Add `MLSEncryptor` to `@kumiai/mls-rpc`, a port of Kubun's hub-tunnel `Encryptor` over MLS. It reads
groups through the `MLSEncryptorRegistry` port. It rejects a redelivered frame with
`DuplicateFrameError`, and a frame whose key has expired with `ExpiredFrameError`. A stale or
nameless frame opens only as the dialer's outstanding reply. A frame from a removed peer closes the
tunnel. Add `isGenerationExpired` to `@kumiai/mls`.
