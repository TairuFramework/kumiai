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
        await (await s.device(tx)).groups.insert(groupRecord('one'))
        await (await s.group(tx, 'one')).recoveryJournal.putIntent(new Uint8Array([1]))
        staged.resolve()
        await release.promise
      })
      await staged.promise
      await s.withTransaction(s.base, async (tx) => {
        await (await s.device(tx)).groups.insert(groupRecord('two'))
        await (await s.group(tx, 'two')).recoveryJournal.putIntent(new Uint8Array([2]))
      })
      release.resolve()
      await first
      const d = await s.device(s.base)
      expect(await d.groups.get('one')).not.toBeNull()
      expect(await d.groups.get('two')).not.toBeNull()
      expect(await (await s.group(s.base, 'one')).recoveryJournal.getIntent()).toEqual(
        new Uint8Array([1]),
      )
      expect(await (await s.group(s.base, 'two')).recoveryJournal.getIntent()).toEqual(
        new Uint8Array([2]),
      )
    })
    test('a base write survives another group transaction and its commit reservation', async () => {
      const s = await open()
      const staged = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const baseGroup = await s.group(s.base, 'three')
      let pending: Promise<void> | undefined
      const transaction = s.withTransaction(s.base, async (tx) => {
        await (await s.group(tx, 'one')).recoveryJournal.putIntent(new Uint8Array([1]))
        staged.resolve()
        await release.promise
        queueMicrotask(() =>
          queueMicrotask(() => {
            pending = baseGroup.recoveryJournal.putIntent(new Uint8Array([3]))
          }),
        )
      })
      await staged.promise
      await (await s.group(s.base, 'two')).recoveryJournal.putIntent(new Uint8Array([2]))
      release.resolve()
      await transaction
      await pending
      expect(await (await s.group(s.base, 'two')).recoveryJournal.getIntent()).toEqual(
        new Uint8Array([2]),
      )
      expect(await (await s.group(s.base, 'three')).recoveryJournal.getIntent()).toEqual(
        new Uint8Array([3]),
      )
    })
    test('a losing record transaction rolls back MLS pending frames and commit callbacks', async () => {
      const s = await open()
      await (await s.device(s.base)).groups.insert(groupRecord())
      const serialized = {
        mlsState: new Uint8Array([1]),
        credential: '{}',
        epoch: 1,
        ledgerEntries: '[]',
        capabilityTokens: '[]',
        capabilityTokenHistory: '[]',
      }
      let staged = () => {}
      let resume = () => {}
      const ready = new Promise<void>((resolve) => {
        staged = resolve
      })
      const released = new Promise<void>((resolve) => {
        resume = resolve
      })
      let committed = false
      const losing = s.withTransaction(s.base, async (tx) => {
        const store = await s.store(tx)
        await store.save({ groupID: 'g', serialized, stateVersion: 0, expected: null })
        await store.saveOpened({
          groupID: 'g',
          serialized,
          stateVersion: 1,
          expected: { epoch: 1, stateVersion: 0 },
          record: {
            frame: { id: 'loser', topicID: 'topic', protocol: 'chat', segment: 0, position: '5' },
            payload: new Uint8Array([1]),
            senderDID: 'did:key:alice',
          },
        })
        expect(await (await s.device(tx)).groups.replace(groupRecord())).toBe(true)
        s.onCommit(tx, () => {
          committed = true
        })
        staged()
        await released
      })
      await ready
      await s.withTransaction(s.base, async (tx) => {
        expect(
          await (await s.device(tx)).groups.replace({ ...groupRecord(), status: 'removed' }),
        ).toBe(true)
      })
      const rejection = expect(losing).rejects.toThrow()
      resume()
      await rejection
      expect(committed).toBe(false)
      expect(await (await s.store(s.base)).get('g')).toBeUndefined()
      expect(await (await s.group(s.base, 'g')).pendingFrames.list()).toEqual([])
      expect((await (await s.device(s.base)).groups.get('g'))?.status).toBe('removed')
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
    test('detaching conflicts with a concurrent source record change', async () => {
      const s = await open()
      const d = await s.device(s.base)
      await d.groups.insert(groupRecord())
      const staged = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const losing = s.withTransaction(s.base, async (tx) => {
        await s.detachSource(tx, 'g')
        staged.resolve()
        await resume.promise
      })
      await staged.promise
      await d.groups.replace({ ...groupRecord(), status: 'removed' })
      const rejected = expect(losing).rejects.toThrow()
      resume.resolve()
      await rejected
      expect((await d.groups.get('g'))?.status).toBe('removed')
    })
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
