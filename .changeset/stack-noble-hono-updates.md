---
'@kumiai/broadcast': patch
'@kumiai/hub-chain': patch
'@kumiai/hub-client': patch
'@kumiai/hub-http': minor
'@kumiai/hub-protocol': patch
'@kumiai/hub-server': patch
'@kumiai/hub-store': patch
'@kumiai/hub-tunnel': patch
'@kumiai/hub-wake': patch
'@kumiai/mls': patch
'@kumiai/mls-hub': patch
'@kumiai/mls-rpc': patch
'@kumiai/mls-rpc-testing': patch
'@kumiai/rpc': patch
---

Update the noble packages (curves, hashes and ciphers 2.5, post-quantum 0.8) and the kokuin, sozai, enkaku and hozon packages.

Breaking for `@kumiai/hub-http`: it now requires Hono 5, declared as a `hono` peer dependency, and moves to `@sozai/http-server` 0.3 and the matching Teikyo packages.

`ts-mls` 2.0.0 declares exact peer versions of the older noble releases, so package managers can report a peer warning. To silence it with pnpm, allow the newer versions in `peerDependencyRules.allowedVersions`.
