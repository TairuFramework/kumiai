import { expect, test, vi } from 'vitest'

import { deviceEntryCapability } from '../../../packages/mls-rpc/src/device-entry-capability.js'
import { createHandlerCompletion } from '../../../packages/mls-rpc/src/handler-completion.js'
import { createDevicePackages } from '../../../packages/mls-rpc/test/fixtures/device-packages.js'
import { createFixtureRegistry } from '../../../packages/mls-rpc/test/fixtures/registry-restoration.js'
import {
  keys,
  restoreFixture,
  savedEntry,
} from '../../../packages/mls-rpc/test/fixtures/restore-quarantine.js'

test.each(['restore-A', 'restore-B'])(
  'backup quarantine resumes after interruption at %s before startup publication',
  async (interrupt) => {
    const f = await restoreFixture(true, undefined, false, 'real-mls', {
      'restore-host-effect': new Map(),
    })
    const cleanup = vi.fn(async () => 'removed' as const)
    const rotateAvailability = vi.fn(async () => {})
    const construct = () =>
      createFixtureRegistry({
        persistence: f.device,
        providerID: f.device.providerID,
        packages: { ...createDevicePackages(f.device), cleanup, rotateAvailability },
        recovery: { identity: f.identity, options: {} },
      })
    let registry = construct()
    let pause: ReturnType<typeof vi.spyOn> | undefined
    try {
      await registry.declareRestoredFromBackup()
      const work = (await f.device.load()).restoreWork
      expect(work).toEqual({
        id: expect.any(String),
        stage: 'invalidate',
        remainingGroups: ['restore-A', 'restore-B'],
      })
      const entry = deviceEntryCapability(f.device)
      if (entry === null) throw new Error('Missing device capability')
      const quarantine = entry.quarantineRestoredGroup.bind(entry)
      const fault = new Error('Interrupted quarantine')
      pause = vi.spyOn(entry, 'quarantineRestoredGroup').mockImplementation(async (input) => {
        if (input.groupID === interrupt) throw fault
        await quarantine(input)
      })
      await expect(registry.start()).rejects.toBe(fault)
      expect((await f.device.load()).restoreWork).toEqual(work)
      const committedBeforeRestart = await f.view(keys[0])
      expect(committedBeforeRestart.events.filter((event) => event.kind === 'published')).toEqual(
        [],
      )
      if (interrupt === 'restore-B')
        expect(
          committedBeforeRestart.events.filter((event) => event.kind === 'failed'),
        ).toHaveLength(2)
      pause.mockRestore()
      await registry.dispose()
      f.reopen()
      registry = construct()
      await expect(registry.start()).rejects.toMatchObject({ reason: 'restore-pending' })
      for (const key of keys) {
        const view = await f.view(key)
        expect(view.life?.restorePending).toBe(true)
        expect(view.entries).toEqual([])
        expect(view.events.filter((event) => event.kind === 'failed')).toEqual(
          [7, 9].map((seq) => ({
            ...key,
            id: JSON.stringify(['database-restored', work?.id, key.groupID, key.incarnation, seq]),
            kind: 'failed',
            reason: 'database-restored',
            entry: { ...savedEntry(key.incarnation, seq), status: 'failed' },
          })),
        )
        expect(view.events.some((event) => event.kind === 'published')).toBe(false)
        for (const event of view.events) await f.device.groups.ports(key).outbox.ackEvent(event.id)
        expect(
          (await f.view(key)).events,
          'acknowledgement persists against genuine quarantine events',
        ).toEqual([])
      }
      const completion = createHandlerCompletion({ persistence: f.device.groups, key: keys[0] })
      await completion.transact([f.pending.frame.id], async (tx, records) => {
        expect(records).toEqual([f.pending])
        const rows = tx.rows['restore-host-effect']
        if (rows === undefined) throw new Error('Missing host namespace')
        rows.set(f.pending.idempotencyKey, new Uint8Array(f.pending.payload))
      })
      expect(f.db.snapshot()['restore-host-effect']?.get(f.pending.idempotencyKey)).toEqual(
        f.pending.payload,
      )
      expect(await f.capability().read(keys[0].groupID, (reads) => reads.pendingFrames(1))).toEqual(
        [],
      )
      expect(f.privateOpens(), 'quarantine and completion open no MLS private state').toBe(0)
      expect(f.sourceRestore).not.toHaveBeenCalled()
      expect(f.network).not.toHaveBeenCalled()
      expect(cleanup).not.toHaveBeenCalled()
      expect(rotateAvailability).not.toHaveBeenCalled()
      expect(f.open).toHaveBeenCalled()
      await expect(registry.start()).rejects.toMatchObject({ reason: 'restore-pending' })
      expect((await f.device.load()).restoreWork).toEqual(work)
    } finally {
      pause?.mockRestore()
      await registry.dispose()
      vi.restoreAllMocks()
    }
  },
)
