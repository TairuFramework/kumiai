import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import {
  type MultiKeyIdentity,
  normalizeDID,
  randomIdentity,
  type SigningIdentity,
} from '@kokuin/token'
import { HubClient } from '@kumiai/hub-client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type { AuthorizeHook } from '@kumiai/hub-server'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import {
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  type GroupHandle,
  type GroupOptions,
  joinGroupExternal,
  ledgerEntryDigest,
  type MemberCredential,
  processWelcome,
  ROLE_ENTRY_TYPE,
  removeMember,
  signLedgerEntry,
} from '@kumiai/mls'
import { describe, expect, test } from 'vitest'

import { fixtureTopic } from './fixture-topic.js'
import { fixtureExternalOptions, fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { deviceIdentity } from './fixtures/device.js'

const unb64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64'))

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function groupTopic(groupID: string): string {
  return fixtureTopic(`group/${groupID}`)
}

type HubTransports = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>

function createTestHub(authorize?: AuthorizeHook) {
  const hubIdentity = randomIdentity()
  const firstTransports: HubTransports = new DirectTransports()
  const allTransports: Array<HubTransports> = [firstTransports]
  const hub = createHub({
    authorize,
    identity: hubIdentity,
    store: createMemoryStore(),
    transport: firstTransports.server,
    purge: false,
  })
  let firstUsed = false

  function connect(identity: SigningIdentity = randomIdentity()) {
    let transports: HubTransports
    if (firstUsed) {
      transports = new DirectTransports()
      allTransports.push(transports)
      hub.server.handle(transports.server)
    } else {
      transports = firstTransports
      firstUsed = true
    }
    const rawClient = new Client<HubProtocol>({
      transport: transports.client,
      identity,
      serverID: hubIdentity.id,
    })
    return { client: new HubClient({ client: rawClient }), identity }
  }

  async function dispose(): Promise<void> {
    await hub.server.dispose()
    await Promise.all(allTransports.map((transports) => transports.dispose()))
  }

  return { connect, dispose }
}

async function openReceiver(client: HubClient, topicID: string) {
  await client.subscribe({ topicID })
  const channel = client.receive()
  const reader = channel.readable.getReader()
  await delay(50)
  return { channel, reader }
}

async function nextCommitBytes<T extends { payload: string }>(
  reader: ReadableStreamDefaultReader<T>,
): Promise<Uint8Array> {
  const msg = await reader.read()
  if (msg.done || msg.value == null) throw new Error('expected a queued hub message')
  return unb64(msg.value.payload)
}

function mapResolver(tokens: Map<string, string>): GroupOptions['resolveLedgerEntries'] {
  return async (ids) => ids.map((id) => tokens.get(id)).filter((t): t is string => t != null)
}

async function inviteAndJoin(params: {
  inviterGroup: GroupHandle
  inviter: MultiKeyIdentity
  recipient: MultiKeyIdentity
  permission: 'admin' | 'member'
  recipientOptions?: GroupOptions
}): Promise<{ newGroup: GroupHandle; recipientGroup: GroupHandle; commitMessage: Uint8Array }> {
  const { invite } = await createInvite({
    group: params.inviterGroup,
    identity: params.inviter,
    recipientDID: params.recipient.id,
    permission: params.permission,
  })
  const keyPackageBundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: params.recipient,
    }),
  )
  const { commitMessage, welcomeMessage, newGroup } = await commitInvite({
    identity: params.inviter,
    now: Date.now,
    group: params.inviterGroup,
    keyPackage: keyPackageBundle.publicPackage,
    invite,
  })
  const { group: recipientGroup } = await processWelcome({
    identity: params.recipient,
    invite,
    welcome: welcomeMessage,
    keyPackageBundle,
    options: params.recipientOptions,
  })
  return { newGroup, recipientGroup, commitMessage }
}

describe('an admin-authored Remove converges to every peer over the hub', () => {
  test('a receiver applies the removal from wire bytes and drops the removed peer', async () => {
    const alice = await deviceIdentity()
    const bob = await deviceIdentity()
    const carol = await deviceIdentity()
    const groupID = `remove-${Math.random().toString(36).slice(2)}`

    const inviteTokens = new Map<string, string>()
    const { group: aliceGroup0 } = await createGroup(
      fixtureOptions({ now: Date.now, identity: alice, groupID }),
    )
    const { newGroup: aliceWithBob, recipientGroup: bobGroup } = await inviteAndJoin({
      inviterGroup: aliceGroup0,
      inviter: alice,
      recipient: bob,
      permission: 'member',
      recipientOptions: { resolveLedgerEntries: mapResolver(inviteTokens) },
    })

    const { invite: carolInvite } = await createInvite({
      group: aliceWithBob,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    for (const token of carolInvite.ledgerEntries) {
      inviteTokens.set(ledgerEntryDigest(token), token)
    }
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const addCarol = await commitInvite({
      identity: alice,
      now: Date.now,
      group: aliceWithBob,
      keyPackage: carolKP.publicPackage,
      invite: carolInvite,
    })
    await bobGroup.processMessage({ message: addCarol.commitMessage })

    const carolLeaf = addCarol.newGroup.findMemberLeafIndex(carol.id)
    if (carolLeaf == null) throw new Error('expected carol to hold a leaf')
    const removeCarol = await removeMember({
      identity: alice,
      group: addCarol.newGroup,
      leafIndex: carolLeaf,
    })

    const testHub = createTestHub(() => true)
    const { client: aliceHub } = testHub.connect(alice)
    const { client: bobHub } = testHub.connect(bob)
    const topic = groupTopic(groupID)
    await aliceHub.subscribe({ topicID: topic })
    const { channel, reader } = await openReceiver(bobHub, topic)

    await aliceHub.publish({ topicID: topic, payload: removeCarol.commitMessage })
    const received = await nextCommitBytes(reader)
    await bobGroup.processMessage({ message: received })

    expect(bobGroup.findMemberLeafIndex(carol.id)).toBeUndefined()
    expect(bobGroup.epoch).toBe(removeCarol.epoch)
    expect(bobGroup.listMembers().map((m) => normalizeDID(m.id))).not.toContain(
      normalizeDID(carol.id),
    )

    channel.close()
    await expect(channel).rejects.toEqual('Close')
    await delay(50)
    await testHub.dispose()
  })

  test('a member cannot author a Remove', async () => {
    const alice = await deviceIdentity()
    const bob = await deviceIdentity()
    const groupID = `remove-guard-${Math.random().toString(36).slice(2)}`

    const { group: aliceGroup0 } = await createGroup(
      fixtureOptions({ now: Date.now, identity: alice, groupID }),
    )
    const { recipientGroup: bobGroup } = await inviteAndJoin({
      inviterGroup: aliceGroup0,
      inviter: alice,
      recipient: bob,
      permission: 'member',
    })

    const aliceLeaf = bobGroup.findMemberLeafIndex(alice.id)
    if (aliceLeaf == null) throw new Error('expected alice to hold a leaf')

    await expect(
      removeMember({ identity: bob, group: bobGroup, leafIndex: aliceLeaf }),
    ).rejects.toThrow(/admin/)
  })
})

describe('a promotion travels with the commit that relies on it', () => {
  test('every peer folds the same roster after the promotion crosses the wire', async () => {
    const alice = await deviceIdentity()
    const bob = await deviceIdentity()
    const carol = await deviceIdentity()
    const groupID = `promote-${Math.random().toString(36).slice(2)}`
    const promotionTokens = new Map<string, string>()

    const { group: aliceGroup0 } = await createGroup(
      fixtureOptions({ now: Date.now, identity: alice, groupID }),
    )
    const { newGroup: aliceGroup, recipientGroup: bobGroup } = await inviteAndJoin({
      inviterGroup: aliceGroup0,
      inviter: alice,
      recipient: bob,
      permission: 'member',
      recipientOptions: { resolveLedgerEntries: mapResolver(promotionTokens) },
    })

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    promotionTokens.set(ledgerEntryDigest(promoteBob), promoteBob)
    const promotion = await commitLedgerEntries({
      identity: alice,
      group: aliceGroup,
      tokens: [promoteBob],
    })

    const testHub = createTestHub(() => true)
    const { client: aliceHub } = testHub.connect(alice)
    const { client: bobHub } = testHub.connect(bob)
    const topic = groupTopic(groupID)
    await aliceHub.subscribe({ topicID: topic })
    const { channel, reader } = await openReceiver(bobHub, topic)

    await aliceHub.publish({ topicID: topic, payload: promotion.commitMessage })
    const received = await nextCommitBytes(reader)
    await bobGroup.processMessage({ message: received })

    expect(promotion.newGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')

    channel.close()
    await expect(channel).rejects.toEqual('Close')
    await delay(50)
    await testHub.dispose()

    const { invite: carolInvite } = await createInvite({
      group: bobGroup,
      identity: bob,
      recipientDID: carol.id,
      permission: 'member',
    })
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const addCarol = await commitInvite({
      identity: bob,
      now: Date.now,
      group: bobGroup,
      keyPackage: carolKP.publicPackage,
      invite: carolInvite,
    })
    const { group: carolGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: carol,
      invite: carolInvite,
      welcome: addCarol.welcomeMessage,
      keyPackageBundle: carolKP,
    })

    expect(carolGroup.roster.roles.get(normalizeDID(alice.id))).toBe('admin')
    expect(carolGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(carolGroup.roster.roles.get(normalizeDID(carol.id))).toBe('member')
  })
})

describe('a missing ledger entry blocks a commit until it is resolved out of band', () => {
  test('processMessage rejects naming the missing entry, then a clean retry on the same handle succeeds', async () => {
    const alice = await deviceIdentity()
    const bob = await deviceIdentity()
    const groupID = `missing-entry-${Math.random().toString(36).slice(2)}`
    const promotionTokens = new Map<string, string>()

    const { group: aliceGroup0 } = await createGroup(
      fixtureOptions({ now: Date.now, identity: alice, groupID }),
    )
    const { newGroup: aliceGroup, recipientGroup: bobGroup } = await inviteAndJoin({
      inviterGroup: aliceGroup0,
      inviter: alice,
      recipient: bob,
      permission: 'member',
      recipientOptions: { resolveLedgerEntries: mapResolver(promotionTokens) },
    })

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    const promoteID = ledgerEntryDigest(promoteBob)
    const promotion = await commitLedgerEntries({
      identity: alice,
      group: aliceGroup,
      tokens: [promoteBob],
    })

    const testHub = createTestHub(() => true)
    const { client: aliceHub } = testHub.connect(alice)
    const { client: bobHub } = testHub.connect(bob)
    const topic = groupTopic(groupID)
    await aliceHub.subscribe({ topicID: topic })
    const { channel, reader } = await openReceiver(bobHub, topic)

    await aliceHub.publish({ topicID: topic, payload: promotion.commitMessage })
    const received = await nextCommitBytes(reader)

    const epochBefore = bobGroup.epoch
    await expect(bobGroup.processMessage({ message: received })).rejects.toMatchObject({
      name: 'MissingLedgerEntriesError',
      ids: [promoteID],
    })
    expect(bobGroup.epoch).toBe(epochBefore)

    promotionTokens.set(promoteID, promoteBob)
    await bobGroup.processMessage({ message: received })

    expect(bobGroup.epoch).toBe(epochBefore + 1n)
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')

    channel.close()
    await expect(channel).rejects.toEqual('Close')
    await delay(50)
    await testHub.dispose()
  })
})

describe('a roster member may resync; a stranger may not', () => {
  test('a legitimate member resync is accepted and converges', async () => {
    const alice = await deviceIdentity()
    const bob = await deviceIdentity()
    const groupID = `resync-${Math.random().toString(36).slice(2)}`

    const { group: aliceGroup0 } = await createGroup(
      fixtureOptions({ now: Date.now, identity: alice, groupID }),
    )
    const { newGroup: aliceGroup, recipientGroup: bobGroupInitial } = await inviteAndJoin({
      inviterGroup: aliceGroup0,
      inviter: alice,
      recipient: bob,
      permission: 'member',
    })
    const bobCredential = bobGroupInitial.credential

    const testHub = createTestHub(() => true)
    const { client: aliceHub } = testHub.connect(alice)
    const { client: bobHub } = testHub.connect(bob)
    const topic = groupTopic(groupID)
    const { channel, reader } = await openReceiver(aliceHub, topic)

    const { groupInfo } = await exportGroupInfo({ group: aliceGroup })
    const { commitMessage } = await joinGroupExternal(
      fixtureExternalOptions({
        options: { resolveControllerChain: fixtureResolveControllerChain },
        now: Date.now,
        identity: bob,
        groupInfo,
        credential: bobCredential,
        resync: true,
      }),
    )

    const epochBefore = aliceGroup.epoch
    await bobHub.publish({ topicID: topic, payload: commitMessage })
    const received = await nextCommitBytes(reader)
    await aliceGroup.processMessage({ message: received })

    expect(aliceGroup.epoch).toBe(epochBefore + 1n)
    expect(aliceGroup.findMemberLeafIndex(bob.id)).toBeDefined()
    expect(aliceGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')

    channel.close()
    await expect(channel).rejects.toEqual('Close')
    await delay(50)
    await testHub.dispose()
  })

  test('a stranger with a leaked groupInfo cannot construct a well-formed external commit', async () => {
    const alice = await deviceIdentity()
    const bob = await deviceIdentity()
    const mallory = await deviceIdentity()
    const groupID = `resync-stranger-${Math.random().toString(36).slice(2)}`

    const { group: aliceGroup0 } = await createGroup(
      fixtureOptions({ now: Date.now, identity: alice, groupID }),
    )
    const { newGroup: aliceGroup } = await inviteAndJoin({
      inviterGroup: aliceGroup0,
      inviter: alice,
      recipient: bob,
      permission: 'member',
    })

    const { groupInfo } = await exportGroupInfo({ group: aliceGroup })
    const malloryCredential: MemberCredential = { id: mallory.id, groupID }

    const epochBefore = aliceGroup.epoch
    const rosterBefore = [...aliceGroup.roster.roles.entries()]

    await expect(
      joinGroupExternal(
        fixtureExternalOptions({
          options: { resolveControllerChain: fixtureResolveControllerChain },
          now: Date.now,
          identity: mallory,
          groupInfo,
          credential: malloryCredential,
          resync: true,
        }),
      ),
    ).rejects.toThrow(/resync|leaf/i)

    expect(aliceGroup.epoch).toBe(epochBefore)
    expect(aliceGroup.findMemberLeafIndex(mallory.id)).toBeUndefined()
    expect([...aliceGroup.roster.roles.entries()]).toEqual(rosterBefore)
  })
})
