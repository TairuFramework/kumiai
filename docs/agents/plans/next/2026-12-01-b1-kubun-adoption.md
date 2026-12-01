# B1 Kubun adoption: hub client

Kubun deletes its hub client copy and imports `@kumiai/hub-client` instead. The kumiai side shipped in the `feat/b1-hub-client` PR, ported from Kubun `fc579e32`. B1 is done only when this Kubun PR merges.

## Kubun adoption brief (executed by the Kubun session)

**Require** `@kumiai/hub-client`: `^0.13.N`, where N is the first published 0.13.x that contains
B1. It is currently 0.13.1, with the unreleased #97 intent pending, so expect 0.13.2; confirm with
`pnpm view @kumiai/hub-client version`. Add `'@kumiai/hub-client'` to `pnpm-workspace.yaml`'s
catalog (it is absent today) and to `packages/plugin-p2p/package.json` dependencies. Also bump any
of `hub-tunnel` and `hub-protocol` that B1's release raises.

**Step 0: freeze check.** Diff these 8 files against `fc579e32`. Any later change must be ported to
kumiai first, or the deletion loses behaviour.

**Delete** these files under `packages/plugin-p2p/src/hub/`:
- `hub-like.ts`
- `ack-backoff.ts`
- `request-pacer.ts`
- `http-client.ts`
- `sender-scoped-hub-view.ts`
- `peer-scoped-hub-view.ts`
- `buffered-peer-hub-view.ts`

**Shrink** `hub/server-did.ts`: remove `HubInfo`, `isHubInfo`, `FetchHubInfoParams`,
`fetchHubInfo` and `DEFAULT_INFO_TIMEOUT_MS`, and import `fetchHubInfo` and `HubInfo` from
`@kumiai/hub-client`. The resolver stays.

**Rewire.** In each of these, change the import path to `@kumiai/hub-client`:
- `hub/wiring.ts`: `CreateHubClient`.
- `hub/shared-hubs.ts`: `CreateHubLikeParams`, `createHubLike` and `ReconnectingDeviceHub`.
- `groups/group-peer-manager.ts`: `CreateHubClient`, `createHubLike`, `DeviceHub` and
  `ReconnectingDeviceHub`.
- `groups/receipt-pacer.ts`: `createRequestPacer`, `RequestPacer` and `rateLimitCode`.
- `sync/dialer-drain.ts`, `sync/hub-tunnel-service-listener.ts`,
  `sync/hub-tunnel-sync-listener.ts`, `sync/hub-tunnel-service-provider.ts` and
  `sync/hub-tunnel-sync-provider.ts`: views, `DeviceHub` and `publishWithin`.

At the three `createBufferedPeerHubView` call sites, replace `registry` with this `epochs` adapter.
The call sites are `sync/hub-tunnel-service-listener.ts:140`, `sync/hub-tunnel-sync-listener.ts:84`
and `sync/dialer-drain.ts:102`. `groupID` is the same value passed as the view's `groupID` param:

```ts
epochs: {
  inspectEpoch: readMessageEpoch,
  currentEpoch: () => registry.groupEpoch(groupID),
  onEpochChanged: (l) => registry.onEpochChanged((g) => { if (g === groupID) l() }),
}
```

The adapter must filter to that group, and fire only after `groupEpoch` returns the new epoch.

`src/index.ts` keeps its public surface by re-exporting from `@kumiai/hub-client`:
- `createHTTPHubClient`, `CreateHTTPHubClientParams`, `CreateHubClient` and
  `CreateHubClientOptions` (line 324);
- `fetchHubInfo`, `FetchHubInfoParams` and `HubInfo` (line 357);
- `ComputeBackoffParams` (line 2426).

**Tests moved to kumiai.** Delete these from Kubun:
- `test/hub-like.test.ts`
- `test/hub-unsubscribe-reconnect.test.ts`
- `test/ack-backoff.test.ts`
- `test/http-client.test.ts`
- `test/buffered-peer-hub-view.test.ts`
- in `test/hub-conformance.test.ts`, the `hubLikeOverRelay` suite and the `describe('hub-like over
  a relay')` block; the loopback-log-hub suite stays.

**Tests repointed** (import path to `@kumiai/hub-client` only): `test/support/` `tunnel-timing`,
`recovery-behavior-harness`, `failing-mailbox`, `dispatch-peer-manager`, `owner-projection-world`,
`recovery-owner-fixture`, `recovery-startup-fixture`; tests `access-default-broadcast`,
`delegation-readmission`, `dialer-end-frame`, `group-peer-manager`, `hub-tunnel-service-listener`,
`hub-tunnel-sync-auth`, `hub-tunnel-sync-integration`, `own-agents-{lapse,leave,recovery-binding,
renewal,revocation-retry}`, `peer-sync-listener-fanout`, `peer-sync-tunnel-route`,
`peer4-cache-and-scope`, `plugin-hub-e2e`, `plugin-hub-options`, `push-sync-config`,
`recovery-outcome`, `runtime-clock-sync`, `shared-hubs`, `workflow-control-plane-usage`, and
`investigation/phone-sync-cpu-tunnel.investigation.ts`. Re-grep for
`(hub-like|ack-backoff|request-pacer|http-client|-hub-view)\.js'` until it returns nothing.

**Tests that stay:**
- `test/hub-server-did.test.ts` (the resolver), with its `fetchHubInfo` import repointed;
- `test/receipt-pacer.test.ts`;
- the loopback-log-hub half of `test/hub-conformance.test.ts`;
- `test/buffered-peer-hub-view.test.ts`'s epoch adapter coverage, as one new case in a Kubun
  test: "buffered view epochs adapter ignores another group's epoch change".

**Timeout logging:** `publishWithin` now rejects with `TimeoutInterruption` from `@sozai/async`. Its message names the publish ("hub tunnel publish to <peer> did not reach a hub within <ms>ms"), but `failureMetadata` records only `error.name`, so a publish timeout and the transport idle timeout log the same. Record the message too, or wrap the timeout as the `cause` of a named Kubun error.

**Verify:** Kubun's `test:types` repo-wide and the plugin-p2p unit suite. Kubun commits run a
heavy hook, so request a heavy run first.

## Later, not now

- Route `createHTTPHubClient` and `createHubLike` through `HubClient`'s reply validation
  (`HubProtocolError`) instead of using a raw `Client<HubProtocol>`.
- spec-i's buffered-view retention cache, serialised subscribes and `status`-driven cache reset.
- spec-i's peer-scoped view without the `armed` set.
- Move `DEFAULT_RATE_LIMITS` into `hub-protocol`, so that the pace derives from it again instead
  of from literals.
- Port the generic `createHubServerDIDResolver` behind a hub-row store port and a change callback.
- Serve `/info` from kumiai's hub-http (umbrella risk K3), so that `fetchHubInfo` has a real kumiai
  server to test against.
- Rebase `isPermanentSubscribeFailure` onto a shared export instead of mirroring rpc's private
  copy of it in hub-mux.
- Replace `ack-backoff`'s duplicated helpers and the private `sleep` with `@sozai/async`
  equivalents, after confirming that they keep the timers unref'd.
