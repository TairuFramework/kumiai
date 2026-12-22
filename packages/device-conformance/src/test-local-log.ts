import { describe, expect, test } from 'vitest'

import type { ConformanceDeviceStorage } from './storage.js'
import type { DeviceStorageConformanceParams } from './suite.js'

export function testLocalLog<TScope>(
  params: DeviceStorageConformanceParams<TScope>,
  open: () => Promise<ConformanceDeviceStorage<TScope>>,
): void {
  describe(`Device local log - ${params.label}`, () => {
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
      await expect(
        log.publish({ ...p, publishID: 'bad', expectedHead: null }),
      ).rejects.toMatchObject({ name: 'HeadMismatchError' })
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
      expect(await (await s.group(s.base, 'g')).localLog.storeID()).toBe(id)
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
