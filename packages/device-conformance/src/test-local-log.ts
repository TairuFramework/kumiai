import { HubErrors } from '@kumiai/hub-protocol'
import { describe, expect, test } from 'vitest'

import type { ConformanceDeviceStorage } from './storage.js'
import type { DeviceStorageConformanceParams } from './suite.js'

export function testLocalLog<TScope>(
  params: DeviceStorageConformanceParams<TScope>,
  open: () => Promise<ConformanceDeviceStorage<TScope>>,
): void {
  describe(`Device local log - ${params.label}`, () => {
    test('groups have isolated local logs and membership cleanup', async () => {
      const s = await open()
      const a = (await s.group(s.base, 'a')).localLog
      const b = (await s.group(s.base, 'b')).localLog
      const member = { subscriberDID: 'reader', topicID: 'topic' }
      await a.subscribe(member)
      await b.subscribe(member)
      await a.publish({
        senderDID: 'writer',
        topicID: 'topic',
        payload: new Uint8Array([1]),
        retain: 'log',
      })
      expect((await b.fetchTopic(member)).messages).toEqual([])
      await b.publish({
        senderDID: 'writer',
        topicID: 'topic',
        payload: new Uint8Array([2]),
        retain: 'log',
      })
      await s.withTransaction(s.base, async (tx) => s.clearMembership(tx, 'a'))
      expect((await b.fetchTopic(member)).messages).toHaveLength(1)
    })
    test('local log identity dedupe expected head and fetch positions persist', async () => {
      const s = await open()
      const { localLog: log } = await s.group(s.base, 'g')
      const p = {
        senderDID: 'did:key:alice',
        topicID: 'topic',
        payload: new Uint8Array([1]),
        retain: 'log' as const,
      }
      await log.subscribe({ subscriberDID: p.senderDID, topicID: p.topicID })
      const oldGeneration = await log.subscribe({ subscriberDID: p.senderDID, topicID: p.topicID })
      await log.unsubscribe({
        subscriberDID: p.senderDID,
        topicID: p.topicID,
        expectedGeneration: oldGeneration,
      })
      await log.subscribe({ subscriberDID: p.senderDID, topicID: p.topicID })
      expect(
        await log.unsubscribe({
          subscriberDID: p.senderDID,
          topicID: p.topicID,
          expectedGeneration: oldGeneration,
        }),
      ).toBe(false)
      const first = await log.publish({ ...p, publishID: 'first', expectedHead: null })
      expect((await log.publish({ ...p, publishID: 'first', expectedHead: null })).sequenceID).toBe(
        first.sequenceID,
      )
      await expect(log.publish({ ...p, publishID: 'bad', expectedHead: null })).rejects.toSatisfy(
        (error) => HubErrors.isDirect(error, 'HEAD_MISMATCH'),
      )
      const second = await log.publish({
        ...p,
        publishID: 'second',
        expectedHead: first.sequenceID,
      })
      expect(
        (
          await log.fetchTopic({
            subscriberDID: p.senderDID,
            topicID: p.topicID,
            after: first.sequenceID,
          })
        ).messages.map((m) => m.sequenceID),
      ).toEqual([second.sequenceID])
      const id = await log.storeID()
      const again = await s.group(s.base, 'g')
      expect(await again.localLog.storeID()).toBe(id)
      await expect(
        s.withTransaction(s.base, async (tx) => {
          await s.clearMembership(tx, 'g')
          throw new Error('Rollback')
        }),
      ).rejects.toThrow('Rollback')
      expect(await log.storeID()).toBe(id)
      await s.withTransaction(s.base, async (tx) => s.clearMembership(tx, 'g'))
      await log.subscribe({ subscriberDID: p.senderDID, topicID: p.topicID })
      expect(
        (await log.fetchTopic({ subscriberDID: p.senderDID, topicID: p.topicID })).messages,
      ).toEqual([])
    })
  })
}
