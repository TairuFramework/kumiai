# Kubun adoption: MLSEncryptor (milestone slice B3)

Kubun replaces its own `MLSEncryptor` with the one in `@kumiai/mls-rpc`, then deletes its copy. The
change does not break any API. It needs the kumiai release that carries `MLSEncryptor`.

## What moved

| Kubun (`packages/plugin-p2p`) | kumiai |
|-------------------------------|--------|
| `src/groups/mls-encryptor.ts` `MLSEncryptor`, `MLSEncryptorParams` | `@kumiai/mls-rpc` `MLSEncryptor`, `MLSEncryptorParams` |
| `src/groups/ratchet-window-recovery.ts:29` `isGenerationExpired` | `@kumiai/mls` `isGenerationExpired` |
| (registry type) `GroupHandleRegistry` as the encryptor's `registry` | `@kumiai/mls-rpc` `MLSEncryptorRegistry`, `DecryptFailure` |

`GroupHandleRegistry` satisfies `MLSEncryptorRegistry` structurally. Kubun needs no adapter.
`MLSEncryptorRegistry` names the five methods the encryptor calls: `withSenderHandle`,
`withReceiveHandle`, `groupEpoch`, `onEpochChanged` and `reportDecryptFailure`.

## Call sites

Source:
- `src/index.ts:302`: re-export from `@kumiai/mls-rpc`.
- `src/sync/hub-tunnel-service-listener.ts:12`
- `src/sync/hub-tunnel-sync-listener.ts:16`
- `src/sync/dialer-drain.ts:7`
- `src/groups/ratchet-window-recovery.ts:29`: delete `isGenerationExpired`. Its only other users are
  the encryptor and `test/ratchet-window-recovery.test.ts:11,104-106`. Import it from `@kumiai/mls`.

Tests that import the encryptor switch to `@kumiai/mls-rpc`:
- `test/mls-encryptor.test.ts:25`
- `test/mls-encryptor-multi.test.ts:14`
- `test/mls-encryptor-duplicate.test.ts:22`
- `test/dialer-end-frame.test.ts:17`
- `test/group-handle-registry.test.ts:23`
- `test/hub-tunnel-sync-listener.test.ts:10`
- `test/tunnel-timing.test.ts:85`
- `test/hub-tunnel-listener-lost-ack.test.ts:22`
- `test/investigation/instrument.ts:7`
- `test/investigation/phone-sync-cpu-tunnel.investigation.ts:38`

## Tests that stay in Kubun

kumiai now covers the encryptor's own behaviour against a small registry over real MLS groups. Keep
the Kubun tests that exercise the registry itself, such as sender-lease persistence and restart.
They move in slice B4. Kubun may drop an encryptor-only case that kumiai now covers, but nothing
requires it. Two kumiai gaps remain covered only by Kubun:
- the `watchPeerRemoval` case "unavailable epoch roster";
- the `watchPeerRemoval` case "throwing membership check".

## Caution

`trackPublish(hub)` spreads `hub`, as Kubun's version did. Pass a plain object; a class instance
such as `HubLikeAdapter` loses `subscribe`, `receive` and its `events` getter. The only current
caller, `dialer-drain.ts:116`, passes a plain object.

## Verify

1. Bump the `@kumiai/mls` and `@kumiai/mls-rpc` catalog entries together, so that one copy of
   `@kumiai/mls` is installed. `GroupHandle` has private fields, so two copies do not type-match.
2. Delete `src/groups/mls-encryptor.ts` and the local `isGenerationExpired`.
3. Run Kubun's plugin-p2p `test:types` and `test:unit`. Both must pass.
4. Push the `yosura/<topic>` branch for the batch Yosura check (B1 + B2 + B3).
