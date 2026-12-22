# @kumiai/hub-http

Production HTTP hosting for Kumiai hubs, using the Teikyo database, access and rate-limit plugins.

`composeHubServer` returns `{ server, hub }`. Use `server` for HTTP requests, listening and disposal,
and `hub` for the registry and optional access handles.
`createHubServer` takes the same parameters and is deprecated: it returns the server with `hub` assigned onto it.
`serverFactory` defaults to Sozai’s `createServer`; `hubFactory` defaults to Kumiai’s `createHub`
and is also accepted by `hubPlugin`. Supply these public factory dependencies when composing
custom construction or lifecycle behaviour.

```ts
import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { randomIdentity } from '@kokuin/token'
import { composeHubServer } from '@kumiai/hub-http'

const identity = randomIdentity()
const caller = randomIdentity()
const { server, hub } = await composeHubServer({
  identity,
  db: './hub.sqlite',
  port: 3000,
  trustProxy: ['10.0.0.0/8'],
  access: { grants: true, revocation: true },
})

const grants = hub.grants
if (grants == null) throw new Error('Grant plugin is required')
await grants.store.grant({
  subject: caller.id,
  pattern: 'hub/*',
  createdBy: identity.id,
})
server.handleSignals()
await server.listen()

const transport = new ClientTransport<HubProtocol>({ url: `${server.url}/hub` })
const client = new Client<HubProtocol>({ transport, identity: caller, serverID: identity.id })
await client.request('hub/v1/subscribe', {
  param: { topicID: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE' },
})
await client.dispose()
await transport.dispose()
```

The example trusts forwarded client addresses only from the listed proxy range.
`hub.grants.store` grants clients access and removes it with `revoke({ subject, pattern? })`.
`hub.revocation.backend` accepts issuer-signed records from Kokuin's `createRevocationRecord`.
These handles are available when their corresponding access plugins are enabled.
Revocation checks require a capability `jti` by default and look up its issuer's record at verification.

Persist the hub identity across restarts in production. The transport defaults to `/hub`.
Clients use `@enkaku/http-fetch` with the hub identity as their `serverID`.

`access.grants: true` gates `hub/*` through the grant store.
An array gates only its listed patterns and drops the default hub rules.
Supply `accessRules` for every ungated procedure you want to admit.
Those rules must not overlap the gated patterns. A broad `hub/*` rule overlaps any gated hub procedure.
An object accepts `{ patterns?, cacheTTLMs? }`, with `patterns` defaulting to `['hub/*']`.
`cacheTTLMs` configures the grant cache; `0` disables caching.
Without grant gating, procedure access admits authenticated clients, subject to token checks.
Without an `authorize` hook, unbound topics refuse `publish`, `subscribe`, `topic/fetch` and `receive/deliver`.
Other actions are allowed.

`access.revocation: true` checks delegated capabilities against the persistent revocation backend.
An object also accepts `requireJTI` and Kokuin's `RevocationOptions`: `methods`, `resolver` and `cache`.
`requireJTI: false` admits capabilities without a `jti`; those capabilities cannot be revoked.
Direct authenticated calls follow the access rules.
Revoking a grant or capability does not terminate an already open `hub/v1/receive` stream.
It continues delivering ciphertext and metadata until the stream ends. Access is checked when opening a new stream.

The HTTP rate limit defaults to `{ windowMs: 60_000, limit: 600 }` per client IP.
Every RPC message counts, including acknowledgements, subscriptions, fetches and publishes.
Set `trustProxy` behind a proxy so clients do not all consume the proxy's IP budget.
Clients behind NAT share one budget. Size the limit for that traffic, or set `rateLimit: false` to disable it.
The hub's publish limits remain configurable through `rateLimits`.
HTTP server and hub resource settings share the `limits` option.

`createHubServer({ plugins: [...] })` appends extra HTTP plugins after the hub and its internal handle plugin.
Extra plugins may declare `dependsOn: [KUMIAI_HUB, HOZON_DB]` to consume the hub and database.
Read the hub's store with `await getHubStore(ctx.use(HOZON_DB))`; this returns the same instance the hub uses.
Import `KUMIAI_HUB` from `@kumiai/hub-http`, `HOZON_DB` from `@teikyo/hozon`, and `getHubStore` from `@kumiai/hub-store`.
Extra plugin routes share the HTTP server, and their close hooks run during `server.dispose()`.

For custom composition, use `hubPlugin(params)` with `hozonDBPlugin`.
Include the matching access plugins when enabling grants or revocation.
Dependent plugins consume `KUMIAI_HUB` to read `{ registry, server, grants?, revocation? }`.
`createHubServer` registers those plugins when their `access` options are enabled.

Readiness at `/health/ready` includes the database check.
Shutdown ends HTTP streams before draining hub disposal and closing the database.
The close hook uses `limits.cleanupTimeoutMs`, defaulting to 30 seconds.

The SQL store defaults match the memory store: maximum requested retention is 30 days, and log depth is 1000 frames per topic.
Configure them with `store: { maxRetention, maxDepth }`; `Infinity` explicitly disables either bound.
`defaultRetention` defaults to `0` seconds. Periodic purge applies the age policy.
Pass `tablePrefix` to `createHubServer` to isolate tables when several hubs share one database.
An existing `HozonDB` uses its own configured prefix.

With multiple instances on one database, live push is per process.
A publish on one instance does not push to receive streams on another; clients must fetch or reconnect to discover those frames.
The default replay cache is also per process and resets on restart.
Use `replay.cache` with a shared backend when replay protection must span instances and restarts.

## Optional accounting hooks

`createHubServer` and `hubPlugin` accept `onInvocation` and `resolveAttribution`, forwarded to `@kumiai/hub-server`.
`resolveAttribution({ message, senderDID })` supplies `{ account, actor, via: 'direct' | 'delegated' | 'group' }` for publishes.
Without a resolver result, attribution defaults to `{ account: senderDID, actor: senderDID, via: 'direct' }`.
Only a verified delegation yields `via: 'delegated'`.

Transport options accept `transport.onFrameWritten` and `transport.enforceSessionOwner` from `@enkaku/http-serve`.
Hosts can observe output bytes and enforce authenticated session ownership through these optional hooks.
This package does not enable relay metering automatically.

The SQL store applies migration `1-attribution`, adding payload sizes, optional attribution columns and a persistent store identifier.
Legacy rows retain their existing delivery semantics and attribute occupancy to `sender_did`.
Extra plugins can call `occupancy()` and `storeID()` on the store returned by `getHubStore`.

## Transport size defaults

The hub derives HTTP transport limits from `MAX_PAYLOAD_LENGTH`, `MAX_KEY_PACKAGE_LENGTH` and `MAX_KEY_PACKAGES_PER_UPLOAD`.
The protocol package exports these caps. Increasing them also increases the transport defaults.

`transport.maxRequestBodySize` defaults to `ceil(7 / 3 * max(payloadCap, itemCap * uploadCap)) + 65,536` bytes.
The signed token carries base64url token data and the parsed payload, giving the `7 / 3` expansion.
KeyPackages on this wire contain base64 text. Requests requiring extensive JSON escapes may receive HTTP 413.
The 64 KiB margin covers request metadata, array separators, statements and token envelopes for ordinary signing identities.
Unbounded delegation chains and arbitrarily large identity documents may require explicit host limits.
At payload and KeyPackage caps of 1,048,576 and 16,384, the request default is 2,512,214 bytes.

`transport.maxSessionBufferBytes` reserves five signed maximum frames, each including that 64 KiB margin, or the request default, whichever is larger.
At those caps, the session default is 12,561,070 bytes.
This accommodates a five-frame burst while a subscribed client reads slowly.
Caller values override both defaults. Explicitly undefined values use the defaults.
`limits.bodyBytes` configures ordinary HTTP routes and does not replace these mounted RPC transport limits.

Enkaku separately limits the parsed message payload to 10 MiB.
At payload and KeyPackage caps of 2,097,152 and 65,536, an ordinary encoded upload has approximately 3,276,800 payload bytes.
Both encoded operations fit that limit. Their signed HTTP sizes are approximately 4,894,308 and 7,647,035 bytes.
At those future caps, the request default is 7,711,403 bytes and the session default is 24,794,455 bytes.
The future full KeyPackage upload has 4,369,659 signed-data characters, including 4,369,622 encoded payload characters.
It falls within the observed `@sozai/codec` base64url validation failure range between 4.0 and 4.5 million characters.
The exact future request decoded successfully in the measurement process, while the supplied probe failed at 4.5 million characters.
Increasing transport limits does not resolve that upstream failure.
