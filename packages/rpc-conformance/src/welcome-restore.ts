import { describe, expect, test } from 'vitest'

import type { ConformanceWelcomeRestoreFixture } from './registry-fixture.js'

export function testWelcomeRestoreConformance<THandle>(params: {
  name: string
  createFixture(options: { groupID: string }): Promise<ConformanceWelcomeRestoreFixture<THandle>>
}): void {
  describe(`Welcome and restore (${params.name})`, () => {
    test.each(['ordinary', 'last-resort'] as const)(
      'accepted Welcome delivery repeats after sender reconstruction without receiver reinstall (%s)',
      async (kind) => {
        let f = await params.createFixture({ groupID: 'welcome-repeat' })
        try {
          const pair = await f.prepareWelcomePair(kind)
          expect(pair.second.packageUse.ref).toBe(pair.first.packageUse.ref)
          expect(pair.second.packageUse.sourceID).not.toBe(pair.first.packageUse.sourceID)
          expect(await f.device.groups.list()).toEqual([])
          const key = await f.registry.seed(pair.first.handle, {
            packageUse: pair.first.packageUse,
          })
          expect(key).toEqual({ groupID: 'welcome-repeat-A', incarnation: 1 })
          f = await f.reopen()
          await expect(
            f.registry.seed(pair.first.handle, { packageUse: pair.first.packageUse }),
            'repeated ingress refuses the canonical burn or spent identity',
          ).rejects.toMatchObject({ reason: 'spent' })
          if (kind === 'ordinary') {
            await expect(
              f.registry.seed(pair.second.handle, { packageUse: pair.second.packageUse }),
              'canonical burn excludes another group through an ordinary alias',
            ).rejects.toMatchObject({ reason: 'package-consumed' })
            expect(await f.device.groups.load('welcome-repeat-B')).toBeNull()
          } else {
            expect(
              await f.registry.seed(pair.second.handle, { packageUse: pair.second.packageUse }),
            ).toEqual({ groupID: 'welcome-repeat-B', incarnation: 1 })
          }
          expect(await f.device.groups.load(key.groupID)).toMatchObject({ activeIncarnation: 1 })
          expect(
            (await f.device.groups.loadTrust(key.groupID))?.spentEpochAuthenticators,
          ).toHaveLength(1)
        } finally {
          await f.close()
        }
      },
    )

    test('cleanup outlives retirement and releases device ownership', async () => {
      let f = await params.createFixture({ groupID: 'cleanup-retired' })
      try {
        const pair = await f.prepareWelcomePair('ordinary')
        f.cleanupResults(['retry', 'retry'])
        const key = await f.registry.seed(pair.first.handle, { packageUse: pair.first.packageUse })
        await f.cleanupPass()
        expect(
          (await f.inspectRows())['device-cleanup']?.size,
          'proven install retains retry debt',
        ).toBe(2)
        await f.registry.delete(key)
        f = await f.reopen()
        f.cleanupResults(['removed', 'removed'])
        await f.registry.start()
        await f.cleanupPass()
        expect(
          (await f.inspectRows())['device-cleanup']?.size ?? 0,
          'replacement registry completes device debt after retirement',
        ).toBe(0)
        const source = f.packages.sources.find((s) => s.sourceID === pair.first.packageUse.sourceID)
        if (source === undefined) throw new Error('Missing retained package source')
        expect(await source.receipt(pair.first.packageUse.ref)).toEqual({ groupID: key.groupID })
        expect(await source.bundles()).toEqual([])
        expect(await f.device.groups.load(key.groupID)).toMatchObject({ activeIncarnation: null })
      } finally {
        await f.close()
      }
    })

    test('backup quarantine precedes startup publication and preserves failure data', async () => {
      let f = await params.createFixture({ groupID: 'backup-quarantine' })
      const peerKey = { groupID: 'backup-quarantine-A', incarnation: 2 }
      const noNetwork = () => {
        expect(f.networkCounts(), 'quarantine starts no hub calls or cleanup adapters').toEqual({
          publish: 0,
          fetch: 0,
          cleanup: 0,
        })
        expect(f.restores(), 'quarantine starts no private restore').toBe(0)
      }
      try {
        const entries = await f.seedRestoreEntries()
        expect(new Set(entries.map(({ key }) => key.groupID)).size).toBe(2)
        expect(new Set(entries.map(({ key }) => key.incarnation)).size).toBe(2)
        expect(entries.some((row) => row.certified)).toBe(true)
        expect(entries.some((row) => !row.certified)).toBe(true)
        expect(
          (await f.inspectRows())['device-cleanup']?.size,
          'restored cleanup debt exists',
        ).toBe(1)
        await f.registry.declareRestoredFromBackup()
        const work = (await f.device.load()).restoreWork
        expect(work).toEqual({
          id: expect.any(String),
          stage: 'invalidate',
          remainingGroups: ['backup-quarantine-A', 'backup-quarantine-B'],
        })
        await expect(f.registry.start()).rejects.toMatchObject({ reason: 'restore-pending' })
        noNetwork()
        await expect(f.startPeer(peerKey)).rejects.toMatchObject({
          reason: 'restore-pending',
        })
        noNetwork()
        f = await f.reopen()
        await expect(f.registry.start()).rejects.toMatchObject({ reason: 'restore-pending' })
        noNetwork()
        await expect(f.startPeer(peerKey)).rejects.toMatchObject({
          reason: 'restore-pending',
        })
        noNetwork()
        for (const { key, entry } of entries) {
          const port = f.device.groups.ports(key).outbox
          expect(await port.list()).toEqual([])
          const id = JSON.stringify([
            'database-restored',
            work?.id,
            key.groupID,
            key.incarnation,
            entry.seq,
          ])
          expect(
            await port.events(),
            'quarantine retains original failure payload and stable event identity',
          ).toContainEqual({
            ...key,
            id,
            kind: 'failed',
            reason: 'database-restored',
            entry: { ...entry, status: 'failed' },
          })
          await port.ackEvent(id)
          expect((await port.events()).some((event) => event.id === id)).toBe(false)
        }
        await expect(f.registry.start()).rejects.toMatchObject({ reason: 'restore-pending' })
        expect((await f.device.load()).restoreWork).toEqual(work)
        noNetwork()
      } finally {
        await f.close()
      }
    })

    test('ordinary startup calibrates hub and cleanup invocation counters', async () => {
      const f = await params.createFixture({ groupID: 'startup-network' })
      try {
        const pair = await f.prepareWelcomePair('ordinary')
        f.cleanupResults(['removed', 'removed'])
        const key = await f.registry.seed(pair.first.handle, { packageUse: pair.first.packageUse })
        expect(await f.startPeer(key), 'ordinary peer startup succeeds').toEqual({
          kind: 'running',
        })
        await f.cleanupPass()
        const counts = f.networkCounts()
        expect(counts.fetch, 'ordinary startup calls the actual hub fetch').toBeGreaterThan(0)
        expect(counts.publish, 'ordinary startup calls the actual hub publish').toBeGreaterThan(0)
        expect(counts.cleanup, 'ordinary installation calls the cleanup adapter').toBeGreaterThan(0)
      } finally {
        await f.close()
      }
    })

    test('registry package participants share one loss boundary', async () => {
      const f = await params.createFixture({ groupID: 'foreign-packages' })
      try {
        f.packages.ownerDID = 'did:example:foreign'
        expect(() => f.registry, 'foreign participants refuse registry construction').toThrow(
          'provider or owner mismatch',
        )
        expect(await f.device.groups.list()).toEqual([])
      } finally {
        await f.close()
      }
    })
  })
}
