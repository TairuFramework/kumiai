---
'@kumiai/hub-client': patch
---

Add the reconnecting device hub and its helpers: `createHubLike`, `CreateHubLikeParams`, `DeviceHub`, `DeviceHubReceiveOptions`, `DeviceHubReceiveParams`, `ReconnectingDeviceHub`; `computeBackoff`, `ComputeBackoffParams`, `createRequestPacer`, `RequestPacer`, `RequestPacerParams`, `HUB_REQUEST_PACE`, `rateLimitCode`; `createHTTPHubClient`, `CreateHTTPHubClientParams`, `CreateHubClient`, `CreateHubClientOptions`; `createSenderScopedHubView`, `SenderScopedHubViewParams`, `publishWithin`, `createPeerScopedHubView`, `PeerScopedHubViewParams`, `createBufferedPeerHubView`, `BufferedPeerHubView`, `BufferedPeerHubViewParams`, `BufferedPeerHubViewError`, `BufferedEpochInspection`; and `fetchHubInfo`, `FetchHubInfoParams`, `HubInfo`. All additions; existing exports are unchanged.

`publishWithin` rejects with `TimeoutInterruption` from `@sozai/async` on timeout.
