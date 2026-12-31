import { describe, expect, test } from 'vitest'

import type { ConformanceDeviceStorage } from './storage.js'
import type { DeviceStorageConformanceParams } from './suite.js'
import { groupRecord } from './test-records.js'

export function testAtomicity<TScope>(
  params: DeviceStorageConformanceParams<TScope>,
  open: () => Promise<ConformanceDeviceStorage<TScope>>,
): void {
  const key = { source: 'hub:old', topicID: 'topic' }
  const seed = async ({
    s,
    tx,
    id,
  }: {
    s: ConformanceDeviceStorage<TScope>
    tx: TScope
    id: string
  }) => {
    const d = await s.device(tx)
    const g = await s.group(tx, id)
    await d.claimOwner('did:key:alice')
    await d.groups.insert(groupRecord(id))
    await d.joins.put({
      requestID: id,
      requestDigest: id,
      keyPackage: new Uint8Array([1]),
      expiresAt: 100,
    })
    const profile = { label: 'Alice', availability: 'mobile' as const, capabilities: [] }
    await d.presence.putLocal({ profile, clock: '1' })
    await d.presence.putAnnouncement({
      groupID: id,
      memberDID: 'did:key:alice',
      clock: '1',
      profile,
    })
    await d.hubs.setAddress({ hubURL: 'https://hub.example', address: 'https://home.example/' })
    await d.hubs.setServerDID({
      hubURL: 'https://hub.example',
      expected: null,
      serverDID: 'did:key:hub',
    })
    const entry = {
      replay: false,
      publishID: 'commit',
      expectedHead: null,
      epoch: 1,
      commit: new Uint8Array([2]),
      tokens: ['token'],
      bodies: ['body'],
      kind: 'ledger' as const,
      journal: new Uint8Array([3]),
    }
    await g.commitJournal.put({ ...entry, publishID: 'refused' })
    await g.commitJournal.clear({ publishID: 'refused', outcome: 'refused' })
    await g.commitJournal.put(entry)
    await g.recoveryJournal.put({
      publishID: 'recovery',
      identity: new Uint8Array([4]),
      content: new Uint8Array([5]),
    })
    await g.recoveryJournal.markAbandoned({ publishID: 'recovery', position: '5' })
    await g.recoveryJournal.putIntent(new Uint8Array([6]))
    await g.anchor.save({ proved: null, anchor: { secret: new Uint8Array([7]), epoch: 1 } })
    await g.appCursor.save({ ...key, position: '5' })
    await g.appOutbox.putCommitCursor({ source: key.source, position: '5', epoch: 1 })
    await g.appOutbox.put({
      seq: 1,
      protocol: 'chat',
      prc: 'event',
      data: new Uint8Array([8]),
      lastAttempt: { epoch: 1, floor: '5', attempts: 1 },
    })
    if (params.anchored !== false) {
      await g.registration.put(new Uint8Array([9]))
      await g.adoptionObligations.put({
        publishID: 'adoption',
        audience: 'did:key:hub',
        parentNodeID: 'parent',
        childNodeID: 'child',
        parentEpoch: 1,
        signerKey: null,
        signerIndex: 0,
        handover: null,
      })
    }
    const store = await s.store(tx)
    const serialized = {
      mlsState: new Uint8Array([10]),
      credential: '{}',
      epoch: 1,
      ledgerEntries: '[]',
      capabilityTokens: '[]',
      capabilityTokenHistory: '[]',
    }
    await store.save({ groupID: id, serialized, stateVersion: 0, expected: null })
    await store.saveOpened({
      groupID: id,
      serialized,
      stateVersion: 1,
      expected: { epoch: 1, stateVersion: 0 },
      record: {
        frame: { id: 'frame', topicID: key.topicID, protocol: 'chat', segment: 0, position: '5' },
        payload: new Uint8Array([11]),
        senderDID: 'did:key:alice',
      },
    })
  }
  const snapshot = async ({
    s,
    scope,
    id,
  }: {
    s: ConformanceDeviceStorage<TScope>
    scope: TScope
    id: string
  }) => {
    const d = await s.device(scope)
    const g = await s.group(scope, id)
    const saved = {
      record: await d.groups.get(id),
      join: await d.joins.find(id),
      local: await d.presence.getLocal(),
      announcements: await d.presence.listAnnouncements(id),
      hub: await d.hubs.getServerDID('https://hub.example'),
      address: await d.hubs.getAddress('https://hub.example'),
      journal: await g.commitJournal.get(),
      refused: await g.commitJournal.listRefused(),
      recovery: await g.recoveryJournal.get(),
      abandoned: await g.recoveryJournal.abandoned(),
      intent: await g.recoveryJournal.getIntent(),
      anchor: await g.anchor.load(),
      cursor: await g.appCursor.load(key),
      commitCursor: await g.appOutbox.getCommitCursor(),
      outbox: await g.appOutbox.list(),
      registration: params.anchored === false ? null : await g.registration.get(),
      obligations: params.anchored === false ? [] : await g.adoptionObligations.list(),
      frames: await g.pendingFrames.list(),
    }
    const store = await s.store(scope)
    return { ...saved, mls: await store.get(id) }
  }
  describe(`Device atomicity - ${params.label}`, () => {
    test('every store rolls back together and commits together', async () => {
      const s = await open()
      const empty = await snapshot({ s, scope: s.base, id: 'g' })
      await expect(
        s.withTransaction(s.base, async (tx) => {
          await seed({ s, tx, id: 'g' })
          if (params.concurrentBaseReads)
            expect(await snapshot({ s, scope: s.base, id: 'g' })).toEqual(empty)
          throw new Error('Rollback')
        }),
      ).rejects.toThrow('Rollback')
      expect(await snapshot({ s, scope: s.base, id: 'g' })).toEqual(empty)
      let expected: unknown
      await s.withTransaction(s.base, async (tx) => {
        await seed({ s, tx, id: 'g' })
        expected = await snapshot({ s, scope: tx, id: 'g' })
      })
      const stored = await snapshot({ s, scope: s.base, id: 'g' })
      expect(stored).toEqual(expected)
      expect(stored.record).not.toBeNull()
      expect(stored.refused).toHaveLength(1)
      expect(stored.frames).toHaveLength(1)
      expect(stored.mls).toBeDefined()
    })
    test('membership clearing rolls back all stores and isolates another group', async () => {
      const s = await open()
      await s.withTransaction(s.base, async (tx) => {
        await seed({ s, tx, id: 'g' })
        await seed({ s, tx, id: 'other' })
      })
      const before = await snapshot({ s, scope: s.base, id: 'g' })
      const other = await snapshot({ s, scope: s.base, id: 'other' })
      await expect(
        s.withTransaction(s.base, async (tx) => {
          await s.clearMembership(tx, 'g')
          throw new Error('Rollback')
        }),
      ).rejects.toThrow('Rollback')
      expect(await snapshot({ s, scope: s.base, id: 'g' })).toEqual(before)
      await s.withTransaction(s.base, async (tx) => s.clearMembership(tx, 'g'))
      const after = await snapshot({ s, scope: s.base, id: 'g' })
      expect(after).toEqual({
        ...before,
        announcements: [],
        journal: null,
        refused: [],
        recovery: null,
        abandoned: [],
        intent: null,
        anchor: null,
        cursor: null,
        commitCursor: null,
        outbox: [],
        registration: null,
        obligations: [],
        frames: [],
      })
      expect(await snapshot({ s, scope: s.base, id: 'other' })).toEqual(other)
    })
    test('source detachment retains independent stores and isolates another group', async () => {
      const s = await open()
      await s.withTransaction(s.base, async (tx) => {
        await seed({ s, tx, id: 'g' })
        await seed({ s, tx, id: 'other' })
      })
      const before = await snapshot({ s, scope: s.base, id: 'g' })
      const other = await snapshot({ s, scope: s.base, id: 'other' })
      await expect(
        s.withTransaction(s.base, async (tx) => {
          await s.detachSource(tx, 'g')
          throw new Error('Rollback')
        }),
      ).rejects.toThrow('Rollback')
      expect(await snapshot({ s, scope: s.base, id: 'g' })).toEqual(before)
      await s.withTransaction(s.base, async (tx) => s.detachSource(tx, 'g'))
      const after = await snapshot({ s, scope: s.base, id: 'g' })
      expect(after).toEqual({
        ...before,
        recovery: null,
        abandoned: [],
        cursor: null,
        commitCursor: null,
        outbox: before.outbox.map((r) => ({ ...r, lastAttempt: null })),
        frames: before.frames.map((r) => ({
          ...r,
          frame: { ...r.frame, segment: expect.any(Number), position: '!detached:["hub:old","5"]' },
        })),
      })
      for (const row of after.frames) expect(row.frame.segment).toBeLessThan(0)
      expect(after.frames.map((row) => row.frame.id)).toEqual(
        before.frames.map((row) => row.frame.id),
      )
      expect(await snapshot({ s, scope: s.base, id: 'other' })).toEqual(other)
    })
  })
}
