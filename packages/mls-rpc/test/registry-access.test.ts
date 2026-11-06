import { expect, test } from 'vitest'

import { createRegistryFixture } from './fixtures/registry.js'
import { testRegistryBackgroundWarmup } from './fixtures/registry-maintenance.js'

for (const mode of ['real-mls', 'double'] as const) {
  test.each(['commit', 'rollback'] as const)(
    `candidate adoption retains ownership through proof (${mode}, %s)`,
    async (outcome) => {
      const groupID = crypto.randomUUID()
      const f = await createRegistryFixture({
        mode,
        setup: 'seeded',
        groupID,
        backgroundMaintenance: 'gated',
      })
      try {
        const access = await f.registry.access(groupID)
        const accepted = await f.acceptedOrdinary(access)
        const before = await f.inspectRows()
        const fault = f.armNextWorkFault('pending')
        const adopting = access.adopt(accepted.candidate, accepted.expected, accepted.write).then(
          () => 'installed',
          () => 'rolled-back',
        )
        await fault.rejected
        let read = false
        const queued = access.read().then(() => {
          read = true
        })
        expect(read).toBe(false)
        expect(await f.inspectRows()).toEqual(before)
        await fault.finish(outcome)
        expect(await adopting).toBe(outcome === 'commit' ? 'installed' : 'rolled-back')
        await queued
        expect(access.epoch()).toBe(outcome === 'commit' ? 1 : 0)
        if (outcome === 'rollback') expect(await f.inspectRows()).toEqual(before)
      } finally {
        await f.close()
      }
    },
  )

  test(`candidate purpose and expected identity refuse before restoration (${mode})`, async () => {
    const groupID = crypto.randomUUID()
    const f = await createRegistryFixture({
      mode,
      setup: 'seeded',
      groupID,
      backgroundMaintenance: 'gated',
    })
    try {
      const access = await f.registry.access(groupID)
      const accepted = await f.acceptedOrdinary(access)
      const before = f.restores()
      await expect(
        access.adopt({ id: crypto.randomUUID() }, accepted.expected, accepted.write),
      ).resolves.toBe('moved')
      expect(f.restores()).toBe(before)
      expect(
        await access.adopt(
          accepted.candidate,
          { ...accepted.expected, key: { ...access.key, incarnation: 2 } },
          accepted.write,
        ),
      ).toBe('moved')
      expect(f.restores()).toBe(before)
      expect(await access.adopt(accepted.candidate, accepted.expected, accepted.write)).toBe(
        'installed',
      )
      expect((await access.read()).epoch).toBe(1)
    } finally {
      await f.close()
    }
  })
}

testRegistryBackgroundWarmup('access')
