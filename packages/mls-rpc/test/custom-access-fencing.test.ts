import { bindDurableClock, durableClockOf } from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import { guardedReplace } from '../src/access.js'
import { createControlAdoptionPort } from '../src/control-adoption.js'
import { decodeControlJournal } from '../src/control-journal.js'
import { bindEvictionFencing } from '../src/index.js'
import { bindAdmissionAccess } from '../src/registry/admission-configuration.js'
import { ownAdmissionFixture } from './fixtures/own-admission.js'
import { replacement } from './fixtures/replacement-admission.js'

for (const path of ['own', 'replacement'] as const) {
  test(`custom access that skips fencing cannot commit ${path}`, async () => {
    const f = await ownAdmissionFixture()
    try {
      const before = await f.snapshot()
      const replace = vi.fn(async () => {
        throw new Error('Unfenced persistence reached')
      })
      const access = bindDurableClock(Reflect.get(f.access, durableClockOf), {
        ...f.access,
        replace,
      })
      bindAdmissionAccess(access, { mode: 'portable-obligated', lifecycleGeneration: 0 })
      const next = await f.restoreCandidate(decodeControlJournal(f.slot.journal).candidate)
      const install =
        path === 'own'
          ? createControlAdoptionPort({
              access,
              control: f.store.control,
              restoreCandidate: f.restoreCandidate,
            }).adopt(f.slot.journal, await f.expected(), f.write)
          : guardedReplace({ access, next })
      await expect(install).rejects.toMatchObject({ name: 'SubmissionFenceError' })
      expect(replace).not.toHaveBeenCalled()
      expect(await f.snapshot()).toEqual(before)
    } finally {
      f.dispose()
    }
  })
}

test('compliant custom access composes exported helpers for own adoption', async () => {
  const f = await ownAdmissionFixture('transactional')
  try {
    bindEvictionFencing(f.access)
    expect(
      await f.adopt({
        admit: (report) => ({
          ...report,
          basis: 'coverage',
          version: 0,
          observationHealth: 0,
          durable: { writeVersion: 0, retainedIngress: 0 },
        }),
        validate: () => true,
      }),
    ).toBe('installed')
  } finally {
    f.dispose()
  }
})

test('compliant custom access composes exported helpers for confirmed recovery', async () => {
  const f = await replacement('real-mls', true)
  const before = await f.snapshot()
  await f.install({
    admit: (report) => ({
      ...report,
      basis: 'coverage',
      version: 0,
      observationHealth: 0,
      durable: { writeVersion: 0, retainedIngress: 0 },
    }),
    validate: () => true,
  })
  expect(await f.snapshot()).not.toEqual(before)
  expect((await f.store.control.load()).rejoin).toBeNull()
})

test('declared custom access must actually take and settle admission', async () => {
  const f = await ownAdmissionFixture()
  try {
    const access = bindEvictionFencing({
      ...f.access,
      replace: async (_next, _adoption, prepare) => {
        await f.access.readControl(async (scope) => {
          await prepare?.(scope.handle, scope.source)
        })
      },
    } satisfies typeof f.access)
    bindDurableClock(Reflect.get(f.access, durableClockOf), access)
    bindAdmissionAccess(access, { mode: 'portable-obligated', lifecycleGeneration: 0 })
    const port = createControlAdoptionPort({
      access,
      control: f.store.control,
      restoreCandidate: f.restoreCandidate,
    })
    const before = await f.snapshot()
    await expect(
      port.adopt(f.slot.journal, await f.expected(), f.write, {
        admit: (report) => ({
          ...report,
          basis: 'coverage',
          version: 0,
          observationHealth: 0,
          durable: { writeVersion: 0, retainedIngress: 0 },
        }),
        validate: () => true,
      }),
    ).rejects.toMatchObject({ name: 'SubmissionFenceError' })
    expect(await f.snapshot()).toEqual(before)
  } finally {
    f.dispose()
  }
})
