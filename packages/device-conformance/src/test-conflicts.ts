import { describe, expect, test } from 'vitest'

import type { ConformanceDeviceStorage } from './storage.js'
import type { DeviceStorageConformanceParams } from './suite.js'
import { groupRecord } from './test-records.js'

export function testConflicts<TScope>(
  params: DeviceStorageConformanceParams<TScope>,
  open: () => Promise<ConformanceDeviceStorage<TScope>>,
): void {
  if (!params.concurrentTransactions) return
  describe(`Device conflicts - ${params.label}`, () => {
    test('overlapping transactions on separate groups preserve every write', async () => {
      const s = await open()
      const staged = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const first = s.withTransaction(s.base, async (tx) => {
        const device = await s.device(tx)
        await device.groups.insert(groupRecord('one'))
        const group = await s.group(tx, 'one')
        await group.recoveryJournal.putIntent(new Uint8Array([1]))
        staged.resolve()
        await release.promise
      })
      await staged.promise
      await s.withTransaction(s.base, async (tx) => {
        const device = await s.device(tx)
        await device.groups.insert(groupRecord('two'))
        const group = await s.group(tx, 'two')
        await group.recoveryJournal.putIntent(new Uint8Array([2]))
      })
      release.resolve()
      await first
      const d = await s.device(s.base)
      expect(await d.groups.get('one')).not.toBeNull()
      expect(await d.groups.get('two')).not.toBeNull()
      const one = await s.group(s.base, 'one')
      expect(await one.recoveryJournal.getIntent()).toEqual(new Uint8Array([1]))
      const two = await s.group(s.base, 'two')
      expect(await two.recoveryJournal.getIntent()).toEqual(new Uint8Array([2]))
    })
    test('a base write survives another group transaction and its commit reservation', async () => {
      const s = await open()
      const staged = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const baseGroup = await s.group(s.base, 'three')
      let pending: Promise<void> | undefined
      const transaction = s.withTransaction(s.base, async (tx) => {
        const group = await s.group(tx, 'one')
        await group.recoveryJournal.putIntent(new Uint8Array([1]))
        staged.resolve()
        await release.promise
        queueMicrotask(() =>
          queueMicrotask(() => {
            pending = baseGroup.recoveryJournal.putIntent(new Uint8Array([3]))
          }),
        )
      })
      await staged.promise
      const written = await s.group(s.base, 'two')
      await written.recoveryJournal.putIntent(new Uint8Array([2]))
      release.resolve()
      await transaction
      await pending
      const two = await s.group(s.base, 'two')
      expect(await two.recoveryJournal.getIntent()).toEqual(new Uint8Array([2]))
      const three = await s.group(s.base, 'three')
      expect(await three.recoveryJournal.getIntent()).toEqual(new Uint8Array([3]))
    })
    test('of two transactions on one record, one wins and the other leaves nothing', async () => {
      const s = await open()
      const seeded = await s.device(s.base)
      await seeded.groups.insert(groupRecord())
      const serialized = {
        mlsState: new Uint8Array([1]),
        credential: '{}',
        epoch: 1,
        ledgerEntries: '[]',
        capabilityTokens: '[]',
        capabilityTokenHistory: '[]',
      }
      const staged = Promise.withResolvers<void>()
      const released = Promise.withResolvers<void>()
      let committed = false
      const first = s
        .withTransaction(s.base, async (tx) => {
          const store = await s.store(tx)
          await store.save({ groupID: 'g', serialized, stateVersion: 0, expected: null })
          await store.saveOpened({
            groupID: 'g',
            serialized,
            stateVersion: 1,
            expected: { epoch: 1, stateVersion: 0 },
            record: {
              frame: { id: 'first', topicID: 'topic', protocol: 'chat', segment: 0, position: '5' },
              payload: new Uint8Array([1]),
              senderDID: 'did:key:alice',
            },
          })
          const device = await s.device(tx)
          const replaced = await device.groups.replace(groupRecord())
          s.onCommit(tx, () => {
            committed = true
          })
          staged.resolve()
          await released.promise
          return replaced
        })
        .catch(() => false)
      await Promise.race([staged.promise, first])
      const second = s
        .withTransaction(s.base, async (tx) =>
          (await s.device(tx)).groups.replace({ ...groupRecord(), status: 'removed' }),
        )
        .catch(() => false)
      await Promise.race([second, new Promise((resolve) => setTimeout(resolve, 100))])
      released.resolve()
      const [firstWon, secondWon] = await Promise.all([first, second])
      expect([firstWon, secondWon].filter(Boolean)).toHaveLength(1)
      expect(committed).toBe(firstWon)
      const device = await s.device(s.base)
      const record = await device.groups.get('g')
      expect(record).toMatchObject({ revision: 1, status: firstWon ? 'active' : 'removed' })
      const store = await s.store(s.base)
      const state = await store.get('g')
      const group = await s.group(s.base, 'g')
      const frames = await group.pendingFrames.list()
      expect(state != null).toBe(firstWon)
      expect(frames).toHaveLength(firstWon ? 1 : 0)
    })
    test.each(['consume', 'cancel', 'expire'] as const)(
      'join consumption races against %s',
      async (other) => {
        const s = await open()
        const { joins } = await s.device(s.base)
        await joins.put({
          requestID: 'request',
          requestDigest: 'digest',
          keyPackage: new Uint8Array([1]),
          expiresAt: 10,
        })
        const consume = () =>
          joins.consume({ requestDigest: 'digest', inviteDigest: 'invite', groupID: 'g', now: 9 })
        const results = await Promise.all([
          consume(),
          other === 'consume'
            ? consume()
            : other === 'cancel'
              ? joins.cancel('request')
              : joins.expire(10).then((n) => n === 1),
        ])
        expect(results.filter(Boolean)).toHaveLength(1)
      },
    )
    test('owner and hub identity races agree on one winner', async () => {
      const s = await open()
      const d = await s.device(s.base)
      const owners = await Promise.all([d.claimOwner('did:key:alice'), d.claimOwner('did:key:bob')])
      expect(owners[0]).toBe(owners[1])
      const results = await Promise.all(
        ['did:key:one', 'did:key:two'].map((serverDID) =>
          d.hubs.setServerDID({ hubURL: 'https://hub.example', expected: null, serverDID }),
        ),
      )
      expect(results.filter(Boolean)).toHaveLength(1)
      expect(await d.hubs.getServerDID('https://hub.example')).toBe(
        results[0] ? 'did:key:one' : 'did:key:two',
      )
    })
  })
}
