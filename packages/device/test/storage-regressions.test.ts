import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { expect, test } from 'vitest'

test('transaction local logs refuse calls', async () => {
  const s = await createMemoryDeviceWorld().open()
  await s.withTransaction(s.base, async (tx) => {
    const { localLog } = await s.group(tx, 'g')
    const member = { subscriberDID: 'reader', topicID: 'topic' }
    await expect(localLog.storeID()).rejects.toThrow()
    await expect(localLog.subscribe(member)).rejects.toThrow()
    await expect(localLog.unsubscribe(member)).rejects.toThrow()
    await expect(localLog.fetchTopic(member)).rejects.toThrow()
    await expect(
      localLog.publish({ senderDID: 'writer', topicID: 'topic', payload: new Uint8Array([1]) }),
    ).rejects.toThrow()
  })
})

test('same group journal and base outbox writes both survive', async () => {
  const s = await createMemoryDeviceWorld().open()
  const outbox = {
    seq: 1,
    protocol: 'chat',
    prc: 'event',
    data: new Uint8Array([8]),
    lastAttempt: null,
  }
  await s.withTransaction(s.base, async (tx) => {
    const g = await s.group(tx, 'g')
    await g.commitJournal.put({
      publishID: 'commit',
      expectedHead: null,
      epoch: 1,
      commit: new Uint8Array([2]),
      tokens: [],
      bodies: [],
      kind: 'ledger',
      journal: new Uint8Array([3]),
    })
    await g.anchor.save({ proved: null, anchor: { secret: new Uint8Array([7]), epoch: 1 } })
    await (await s.store(tx)).save({
      groupID: 'g',
      serialized: {
        mlsState: new Uint8Array([1]),
        credential: '{}',
        epoch: 1,
        ledgerEntries: '[]',
        capabilityTokens: '[]',
        capabilityTokenHistory: '[]',
      },
      stateVersion: 0,
      expected: null,
    })
    await (await s.group(s.base, 'g')).appOutbox.put(outbox)
  })
  const g = await s.group(s.base, 'g')
  expect(await g.appOutbox.list()).toEqual([outbox])
  expect(await g.commitJournal.get()).not.toBeNull()
  expect(await g.anchor.load()).not.toBeNull()
  expect(await (await s.store(s.base)).get('g')).toBeDefined()
})

test('clear membership conflicts atomically with concurrent outbox insertion', async () => {
  const s = await createMemoryDeviceWorld().open()
  const g = await s.group(s.base, 'g')
  await g.recoveryJournal.putIntent(new Uint8Array([1]))
  const outbox = {
    seq: 1,
    protocol: 'chat',
    prc: 'event',
    data: new Uint8Array([8]),
    lastAttempt: null,
  }
  await expect(
    s.withTransaction(s.base, async (tx) => {
      await s.clearMembership(tx, 'g')
      await g.appOutbox.put(outbox)
    }),
  ).rejects.toThrow('Storage conflict')
  expect(await g.appOutbox.list()).toEqual([outbox])
  expect(await g.recoveryJournal.getIntent()).toEqual(new Uint8Array([1]))
})

test('outbox and cursor keys merge independently', async () => {
  const s = await createMemoryDeviceWorld().open()
  const base = await s.group(s.base, 'g')
  const entry = {
    seq: 1,
    protocol: 'chat',
    prc: 'event',
    data: new Uint8Array([8]),
    lastAttempt: null,
  }
  await s.withTransaction(s.base, async (tx) => {
    const group = await s.group(tx, 'g')
    await group.appOutbox.put(entry)
    await group.appCursor.save({ source: 'source', topicID: 'a', position: '1' })
    await base.appOutbox.put({ ...entry, seq: 2 })
    await base.appCursor.save({ source: 'source', topicID: 'b', position: '2' })
  })
  expect((await base.appOutbox.list()).map((e) => e.seq)).toEqual([1, 2])
  expect(await base.appCursor.load({ source: 'source', topicID: 'a' })).toBe('1')
  expect(await base.appCursor.load({ source: 'source', topicID: 'b' })).toBe('2')
})

test('source detachment conflicts with concurrent writes it clears', async () => {
  const s = await createMemoryDeviceWorld().open()
  const base = await s.group(s.base, 'g')
  await (await s.device(s.base)).groups.insert({
    groupID: 'g',
    revision: 0,
    status: 'active',
    membership: 1,
    anchored: false,
    anchor: new Uint8Array([1]),
    hubStoreID: null,
    designatedHubURL: null,
    source: { logSource: 'hub:old', hubURL: 'https://hub.example/', hubStoreID: 'old' },
    hubChange: null,
    installedPublishID: null,
    receipts: [],
  })
  await base.recoveryJournal.putIntent(new Uint8Array([1]))
  const entry = {
    seq: 1,
    protocol: 'chat',
    prc: 'event',
    data: new Uint8Array([8]),
    lastAttempt: { epoch: 1, floor: '1', attempts: 1 },
  }
  await expect(
    s.withTransaction(s.base, async (tx) => {
      await s.detachSource(tx, 'g')
      await base.appOutbox.put(entry)
    }),
  ).rejects.toThrow('Storage conflict')
  expect(await base.appOutbox.list()).toEqual([entry])
  expect(await base.recoveryJournal.getIntent()).toEqual(new Uint8Array([1]))
})

test('membership cleanup conflicts with concurrent local log writes', async () => {
  const s = await createMemoryDeviceWorld().open()
  const log = (await s.group(s.base, 'g')).localLog
  const member = { subscriberDID: 'reader', topicID: 'topic' }
  await log.subscribe(member)
  await expect(
    s.withTransaction(s.base, async (tx) => {
      await s.clearMembership(tx, 'g')
      await log.publish({
        senderDID: 'writer',
        topicID: 'topic',
        payload: new Uint8Array([1]),
        retain: 'log',
      })
    }),
  ).rejects.toThrow('Storage conflict')
  expect((await log.fetchTopic(member)).messages).toHaveLength(1)
})
