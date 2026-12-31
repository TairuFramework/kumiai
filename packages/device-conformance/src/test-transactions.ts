import { describe, expect, test } from 'vitest'

import type { ConformanceDeviceStorage } from './storage.js'
import type { DeviceStorageConformanceParams } from './suite.js'
import { groupRecord } from './test-records.js'

export function testTransactions<TScope>(
  params: DeviceStorageConformanceParams<TScope>,
  open: () => Promise<ConformanceDeviceStorage<TScope>>,
): void {
  describe(`Device transactions - ${params.label}`, () => {
    test('rollback discards record writes and commit publishes them', async () => {
      const s = await open()
      const write = async (tx: TScope) => {
        const d = await s.device(tx)
        await d.claimOwner('did:key:alice')
        await d.groups.insert(groupRecord())
        const g = await s.group(tx, 'g')
        await g.recoveryJournal.putIntent(new Uint8Array([1]))
        expect(await d.groups.get('g')).not.toBeNull()
        if (params.concurrentBaseReads) {
          const outside = await s.device(s.base)
          expect(await outside.groups.get('g')).toBeNull()
        }
      }
      await expect(
        s.withTransaction(s.base, async (tx) => {
          await write(tx)
          throw new Error('Rollback')
        }),
      ).rejects.toThrow('Rollback')
      const device = await s.device(s.base)
      expect(await device.groups.get('g')).toBeNull()
      const group = await s.group(s.base, 'g')
      expect(await group.recoveryJournal.getIntent()).toBeNull()
      await s.withTransaction(s.base, write)
      const written = await s.device(s.base)
      expect(await written.groups.get('g')).not.toBeNull()
    })
    test('clearMembership requires a transaction and rolls back every deletion', async () => {
      const s = await open()
      const d = await s.device(s.base)
      const g = await s.group(s.base, 'g')
      await d.groups.insert(groupRecord())
      await g.recoveryJournal.putIntent(new Uint8Array([1]))
      if (params.anchored !== false) await g.registration.put(new Uint8Array([2]))
      await expect(s.clearMembership(s.base, 'g')).rejects.toThrow()
      await expect(
        s.withTransaction(s.base, async (tx) => {
          await s.clearMembership(tx, 'g')
          throw new Error('Rollback')
        }),
      ).rejects.toThrow('Rollback')
      expect(await g.recoveryJournal.getIntent()).toEqual(new Uint8Array([1]))
      if (params.anchored !== false) expect(await g.registration.get()).toEqual(new Uint8Array([2]))
      await s.withTransaction(s.base, async (tx) => s.clearMembership(tx, 'g'))
      expect(await g.recoveryJournal.getIntent()).toBeNull()
      if (params.anchored !== false) expect(await g.registration.get()).toBeNull()
      expect(await d.groups.get('g')).not.toBeNull()
    })
    test('detachSource clears abandoned publications and retains owed intent', async () => {
      const s = await open()
      const device = await s.device(s.base)
      await device.groups.insert(groupRecord())
      const g = await s.group(s.base, 'g')
      await g.recoveryJournal.put({
        publishID: 'p',
        identity: new Uint8Array([1]),
        content: new Uint8Array([2]),
      })
      await g.recoveryJournal.markAbandoned({ publishID: 'p', position: '5' })
      await g.recoveryJournal.putIntent(new Uint8Array([3]))
      await expect(s.detachSource(s.base, 'g')).rejects.toThrow()
      await expect(
        s.withTransaction(s.base, async (tx) => {
          await s.detachSource(tx, 'g')
          throw new Error('Rollback')
        }),
      ).rejects.toThrow('Rollback')
      expect(await g.recoveryJournal.abandoned()).toHaveLength(1)
      await s.withTransaction(s.base, async (tx) => s.detachSource(tx, 'g'))
      expect(await g.recoveryJournal.abandoned()).toEqual([])
      expect(await g.recoveryJournal.get()).toBeNull()
      expect(await g.recoveryJournal.getIntent()).toEqual(new Uint8Array([3]))
    })
  })
}
