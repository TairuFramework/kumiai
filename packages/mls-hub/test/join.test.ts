import { randomIdentity } from '@kokuin/token'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type Invite,
  keyPackageBytes,
  keyPackageRef,
  ledgerEntryDigest,
  processWelcome,
  readKeyPackageInfo,
  welcomeKeyPackageRefs,
} from '@kumiai/mls'
import { fromB64, toB64 } from '@sozai/codec'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { processWelcomeFromSources } from '../src/join.js'
import { createKeyPackagePool } from '../src/pool.js'
import { createMemoryKeyPackagePoolStore } from '../src/pool-store.js'
import { createLastResortProvisioner } from '../src/provisioner.js'
import { toBundles } from '../src/records.js'
import { createMemoryLastResortStore } from '../src/store.js'
import { createTestHub, type TestHub } from './fixtures/hub.js'

let hub: TestHub

beforeEach(() => {
  hub = createTestHub()
})

afterEach(async () => {
  await hub.dispose()
})

/** A base64 ref may contain `+`, `/`, `=` — all regex metacharacters. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

type InviteAndCommit = {
  welcome: Uint8Array
  invite: Invite
}

/**
 * Create a group as a fresh inviter, invite `recipientDID`, and commit the invite with
 * `keyPackage` (the framed key-package bytes an inviter would have fetched from the hub).
 */
async function inviteWith(recipientDID: string, keyPackage: string): Promise<InviteAndCommit> {
  const inviter = randomIdentity()
  const publicPackage = keyPackageBytes(fromB64(keyPackage))
  if (publicPackage == null) throw new Error('test setup: fetched key package did not decode')

  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error(`unknown ledger entry ${id}`)
      return token
    })

  const { group } = await createGroup({
    now: Date.now,
    identity: inviter,
    groupID: `group:join-test-${recipientDID}`,
    resolveLedgerEntries,
  })
  const { invite } = await createInvite({
    group,
    identity: inviter,
    recipientDID,
    permission: 'member',
  })
  for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)

  const added = await commitInvite({ now: Date.now, group, keyPackage: publicPackage, invite })
  return {
    welcome: added.welcomeMessage,
    invite,
  }
}

/** An inviter fetches an ordinary package for `hub.identity` from the hub's own store, as a real
 *  inviter would through the fetch endpoint, and commits an invite with it. */
async function inviteFromPool(): Promise<InviteAndCommit & { usedRef: string }> {
  const [keyPackage] = await hub.hubStore.fetchKeyPackages({ ownerDID: hub.identity.id, count: 1 })
  if (keyPackage == null) throw new Error('test setup: the pool has nothing to fetch')
  const publicPackage = keyPackageBytes(fromB64(keyPackage))
  if (publicPackage == null) throw new Error('test setup: fetched key package did not decode')
  const usedRef = await keyPackageRef({ keyPackage: publicPackage })

  const { welcome, invite } = await inviteWith(hub.identity.id, keyPackage)
  return { welcome, invite, usedRef }
}

/** Same, but from the hub's last-resort slot, which a fetch does not consume. */
async function inviteFromLastResortSlot(): Promise<InviteAndCommit> {
  const keyPackage = await hub.hubStore.fetchLastResortKeyPackage({ ownerDID: hub.identity.id })
  if (keyPackage == null) throw new Error('test setup: the last-resort slot is empty')
  return await inviteWith(hub.identity.id, keyPackage)
}

/** An invite for someone else entirely, so none of `hub.identity`'s retained bundles match it. */
async function inviteAStranger(): Promise<InviteAndCommit> {
  const stranger = randomIdentity()
  const bundle = await createKeyPackageBundle({ now: Date.now, identity: stranger })
  return await inviteWith(stranger.id, toB64(bundle.publicPackage))
}

describe('processWelcomeFromSources', () => {
  test('joins with the ordinary bundle the Welcome names, and releases it', async () => {
    const store = createMemoryKeyPackagePoolStore()
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 2,
      lowWater: 2,
    })
    await pool.ensureStocked().value
    const { welcome, invite, usedRef } = await inviteFromPool()

    const result = await processWelcomeFromSources({
      identity: hub.identity,
      invite,
      welcome,
      sources: [pool],
    })

    expect(result.group).toBeDefined()
    expect(result.releaseError).toBeUndefined()
    // A single-use private half is gone once its Welcome is processed. That deletion is the whole
    // forward-secrecy point of replenishing the pool at all.
    expect((await store.list(hub.identity.id)).map((entry) => entry.ref)).not.toContain(usedRef)
  })

  test('retains a last-resort bundle after its Welcome', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })
    const { ref } = await provisioner.ensureProvisioned().value
    const { welcome, invite } = await inviteFromLastResortSlot()

    await processWelcomeFromSources({
      identity: hub.identity,
      invite,
      welcome,
      sources: [provisioner],
    })

    // Deleting it would make the owner silently unaddable forever — the outage the slot exists to
    // prevent.
    expect((await store.list(hub.identity.id)).map((entry) => entry.ref)).toContain(ref)
  })

  test('throws naming the refs sought when nothing matches', async () => {
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store: createMemoryKeyPackagePoolStore(),
      target: 1,
      lowWater: 1,
    })
    await pool.ensureStocked().value
    const { welcome, invite } = await inviteAStranger()

    // Trying every bundle until one decrypts would turn "wrong Welcome" into a crypto error with no
    // diagnosis; naming the refs says which package the sender expected. Pinning only the fixed
    // wording would let the interpolated refs silently be dropped from the message, so this also
    // requires the Welcome's own sought ref to actually appear in it.
    const [sought] = welcomeKeyPackageRefs(welcome)
    if (sought == null) throw new Error('test setup: the Welcome names no refs')

    await expect(
      processWelcomeFromSources({
        identity: hub.identity,
        invite,
        welcome,
        sources: [pool],
      }),
    ).rejects.toThrow(new RegExp(`no retained key package matches.*${escapeRegExp(sought)}`))
  })

  test('a failed release surfaces on the result rather than failing the join', async () => {
    const inner = createMemoryKeyPackagePoolStore()
    const store = {
      ...inner,
      delete: vi.fn(async () => {
        throw new Error('store offline')
      }),
    }
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 1,
      lowWater: 1,
    })
    await pool.ensureStocked().value
    const { welcome, invite } = await inviteFromPool()

    const result = await processWelcomeFromSources({
      identity: hub.identity,
      invite,
      welcome,
      sources: [pool],
    })

    // The join succeeded and the caller must get their group; the undeleted private half is a real
    // problem they still need told about, so it rides a separate channel.
    expect(result.group).toBeDefined()
    expect(result.releaseError?.message).toMatch(/store offline/)
  })

  test('a release rejecting with a non-Error value is still wrapped as an Error', async () => {
    const inner = createMemoryKeyPackagePoolStore()
    const store = {
      ...inner,
      // A store implementation is free to reject with anything; the wrapper must not assume Error.
      delete: vi.fn(async () => {
        throw 'store offline: not an Error instance'
      }),
    }
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 1,
      lowWater: 1,
    })
    await pool.ensureStocked().value
    const { welcome, invite } = await inviteFromPool()

    const result = await processWelcomeFromSources({
      identity: hub.identity,
      invite,
      welcome,
      sources: [pool],
    })

    expect(result.group).toBeDefined()
    expect(result.releaseError).toBeInstanceOf(Error)
    expect(result.releaseError?.message).toMatch(/store offline: not an Error instance/)
  })

  test('scans past a source that does not match before checking one that does', async () => {
    const poolStore = createMemoryKeyPackagePoolStore()
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store: poolStore,
      target: 2,
      lowWater: 2,
    })
    await pool.ensureStocked().value
    const lastResortStore = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store: lastResortStore,
    })
    const { ref } = await provisioner.ensureProvisioned().value
    const poolRefsBefore = (await poolStore.list(hub.identity.id)).map((entry) => entry.ref)

    // The Welcome names the PROVISIONER's bundle, not any of the pool's. A `[x].slice(0, 1)`-style
    // regression that only ever checks the first source would report no match here.
    const { welcome, invite } = await inviteFromLastResortSlot()

    const result = await processWelcomeFromSources({
      identity: hub.identity,
      invite,
      welcome,
      sources: [pool, provisioner],
    })

    expect(result.group).toBeDefined()
    expect(result.releaseError).toBeUndefined()
    // Retained: the match came from the provisioner, whose release is a no-op.
    expect((await lastResortStore.list(hub.identity.id)).map((entry) => entry.ref)).toContain(ref)
    // Untouched: the pool was scanned (and skipped) but nothing in it matched, so nothing released.
    expect((await poolStore.list(hub.identity.id)).map((entry) => entry.ref)).toEqual(
      poolRefsBefore,
    )
  })

  test('a corrupt pool record does not block a join via the provisioner fallback', async () => {
    const poolStore = createMemoryKeyPackagePoolStore()
    // A record that fails to round-trip: `pool.bundles()` throws loudly for it, same as
    // `pool.test.ts`'s "throws on a record that does not round-trip" case.
    await poolStore.put({
      ownerDID: hub.identity.id,
      record: {
        kind: 'ordinary',
        ref: 'corrupt',
        keyPackage: 'not-a-key-package',
        privatePackage: 'not-a-private-package',
        notAfter: Math.floor(Date.now() / 1000) + 86_400,
      },
    })
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store: poolStore,
      target: 1,
      lowWater: 1,
    })
    const lastResortStore = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store: lastResortStore,
    })
    const { ref } = await provisioner.ensureProvisioned().value
    const { welcome, invite } = await inviteFromLastResortSlot()

    const result = await processWelcomeFromSources({
      identity: hub.identity,
      invite,
      welcome,
      sources: [pool, provisioner],
    })

    // The corrupt record aborted only the pool's own scan; the provisioner was still reached and
    // the join went through — the whole point of isolating each source.
    expect(result.group).toBeDefined()
    expect(result.sourceErrors).toHaveLength(1)
    expect(result.sourceErrors?.[0]?.message).toMatch(/did not decode/)
    expect((await lastResortStore.list(hub.identity.id)).map((entry) => entry.ref)).toContain(ref)
  })

  test('names a source that could not be read when nothing matches at all', async () => {
    const poolStore = createMemoryKeyPackagePoolStore()
    await poolStore.put({
      ownerDID: hub.identity.id,
      record: {
        kind: 'ordinary',
        ref: 'corrupt',
        keyPackage: 'not-a-key-package',
        privatePackage: 'not-a-private-package',
        notAfter: Math.floor(Date.now() / 1000) + 86_400,
      },
    })
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store: poolStore,
      target: 1,
      lowWater: 1,
    })
    const { welcome, invite } = await inviteAStranger()

    // "No bundle matched" and "a store could not be read" are different problems; hiding the
    // second would send the caller looking for a Welcome mismatch that does not exist.
    await expect(
      processWelcomeFromSources({
        identity: hub.identity,
        invite,
        welcome,
        sources: [pool],
      }),
    ).rejects.toThrow(/source\(s\) could not be read.*did not decode/)
  })
})

test('a bundle survives the hub record round trip', async () => {
  const bundle = await createKeyPackageBundle({ identity: hub.identity, now: Date.now })
  const ref = await keyPackageRef({ keyPackage: bundle.publicPackage })
  const [loaded] = toBundles(
    [
      {
        kind: 'ordinary' as const,
        ref,
        keyPackage: toB64(bundle.publicPackage),
        privatePackage: toB64(bundle.privatePackage),
        notAfter: Number(readKeyPackageInfo(bundle.publicPackage).notAfter),
      },
    ],
    hub.identity.id,
    'ordinary',
  )
  if (loaded == null) throw new Error('Missing stored bundle')
  const { welcome, invite } = await inviteWith(hub.identity.id, toB64(loaded.publicPackage))
  const { group } = await processWelcome({
    identity: hub.identity,
    welcome,
    invite,
    keyPackageBundle: loaded,
  })
  expect(group.findMemberLeafIndex(hub.identity.id)).not.toBeNull()
})
