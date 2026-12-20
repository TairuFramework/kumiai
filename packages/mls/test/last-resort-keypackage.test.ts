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
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { engineKeyPackage } from './fixtures/engine.js'

describe('createLastResortKeyPackageBundle', () => {
  test('stamps the last_resort extension, carrying no data', async () => {
    const identity = await randomIdentity()
    const bundle = await createLastResortKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity }),
    )

    const extension = engineKeyPackage(bundle.publicPackage).extensions.find(
      (ext) => ext.extensionType === LAST_RESORT_EXTENSION_TYPE,
    )
    expect(extension).toBeDefined()
    expect(extension?.extensionData).toEqual(new Uint8Array(0))
    expect(bundle.ownerDID).toBe(identity.id)
  })

  test('an ordinary bundle carries no last_resort extension', async () => {
    const bundle = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: await randomIdentity() }),
    )
    expect(
      engineKeyPackage(bundle.publicPackage).extensions.some(
        (ext) => ext.extensionType === LAST_RESORT_EXTENSION_TYPE,
      ),
    ).toBe(false)
  })

  test('keeps the GREASE extensions ts-mls would otherwise have added', async () => {
    const identity = await randomIdentity()
    const seen = new Set<number>()
    for (let i = 0; i < 30; i++) {
      const bundle = await createLastResortKeyPackageBundle(
        fixtureOptions({ now: Date.now, identity }),
      )
      for (const ext of engineKeyPackage(bundle.publicPackage).extensions) {
        if (ext.extensionType !== LAST_RESORT_EXTENSION_TYPE && ext.extensionType !== 0xf103)
          seen.add(ext.extensionType)
      }
    }
    expect(seen.size).toBeGreaterThan(0)
    for (const type of seen) expect(greaseValues).toContain(type)
  })

  test('a peer that knows nothing about the extension still admits the member', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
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

    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'group:last-resort',
        resolveLedgerEntries,
      }),
    )
    const { invite } = await createInvite({
      group,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    publish(invite)

    const bundle = await createLastResortKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: bob }),
    )
    const added = await commitInvite({
      identity: identityForGroup(group),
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
      options: { resolveControllerChain: fixtureResolveControllerChain, resolveLedgerEntries },
    })

    expect(joined.findMemberLeafIndex(bob.id)).not.toBeNull()
  })

  test('the same last-resort bundle joins two different groups', async () => {
    const alice = await randomIdentity()
    const carol = await randomIdentity()
    const bob = await randomIdentity()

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

    const bundle = await createLastResortKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: bob }),
    )

    const { group: groupA } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'group:last-resort-a',
        resolveLedgerEntries,
      }),
    )
    const { invite: inviteA } = await createInvite({
      group: groupA,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    publish(inviteA)
    const addedA = await commitInvite({
      identity: identityForGroup(groupA),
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
      options: { resolveControllerChain: fixtureResolveControllerChain, resolveLedgerEntries },
    })

    const { group: groupB } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: carol,
        groupID: 'group:last-resort-b',
        resolveLedgerEntries,
      }),
    )
    const { invite: inviteB } = await createInvite({
      group: groupB,
      identity: carol,
      recipientDID: bob.id,
      permission: 'member',
    })
    publish(inviteB)
    const addedB = await commitInvite({
      identity: identityForGroup(groupB),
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
      options: { resolveControllerChain: fixtureResolveControllerChain, resolveLedgerEntries },
    })

    expect(joinedA.findMemberLeafIndex(bob.id)).not.toBeNull()
    expect(joinedB.findMemberLeafIndex(bob.id)).not.toBeNull()
  })
})

describe('last-resort key package lifetime', () => {
  afterEach(() => vi.useRealTimers())

  test('carries an explicit ~90-day lifetime, not ts-mls default ~15-day one', async () => {
    const bundle = await createLastResortKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: await randomIdentity(),
      }),
    )
    const { notBefore, notAfter } = engineKeyPackage(bundle.publicPackage).leafNode.lifetime
    const days = Number(notAfter - notBefore) / 86400
    expect(days).toBeCloseTo(91, 1)
  })

  test('an ordinary bundle carries the pinned ordinary lifetime', async () => {
    const bundle = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: await randomIdentity() }),
    )
    const { notBefore, notAfter } = engineKeyPackage(bundle.publicPackage).leafNode.lifetime
    const days = Number(notAfter - notBefore) / 86400
    expect(days).toBeCloseTo(ORDINARY_KEY_PACKAGE_LIFETIME_DAYS + 1, 1)
  })

  test('is still addable 60 days after it was generated', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const tokens = new Map<string, string>()
    const resolveLedgerEntries = async (ids: Array<string>) =>
      ids.map((id) => {
        const token = tokens.get(id)
        if (token == null) throw new Error(`unknown ledger entry ${id}`)
        return token
      })

    const bundle = await createLastResortKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: bob }),
    )
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'group:lifetime',
        resolveLedgerEntries,
      }),
    )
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
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: bundle.publicPackage,
      invite,
    })
    expect(added.welcomeMessage).toBeDefined()
  })
})

test('early injected clocks cannot wrap package lifetime bounds on the wire', async () => {
  const identity = await randomIdentity()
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
