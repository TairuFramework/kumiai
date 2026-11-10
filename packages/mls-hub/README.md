# @kumiai/mls-hub

Key-package provisioning between `@kumiai/mls` and a kumiai hub. It decides _when_ to generate,
upload, retain, and discard both the ordinary key-package pool and the last-resort slot, and joins
from whichever of them a Welcome names — the mechanism for each of those already existed and
nothing decided anything.

## Exports

- `createKeyPackagePool` — `ensureStocked()`, `bundles()`, `consume(ref, groupID)`, and `receipt(ref)`. Takes `sourceID`, `identity`,
  `client` (`uploadKeyPackages` and `keyPackageStatus`), `store`, and optional `target` (default 20,
  integer `> 0`), `lowWater` (default 10, integer in `[1, target]`), and `retainAfterExpiryDays`
  (default 7, `>= 0`). `ensureStocked()` tops the hub's reported depth back up to `target` once it
  falls below `lowWater`, minting and storing each package before uploading the batch, and prunes
  retained records past their lifetime plus the grace. A record whose upload is interrupted is
  abandoned, not resumed — the pool appends, so resuming a possibly-landed upload would risk two
  copies of one init key both being served. `ensureStocked()` returns an `AsyncResult` — see
  _Retryable and refused_ below. Pruning runs on every path, including the failure paths.
- `KeyPackagePoolStore`, `KeyPackageRecord` — the storage port the host implements.
- `createMemoryKeyPackagePoolStore` — the strict reference implementation. In-memory; see the
  warning below.
- `createLastResortProvisioner` — `ensureProvisioned()`, `bundles()`, `consume(ref, groupID)`, and `receipt(ref)`. Takes
  `sourceID`, `identity`, `client` (`uploadLastResortKeyPackage` and `keyPackageStatus`), `store`, and optional
  `rotateWithinDays` (default 30, must be `0 < n < 90`) and `retainAfterExpiryDays` (default 7, must
  be `>= 0`; zero means "prune the moment the lifetime ends"). Both are validated at construction —
  out of range they invert a guard rather than fail, so a bad value silently accumulates or destroys
  key material. Outside the rotation window, `ensureProvisioned()` reads back `keyPackageStatus()`
  and re-uploads if the hub's slot digest disagrees with the record it believes is live, rather than
  trusting `uploadedAt` alone. `ensureProvisioned()` returns an `AsyncResult` — see _Retryable and
  refused_ below. A hub it cannot reach leaves the local record untouched, so the next call redoes
  the readback.
- `LastResortStore`, `LastResortRecord` — the storage port the host implements.
- `createMemoryLastResortStore` — the strict reference implementation. In-memory; see the warning
  below.
- `openWelcome(sources, welcome)` validates and opens using the retained bundle the Welcome names.
  It returns `{joined, packageUse}` without consuming the package.
  An ordinary receipted ref returns `{refused: 'package-consumed', packageUse}` before decryption.
  Receipts prove consumption, never Welcome admission or membership.
  Last-resort sources bypass receipts and reopen valid Welcomes for admission.
  Independent source read failures appear as `joined.sourceErrors` on a successful fallback.
- `PackageUse` carries `{sourceID, ref, kind: 'ordinary' | 'last-resort'}`.
  `BundleSource` requires a distinct non-empty `sourceID` and a `kind` of `'ordinary'` or `'last-resort'`.
  Invalid source descriptors reject before any source callback. Pool/provisioner constructors supply their literal kinds.
- `judgeWelcomeAdmission(params)` judges verified Welcome identity against held metadata and retained spent authenticators.
  It returns `join`, `alreadyJoined`, `replace`, or `refused`.
- `HubRetryableError`, `HubRefusedError`, `HubCallStage` — the two outcomes of a failed hub call.

For managed persistence, use the registry installation transaction shown below. The host supplies `db`, `atRest`, `identity` and `hubClient`.

```ts
import { createKeyPackagePool, createLastResortProvisioner, openWelcome } from '@kumiai/mls-hub'
import { createGroupHandleRegistry, createMemoryDevicePersistence, createMemoryPackageStores } from '@kumiai/mls-rpc'

const providerID = 'local-device'
const options = {
  keyRetention: { retainKeysForGenerations: 1000, maximumForwardRatchetSteps: 1000 },
}
const device = createMemoryDevicePersistence({ db, atRest, providerID, ownerDID: identity.id })
const ordinary = createMemoryPackageStores({ device, sourceID: 'ordinary' }).ordinary
const lastResortStore = createMemoryPackageStores({ device, sourceID: 'fallback' }).lastResort
const pool = createKeyPackagePool({ sourceID: 'ordinary', identity, client: hubClient, store: ordinary, options })
const fallback = createLastResortProvisioner({ sourceID: 'fallback', identity, client: hubClient, store: lastResortStore, options })
const participant = { providerID, ownerDID: identity.id }
const registry = createGroupHandleRegistry({
  providerID,
  persistence: device,
  recovery: { identity, options },
  packages: {
    ...participant,
    sources: [{ ...pool, ...participant }, { ...fallback, ...participant }],
    stores: [
      { ...participant, sourceID: pool.sourceID, kind: 'ordinary', store: ordinary },
      { ...participant, sourceID: fallback.sourceID, kind: 'last-resort', store: lastResortStore },
    ],
    async rotateAvailability() {
      await pool.ensureStocked().value
      await fallback.ensureProvisioned().value
    },
    async cleanup() { return 'unsupported' },
  },
})
await registry.start()
const opened = await openWelcome([pool, fallback], { identity, invite, welcome, ratchetTree, options })
if ('joined' in opened) {
  const key = await registry.seed(opened.joined.group, { packageUse: opened.packageUse })
  // Construct the destination peer from key and newly admitted registry access.
}
```

This memory provider illustrates matched participants. Durable providers must preserve the same transaction and database loss boundary.
Genesis uses `registry.seed(group, { packageUse: null })`. Welcome installation requires the returned kinded `packageUse`.
Explicit readmission also supplies `replace: true` after the existing peer drains.
Do not consume separately after managed installation. Installation burns the ordinary private row, writes its receipt and queues cleanup atomically.
Repeated ordinary delivery refuses before decryption. Last-resort delivery opens again, then the registry refuses spent authenticators without reinstalling.
Cleanup starts after normal startup or proven installation. Its adapter runs outside ownership, so same-device provisioning can progress.
Debt survives retirement and registry replacement. Registry disposal stops retries and awaits already started adapter calls.
The current hub lacks targeted removal. Returning `unsupported` retains the residual until expiry and never restores a private key.

## Retryable and refused

Both entry points return `AsyncResult` from `@sozai/result`. The success types are unchanged —
`{ minted, depth }` and `{ rotated, ref }` — and no field ever holds a placeholder for something the
hub never confirmed.

```ts
const result = await pool.ensureStocked()
if (result.isError()) {
  // The hub could not be reached, or answered something that clears on its own. Nothing to fix:
  // the next call re-reads the hub and self-corrects.
}
// Or, to let a failure propagate: `await pool.ensureStocked().value`
```

A `HubRefusedError` is **thrown** rather than returned. The split is by what the caller must do: an
unhandled throw is surfaced, which is right for something that needs credentials or configuration
changed; an unhandled retryable failure would surface as a crash, which is wrong for something whose
correct response is to carry on and try later. `HubRefusedError` carries `code` and `stage`, so a
host that disagrees can catch and downgrade deliberately.

Refused today: `HUB_AUTHORIZATION_DENIED`, `HUB_INVALID_PAYLOAD`, and enkaku's `EK02`, `EK06`, and
`EK08`. `EK08` is how an oversized batch fails — the upload schema caps `keyPackages` at 50 entries,
so a `target` above that never succeeds. Everything else, including `HUB_KEYPACKAGE_QUOTA` and every
transport failure, is retryable: a cap clears as packages are consumed or expire.

**Call these on a cadence, not only at startup.** The self-healing depends on it. Nothing is written
on a failure path that would suppress a later check, so a hub outage costs nothing as long as a
later call happens — but a host that provisions once at startup and never again degrades silently,
and the damage lands on whoever tries to invite the user next.

An unreachable hub costs the user nothing while it lasts: an inviter fetches key packages through
the same hub, so a top-up that fails during an outage denies nobody anything. That is why failing
startup over it would be the worse trade.

During a prolonged outage where `keyPackageStatus` succeeds but every upload keeps failing, each
call strands a fresh batch of private halves in the store. That growth is expected and bounded: the
stranded records age out at their own `notAfter` plus the retention grace, same as any other retired
record — an operator watching store size climb during an outage is not looking at a leak.

## ⚠️ Security: the store holds private key material

Every `KeyPackageRecord.privatePackage` and `LastResortRecord.privatePackage` is a secret. Store it
where the host stores private keys, never log it, and never publish it.

`createMemoryKeyPackagePoolStore` and `createMemoryLastResortStore` lose everything on restart. The
hub keeps serving packages whose private halves are gone, leaving the owner silently unaddable —
the exact outage these stores exist to prevent. Tests and throwaway processes only.

### Package namespaces and standalone hosts

Each source has a stable, distinct `sourceID` and one matched kinded store participant.
Managed ordinary records and receipts use the canonical device/ref identity `JSON.stringify(['ordinary', ref])`, shared across source aliases.
A receipt records consumption, never admission or membership. Last-resort records remain reusable and use group spent-authenticator admission.
All package keys, receipts, group trust and cleanup belong to the same database loss boundary.
Keeping only the signing identity after total database loss cannot decrypt exact or alternate old Welcomes. Fresh invitation remains possible.

Standalone pool consumers retain responsibility for serialising open, admission, save and consume across every alias of one ordinary ref.
`openWelcome` alone makes no reservation. Saving two joined groups before consuming can save both before the second consumption refuses.
Standalone startup must finish any saved `packageUse` consumption before further Welcome admission.
Ordinary deletion retains owner/ref metadata until consumption writes its receipt, including after pruning or `release`.
Unknown refs refuse consumption. Receipts survive pruning. Ambiguous writes require completion proof before advancing.

The two ports are not interchangeable, and wiring one store to both mixes secret material held
under different lifecycles: an ordinary package is single-use and released on join, a last-resort
package is reused by every inviter until it rotates. Each record carries a `kind` — `'ordinary'` or
`'last-resort'` — which makes the two record types mutually unassignable, so the wrong store is a
compile error at the wiring rather than a silent mix.

A store adapter with its own columns **must persist `kind` and return it unchanged**. The compiler
cannot see through an adapter that rebuilds records, so both callers re-check on every read and
throw, naming the ref and both kinds. Filtering the foreign record out instead would narrow a
misconfigured store to "you appear to have fewer packages", which is the silent failure this
package exists to remove.

## Two obligations this package now discharges

Both used to sit on the host, and both failed silently:
- **Retention.** A last-resort package is reusable, so its private half must survive a Welcome
  instead of being deleted as an ordinary bundle's would be. Records accumulate across rotations and
  are pruned only once the MLS lifetime plus a grace period has passed, because an inviter that
  fetched the slot before a rotation still holds the older package.
- **Rotation.** The package carries a 90-day MLS lifetime the _inviter_ enforces, so an unrotated
  slot goes full-but-dead while the hub reports success. `ensureProvisioned` replaces it once fewer
  than 30 days remain. A crash between mint and upload leaves a pending record the next call
  resumes — unless it is already inside the rotation window, in which case it is abandoned for a
  fresh mint rather than finishing an upload no inviter would accept.
