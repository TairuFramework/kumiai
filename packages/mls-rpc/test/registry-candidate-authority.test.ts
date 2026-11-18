import * as mls from '@kumiai/mls'
import { defer } from '@sozai/async'
import { expect, test, vi } from 'vitest'

import { DisplacedGroupHandleError } from '../src/persistence-errors.js'
import { observeKDF } from './fixtures/crypto-primitives.js'
import { applyManagedCommit } from './fixtures/managed-commit.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'

test.each([false, true])(
  'incoming rotation candidate reservation revokes nested crypto on disposal (dispose=%s)',
  async (dispose) => {
    const probe = observeKDF()
    const group = await createRegistryCryptoGroup('real-mls', crypto.randomUUID(), 2, {
      backgroundMaintenance: 'gated',
    })
    const entered = defer<void>()
    const release = defer<void>()
    let applying: Promise<unknown> | undefined
    let disposing: Promise<void> | undefined
    try {
      const before = group.access().epoch()
      const commit = await group.prepareCommit()
      let reserving = false
      let paused = false
      let calls = 0
      const reserve = mls.reserveApplicationRange
      vi.spyOn(mls, 'reserveApplicationRange').mockImplementation(async (...args) => {
        reserving = true
        try {
          return await reserve(...args)
        } finally {
          reserving = false
        }
      })
      probe.observe(() => {
        calls++
        if (!reserving || paused) return
        paused = true
        entered.resolve()
        return release.promise
      })
      applying = applyManagedCommit(group.fixture(), group.access(), commit).catch(
        (error: unknown) => error,
      )
      await entered.promise
      const callsAtPause = calls
      if (dispose) disposing = group.fixture().registry.dispose()
      release.resolve()
      const result = await applying
      await disposing
      if (dispose) {
        expect(calls - callsAtPause, 'candidate KDF calls after disposal').toBe(0)
        expect(result).toBeInstanceOf(DisplacedGroupHandleError)
        expect(await group.fixture().device.groups.loadState(group.key)).toMatchObject({
          deleted: false,
          epoch: before,
        })
      } else {
        expect(calls - callsAtPause).toBeGreaterThan(0)
        expect(result).toEqual({
          applied: true,
          advanced: true,
          epochBefore: before,
          epochAfter: before + 1,
        })
        expect(await group.fixture().device.groups.loadState(group.key)).toMatchObject({
          deleted: false,
          epoch: before + 1,
        })
      }
    } finally {
      release.resolve()
      await applying
      await disposing
      await group.close()
      vi.restoreAllMocks()
    }
  },
)
