import { blake3B64U } from '@kokuin/crypto'
import { createMultiKeyIdentity } from '@kokuin/token'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import {
  commitInvite,
  createInvite,
  encodeGroupAnchor,
  removeMember,
  serializeGroupState,
} from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { createDeviceCommitJournal } from '../src/commit-journal.js'
import { encodeCommitRecord } from '../src/commit-record.js'
import { createDevice } from '../src/device.js'
import { decodeRequest, signInvite } from '../src/envelope.js'
import { createDeviceGroupRegistry } from '../src/group-registry.js'
import { createDeviceJoins } from '../src/joins.js'

for (const hubURL of ['HTTPS://HUB.EXAMPLE:443', 'http://hub.example/']) {
  test(`readInvite validates and canonicalises ${hubURL}`, async () => {
    const identity = await createMultiKeyIdentity({
      writeSeed: crypto.getRandomValues(new Uint8Array(32)),
      authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
      agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
    })
    const device = await createDevice({
      identity,
      storage: await createMemoryDeviceWorld().open(),
      runtime: createRuntime(),
      protocols: {},
      handlers: () => ({}),
    })
    try {
      const invite = await signInvite({
        identity,
        recipient: identity.id,
        requestDigest: 'digest',
        body: {
          groupID: 'group',
          anchored: false,
          hubURL,
          hubServerDID: identity.id,
          hubStoreID: 'store',
          inviter: identity.id,
          welcome: new Uint8Array(),
          invite: {
            groupID: 'group',
            inviterID: identity.id,
            recipientDID: identity.id,
            ledgerEntries: [],
          },
        },
      })
      if (hubURL.startsWith('http:')) {
        await expect(device.readInvite(invite)).rejects.toThrow('Hub URL requires HTTPS')
        await expect(device.join(invite)).rejects.toThrow('Hub URL requires HTTPS')
      } else expect((await device.readInvite(invite)).hubURL).toBe('https://hub.example/')
    } finally {
      await device.dispose()
    }
  }, 30_000)
}

test('a rejoin creates no second receipt for an already reported refused commit accepted late', async () => {
  const real = await createRealGroupFactory(createLedgerEntrySlot)(1, 'rejoin-refusal')
  const member = real.members[0]
  if (member == null) throw new Error('Missing member')
  const storage = await createMemoryDeviceWorld().open()
  const groupID = member.handle.groupID
  const runtime = createRuntime()
  const registry = createDeviceGroupRegistry({ storage, runtime })
  const { groups } = await storage.device(storage.base)
  await groups.insert({
    groupID,
    revision: 0,
    status: 'active',
    membership: 0,
    anchored: false,
    anchor: encodeGroupAnchor(member.handle.anchor),
    hubStoreID: null,
    designatedHubURL: null,
    source: null,
    hubChange: null,
    installedPublishID: null,
    receipts: [],
  })
  await registry.seed({ groupID, handle: member.handle, cause: 'join' })
  const joins = createDeviceJoins({
    device: { identity: member.identity, storage, runtime, protocols: {}, handlers: () => ({}) },
    registry,
  })
  const pending = await joins.prepare()
  const leafIndex = real.committer.handle.findMemberLeafIndex(member.identity.id)
  if (leafIndex == null) throw new Error('Missing leaf')
  const removed = await removeMember({
    group: real.committer.handle,
    identity: real.committer.identity,
    leafIndex,
  })
  const { invite } = await createInvite({
    group: removed.newGroup,
    identity: real.committer.identity,
    recipientDID: member.identity.id,
    permission: 'member',
  })
  const joined = await commitInvite({
    group: removed.newGroup,
    identity: real.committer.identity,
    invite,
    keyPackage: decodeRequest(pending.request),
    now: Date.now,
  })
  const journal = createDeviceCommitJournal({ storage, groupID })
  await journal.put({
    publishID: 'refused',
    kind: 'remove',
    expectedHead: null,
    epoch: Number(member.handle.epoch),
    commit: new Uint8Array([1]),
    tokens: [],
    bodies: [],
    journal: encodeCommitRecord({
      kind: 'remove',
      candidate: serializeGroupState(member.handle),
      added: [],
      removed: [real.committer.identity.id],
    }),
  })
  await journal.clear({ publishID: 'refused', outcome: 'refused' })
  const current = await groups.get(groupID)
  if (current == null) throw new Error('Missing group')
  expect(current.receipts).toHaveLength(1)
  await groups.replace({ ...current, receipts: [] })
  await journal.acceptRefused({ publishID: 'refused', sequenceID: 'late' })
  const envelope = await signInvite({
    identity: real.committer.identity,
    recipient: member.identity.id,
    requestDigest: await blake3B64U({ input: pending.request }),
    body: {
      groupID,
      anchored: false,
      hubURL: 'https://hub.example/',
      hubServerDID: real.committer.identity.id,
      hubStoreID: 'store',
      inviter: real.committer.identity.id,
      invite: joined.invite,
      welcome: joined.welcomeMessage,
    },
  })
  try {
    await joins.join(envelope)
    expect((await groups.get(groupID))?.receipts).toEqual([])
    expect(await journal.get()).toBeNull()
  } finally {
    await registry.registry.dispose()
  }
})
