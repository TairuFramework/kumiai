import { randomIdentity } from '@kokuin/token'
import {
  commitInvite,
  createGroup,
  createInvite,
  createLastResortKeyPackageBundle,
  encodeKeyPackage,
  encodePrivateKeyPackage,
  type Invite,
  keyPackageRef,
  ledgerEntryDigest,
  processWelcome,
} from '@kumiai/mls'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { createLastResortProvisioner } from '../src/provisioner.js'
import { createMemoryLastResortStore, type LastResortRecord } from '../src/store.js'
import { createTestHub, type TestHub } from './fixtures/hub.js'

function createLedger() {
  const tokens = new Map<string, string>()
  return {
    publish: (invite: Invite) => {
      for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
    },
    resolveLedgerEntries: async (ids: Array<string>) =>
      ids.map((id) => {
        const token = tokens.get(id)
        if (token == null) throw new Error(`unknown ledger entry ${id}`)
        return token
      }),
  }
}

let hub: TestHub

beforeEach(() => {
  hub = createTestHub()
})

afterEach(async () => {
  await hub.dispose()
})

describe('bundles', () => {
  test('returns the retained bundles newest first', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const first = await provisioner.ensureProvisioned().value
    const original = (await store.list(hub.identity.id))[0]
    expect(original).toBeDefined()
    if (original == null) return
    await store.put({
      ownerDID: hub.identity.id,
      record: {
        ...original,
        notAfter: Math.floor(Date.now() / 1000) + 10 * 86_400,
      },
    })
    const second = await provisioner.ensureProvisioned().value

    const bundles = await provisioner.bundles()
    expect(bundles).toHaveLength(2)
    expect(bundles.map((b) => b.ownerDID)).toEqual([hub.identity.id, hub.identity.id])

    expect(
      await Promise.all(bundles.map((b) => keyPackageRef({ keyPackage: b.publicPackage }))),
    ).toEqual([second.ref, first.ref])
  })

  test('a notAfter tie breaks on ref, agreeing with which record holds the slot', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    await provisioner.ensureProvisioned().value
    const first = (await store.list(hub.identity.id))[0]
    expect(first).toBeDefined()
    if (first == null) return

    const secondBundle = await createLastResortKeyPackageBundle({
      now: Date.now,
      identity: hub.identity,
    })
    const secondRecord: LastResortRecord = {
      kind: 'last-resort',
      ref: await keyPackageRef({ keyPackage: secondBundle.publicPackage }),
      keyPackage: encodeKeyPackage(secondBundle.publicPackage),
      privatePackage: encodePrivateKeyPackage(secondBundle.privatePackage),
      notAfter: first.notAfter,
      uploadedAt: Date.now(),
    }
    await store.put({ ownerDID: hub.identity.id, record: secondRecord })

    const bundles = await provisioner.bundles()
    expect(bundles).toHaveLength(2)
    const [leader] = bundles
    expect(leader).toBeDefined()
    if (leader == null) return
    const leaderRef = await keyPackageRef({ keyPackage: leader.publicPackage })
    const expectedLeader = [first.ref, secondRecord.ref].sort().at(-1)
    expect(leaderRef).toBe(expectedLeader)

    const settled = await provisioner.ensureProvisioned().value
    expect(settled.ref).toBe(expectedLeader)
  })

  test('throws on a record whose private package will not decode', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    await provisioner.ensureProvisioned().value
    const record = (await store.list(hub.identity.id))[0]
    expect(record).toBeDefined()
    if (record == null) return
    await store.put({
      ownerDID: hub.identity.id,
      record: { ...record, privatePackage: 'not base64 !!!' },
    })

    await expect(provisioner.bundles()).rejects.toThrow(record.ref)
  })

  test('throws on a record whose public package will not decode', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    await provisioner.ensureProvisioned().value
    const record = (await store.list(hub.identity.id))[0]
    expect(record).toBeDefined()
    if (record == null) return
    await store.put({
      ownerDID: hub.identity.id,
      record: { ...record, keyPackage: 'not base64 !!!' },
    })

    await expect(provisioner.bundles()).rejects.toThrow(record.ref)
  })

  test('an owner with no records returns an empty array', async () => {
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store: createMemoryLastResortStore(),
    })

    expect(await provisioner.bundles()).toEqual([])
  })
})

describe('a provisioned bundle against real MLS', () => {
  test('joins a group using only what the store gave back', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })
    await provisioner.ensureProvisioned().value

    const [bundle] = await provisioner.bundles()
    expect(bundle).toBeDefined()
    if (bundle == null) return

    const alice = randomIdentity()
    const ledger = createLedger()
    const { group } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'group:provisioned',
      resolveLedgerEntries: ledger.resolveLedgerEntries,
    })
    const { invite } = await createInvite({
      group,
      identity: alice,
      recipientDID: hub.identity.id,
      permission: 'member',
    })
    ledger.publish(invite)

    const added = await commitInvite({
      now: Date.now,
      group,
      keyPackage: bundle.publicPackage,
      invite,
    })
    const { group: joined } = await processWelcome({
      identity: hub.identity,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      ratchetTree: added.newGroup.state.ratchetTree,
      options: { resolveLedgerEntries: ledger.resolveLedgerEntries },
    })

    expect(joined.findMemberLeafIndex(hub.identity.id)).not.toBeNull()
  })

  test('the same provisioned bundle joins two different groups', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })
    await provisioner.ensureProvisioned().value

    const [bundle] = await provisioner.bundles()
    expect(bundle).toBeDefined()
    if (bundle == null) return

    const ledger = createLedger()
    const join = async (inviter: ReturnType<typeof randomIdentity>, groupID: string) => {
      const { group } = await createGroup({
        now: Date.now,
        identity: inviter,
        groupID,
        resolveLedgerEntries: ledger.resolveLedgerEntries,
      })
      const { invite } = await createInvite({
        group,
        identity: inviter,
        recipientDID: hub.identity.id,
        permission: 'member',
      })
      ledger.publish(invite)
      const added = await commitInvite({
        now: Date.now,
        group,
        keyPackage: bundle.publicPackage,
        invite,
      })
      const { group: joined } = await processWelcome({
        identity: hub.identity,
        invite,
        welcome: added.welcomeMessage,
        keyPackageBundle: bundle,
        ratchetTree: added.newGroup.state.ratchetTree,
        options: { resolveLedgerEntries: ledger.resolveLedgerEntries },
      })
      return joined
    }

    const joinedA = await join(randomIdentity(), 'group:provisioned-a')
    const joinedB = await join(randomIdentity(), 'group:provisioned-b')

    expect(joinedA.findMemberLeafIndex(hub.identity.id)).not.toBeNull()
    expect(joinedB.findMemberLeafIndex(hub.identity.id)).not.toBeNull()
  })
})
