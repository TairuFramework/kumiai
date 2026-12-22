import { afterEach, describe, expect, test } from 'vitest'

import type { DeviceStorageConformanceParams } from './suite.js'
import { groupRecord } from './test-records.js'

export function testFrames<TScope>(params: DeviceStorageConformanceParams<TScope>): void {
  const closes: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const close of closes.splice(0)) await close()
  })
  describe(`Device pending frames - ${params.label}`, () => {
    test('detached frames retain order and original positions through a second source change and completion', async () => {
      const world = await params.createWorld()
      if (world.close != null) closes.push(world.close)
      const s = await world.open()
      const d = await s.device(s.base)
      await d.groups.insert(groupRecord())
      const store = await s.store(s.base)
      const serialized = {
        mlsState: new Uint8Array([1]),
        credential: '{}',
        epoch: 1,
        ledgerEntries: '[]',
        capabilityTokens: '[]',
        capabilityTokenHistory: '[]',
      }
      await store.save({ groupID: 'g', serialized, stateVersion: 0, expected: null })
      const save = async (version: number, id: string) =>
        store.saveOpened({
          groupID: 'g',
          serialized,
          stateVersion: version,
          expected: { epoch: 1, stateVersion: version - 1 },
          record: {
            frame: { id, topicID: 'topic', protocol: 'chat', segment: 0, position: '5' },
            payload: new Uint8Array([version]),
            senderDID: 'did:key:alice',
          },
        })
      expect(await save(1, 'old')).toBe(true)
      await s.withTransaction(s.base, async (tx) => s.detachSource(tx, 'g'))
      const g = await s.group(s.base, 'g')
      const old = (await g.pendingFrames.list())[0]
      expect(old?.frame.position).toBe('!detached:["hub:old","5"]')
      expect(old?.frame.segment).toBeLessThan(0)
      expect(await save(2, 'new')).toBe(true)
      expect(await g.pendingFrames.list()).toHaveLength(2)
      await s.withTransaction(s.base, async (tx) => s.detachSource(tx, 'g'))
      const frames = await g.pendingFrames.list()
      expect(frames[0]?.frame.segment).toBeLessThan(frames[1]?.frame.segment ?? 0)
      expect(frames[0]?.frame.position).toBe(old?.frame.position)
      expect(await g.pendingFrames.listDetached()).toEqual([
        { id: 'old', source: 'hub:old', position: '5' },
        { id: 'new', source: 'hub:old', position: '5' },
      ])
      const reopened = await world.open()
      const reopenedGroup = await reopened.group(reopened.base, 'g')
      await reopenedGroup.pendingFrames.complete('old')
      expect((await g.pendingFrames.list()).map((r) => r.frame.id)).toEqual(['new'])
      await s.withTransaction(s.base, async (tx) => s.clearMembership(tx, 'g'))
      expect(await g.pendingFrames.list()).toEqual([])
      expect(await store.get('g')).toBeDefined()
    })
  })
}
