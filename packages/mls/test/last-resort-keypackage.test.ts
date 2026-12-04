import { randomIdentity } from '@kokuin/token'
import { decode, encode, greaseValues, keyPackageDecoder, keyPackageEncoder } from 'ts-mls'
import { afterEach, describe, expect, test, vi } from 'vitest'

import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  createLastResortKeyPackageBundle,
  LAST_RESORT_EXTENSION_TYPE,
  ORDINARY_KEY_PACKAGE_LIFETIME_DAYS,
  processWelcome,
} from '../src/group.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import type { Invite } from '../src/types.js'
import { engineKeyPackage } from './fixtures/engine.js'

describe('createLastResortKeyPackageBundle', () => {
  test('stamps the last_resort extension, carrying no data', async () => {
    const identity = randomIdentity()
    const bundle = await createLastResortKeyPackageBundle({ now: Date.now, identity })

    const extension = engineKeyPackage(bundle.publicPackage).extensions.find(
      (ext) => ext.extensionType === LAST_RESORT_EXTENSION_TYPE,
    )
    expect(extension).toBeDefined()
    expect(extension?.extensionData).toEqual(new Uint8Array(0))
    expect(bundle.ownerDID).toBe(identity.id)
  })

  test('an ordinary bundle carries no last_resort extension', async () => {
    const bundle = await createKeyPackageBundle({ now: Date.now, identity: randomIdentity() })
    expect(
      engineKeyPackage(bundle.publicPackage).extensions.some(
        (ext) => ext.extensionType === LAST_RESORT_EXTENSION_TYPE,
      ),
    ).toBe(false)
  })

  /**
   * Passing `extensions` at all suppresses ts-mls's own default of `greaseExtensions(...)`, so an
   * implementation that hands over a bare `[last_resort]` list silently drops the stack's GREASE.
   * Grease is probabilistic (0.1 per value over 15 values), so presence is asserted across a
   * sample: P(no grease in any of 30 packages) = 0.9^(15*30), which is not a flake risk.
   */
  test('keeps the GREASE extensions ts-mls would otherwise have added', async () => {
    const identity = randomIdentity()
    const seen = new Set<number>()
    for (let i = 0; i < 30; i++) {
      const bundle = await createLastResortKeyPackageBundle({ now: Date.now, identity })
      for (const ext of engineKeyPackage(bundle.publicPackage).extensions) {
        if (ext.extensionType !== LAST_RESORT_EXTENSION_TYPE) seen.add(ext.extensionType)
      }
    }
    expect(seen.size).toBeGreaterThan(0)
    // Whatever showed up is grease and nothing else — no stray extension type leaked in.
    for (const type of seen) expect(greaseValues).toContain(type)
  })

  /**
   * The premise GREASE rests on, verified rather than assumed: a peer that has never heard of
   * extension 0x000A still adds the leaf to an anchored group. If this ever fails, the flag is
   * unusable and the hub-side plumbing has nothing safe to serve.
   */
  test('a peer that knows nothing about the extension still admits the member', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const tokens = new Map<string, string>()
    const publish = (invite: Invite) => {
      for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
    }
    const resolveLedgerEntries = async (ids: Array<string>) =>
      ids.map((id) => {
        const token = tokens.get(id)
        if (token == null) throw new Error(`unknown ledger entry ${id}`)
        return token
      })

    const { group } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'group:last-resort',
      resolveLedgerEntries,
    })
    const { invite } = await createInvite({
      group,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    publish(invite)

    const bundle = await createLastResortKeyPackageBundle({ now: Date.now, identity: bob })
    const added = await commitInvite({
      now: Date.now,
      group,
      keyPackage: bundle.publicPackage,
      invite,
    })
    const { group: joined } = await processWelcome({
      identity: bob,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      options: { resolveLedgerEntries },
    })

    expect(joined.findMemberLeafIndex(bob.id)).not.toBeNull()
  })

  /**
   * The feature's central claim is that the SAME bundle joins a second group after the first —
   * not just that the hub will hand it out twice, but that MLS itself accepts it a second time.
   * Every other test here proves the hub side; this proves the bundle is actually reusable by
   * joining two independent groups, created by two different inviters, with one bundle.
   */
  test('the same last-resort bundle joins two different groups', async () => {
    const alice = randomIdentity()
    const carol = randomIdentity()
    const bob = randomIdentity()

    const tokens = new Map<string, string>()
    const publish = (invite: Invite) => {
      for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
    }
    const resolveLedgerEntries = async (ids: Array<string>) =>
      ids.map((id) => {
        const token = tokens.get(id)
        if (token == null) throw new Error(`unknown ledger entry ${id}`)
        return token
      })

    const bundle = await createLastResortKeyPackageBundle({ now: Date.now, identity: bob })

    const { group: groupA } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'group:last-resort-a',
      resolveLedgerEntries,
    })
    const { invite: inviteA } = await createInvite({
      group: groupA,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    publish(inviteA)
    const addedA = await commitInvite({
      now: Date.now,
      group: groupA,
      keyPackage: bundle.publicPackage,
      invite: inviteA,
    })
    const { group: joinedA } = await processWelcome({
      identity: bob,
      invite: inviteA,
      welcome: addedA.welcomeMessage,
      keyPackageBundle: bundle,
      options: { resolveLedgerEntries },
    })

    const { group: groupB } = await createGroup({
      now: Date.now,
      identity: carol,
      groupID: 'group:last-resort-b',
      resolveLedgerEntries,
    })
    const { invite: inviteB } = await createInvite({
      group: groupB,
      identity: carol,
      recipientDID: bob.id,
      permission: 'member',
    })
    publish(inviteB)
    const addedB = await commitInvite({
      now: Date.now,
      group: groupB,
      keyPackage: bundle.publicPackage,
      invite: inviteB,
    })
    const { group: joinedB } = await processWelcome({
      identity: bob,
      invite: inviteB,
      welcome: addedB.welcomeMessage,
      keyPackageBundle: bundle,
      options: { resolveLedgerEntries },
    })

    expect(joinedA.findMemberLeafIndex(bob.id)).not.toBeNull()
    expect(joinedB.findMemberLeafIndex(bob.id)).not.toBeNull()
  })
})

describe('last-resort key package lifetime', () => {
  afterEach(() => vi.useRealTimers())

  /**
   * A last-resort package is a standing availability floor, so its lifetime IS the feature's expiry
   * date. ts-mls's `defaultLifetime()` is ~15 days ("Half month"), which would quietly turn the slot
   * into a full-but-dead one a fortnight after upload — worse than an empty slot, because the hub
   * keeps serving it and every Add fails at the inviter.
   */
  test('carries an explicit ~90-day lifetime, not ts-mls default ~15-day one', async () => {
    const bundle = await createLastResortKeyPackageBundle({
      now: Date.now,
      identity: randomIdentity(),
    })
    const { notBefore, notAfter } = engineKeyPackage(bundle.publicPackage).leafNode.lifetime
    const days = Number(notAfter - notBefore) / 86400
    // 90 days forward, plus the one day of back-dating that absorbs clock skew between peers.
    expect(days).toBeCloseTo(91, 1)
  })

  test('an ordinary bundle carries the pinned ordinary lifetime', async () => {
    const bundle = await createKeyPackageBundle({ now: Date.now, identity: randomIdentity() })
    const { notBefore, notAfter } = engineKeyPackage(bundle.publicPackage).leafNode.lifetime
    const days = Number(notAfter - notBefore) / 86400
    // ORDINARY_KEY_PACKAGE_LIFETIME_DAYS forward, plus the one day of back-dating for clock skew.
    expect(days).toBeCloseTo(ORDINARY_KEY_PACKAGE_LIFETIME_DAYS + 1, 1)
  })

  /**
   * The lifetime is enforced by the INVITER (ts-mls checks it when `sentByClient`), so this asserts
   * the end-to-end consequence rather than a field: the package must still be usable well past the
   * old 15-day cliff.
   */
  test('is still addable 60 days after it was generated', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const tokens = new Map<string, string>()
    const resolveLedgerEntries = async (ids: Array<string>) =>
      ids.map((id) => {
        const token = tokens.get(id)
        if (token == null) throw new Error(`unknown ledger entry ${id}`)
        return token
      })

    const bundle = await createLastResortKeyPackageBundle({ now: Date.now, identity: bob })
    const { group } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'group:lifetime',
      resolveLedgerEntries,
    })
    const { invite } = await createInvite({
      group,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)

    vi.useFakeTimers()
    vi.setSystemTime(Date.now() + 60 * 86400 * 1000)

    const added = await commitInvite({
      now: Date.now,
      group,
      keyPackage: bundle.publicPackage,
      invite,
    })
    expect(added.welcomeMessage).toBeDefined()
  })
})

test('early injected clocks cannot wrap package lifetime bounds on the wire', async () => {
  const identity = randomIdentity()
  for (const create of [createKeyPackageBundle, createLastResortKeyPackageBundle]) {
    const bundle = await create({ identity, now: () => 150_000 })
    const decoded = decode(
      keyPackageDecoder,
      encode(keyPackageEncoder, engineKeyPackage(bundle.publicPackage)),
    )
    expect(decoded?.leafNode.lifetime.notBefore).toBe(0n)
    expect(decoded?.leafNode.lifetime).toEqual(
      engineKeyPackage(bundle.publicPackage).leafNode.lifetime,
    )
    expect(decoded?.leafNode.lifetime.notAfter).toBeGreaterThan(150n)
  }
})
