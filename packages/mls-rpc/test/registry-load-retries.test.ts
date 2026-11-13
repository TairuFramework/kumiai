import { decodeClientState } from '@kumiai/mls'
import { expect, test, vi } from 'vitest'

import { DisplacedGroupHandleError } from '../src/persistence-errors.js'
import type { RetirementSlot } from '../src/registry/retirement.js'
import * as Retirement from '../src/registry/retirement.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import { createRetainingOwnershipContext } from './fixtures/ownership-context.js'
import { createGatedRegistryFixture } from './fixtures/registry.js'
import { restoreMemoryControlHandle } from './fixtures/sealed-memory-mls.js'

async function fixture() {
  const retained = createRetainingOwnershipContext()
  let readSlot: (() => RetirementSlot) | undefined
  const create = Retirement.createRegistryRetirement
  const spy = vi.spyOn(Retirement, 'createRegistryRetirement').mockImplementation((params) => {
    readSlot = () => params.slot('load-retries')
    return create(params)
  })
  const f = await createGatedRegistryFixture({
    mode: 'double',
    setup: 'seeded',
    groupID: 'load-retries',
    ownershipContext: retained.port,
  })
  const registry = f.registry
  spy.mockRestore()
  if (readSlot === undefined) throw new Error('Missing registry slot seam')
  const slot = readSlot()
  await registry.start()
  return { f, retained, slot, source: registrySourceExecutor(f.registry) }
}

test('a foreign stale-generation sentinel is an ordinary failure', async () => {
  const s = await fixture()
  let changed = false
  s.f.overrideRestore(async (record) => {
    const state = decodeClientState(record.state)
    if (state === undefined) throw new Error('Missing state')
    const group = await restoreMemoryControlHandle({
      state,
      credential: record.credential,
      ledgerEntries: record.ledger,
      options: s.f.environment.options,
    })
    if (!changed) {
      changed = true
      s.slot.generation++
    }
    return group
  })
  try {
    await s.f.registry.access('load-retries')
    const stale = s.retained.retained('StaleRegistryGeneration')
    expect(stale, 'retained sentinels never expose the owner slot').not.toHaveProperty('slot')
    expect(changed, 'calibrate the genuine private loader supersession').toBe(true)
    const execute = s.source.executor.execute.bind(s.source.executor)
    let calls = 0
    vi.spyOn(s.source.executor, 'execute').mockImplementation(async (request) => {
      if (request.command === 'source.load' && ++calls === 1) throw stale
      return await execute(request)
    })
    const result = await s.f.registry.access('load-retries').catch((error: unknown) => error)
    expect(calls, 'an earlier load generation cannot request a retry').toBe(1)
    expect(result, 'foreign sentinel takes the ordinary failure path').toBe(stale)
  } finally {
    vi.restoreAllMocks()
    await s.f.close()
  }
})

test('load supersession before and during restoration still retries', async () => {
  const s = await fixture()
  const generation = s.slot.generation
  const load = s.f.device.groups.load.bind(s.f.device.groups)
  let beforeLoad = false
  let duringRestore = false
  vi.spyOn(s.f.device.groups, 'load').mockImplementation(async (groupID) => {
    const lifetime = await load(groupID)
    if (!beforeLoad) {
      beforeLoad = true
      s.slot.generation++
    }
    return lifetime
  })
  s.f.overrideRestore(async (record) => {
    const state = decodeClientState(record.state)
    if (state === undefined) throw new Error('Missing state')
    const group = await restoreMemoryControlHandle({
      state,
      credential: record.credential,
      ledgerEntries: record.ledger,
      options: s.f.environment.options,
    })
    if (!duringRestore) {
      expect(s.slot.generation, 'loader starts after the first supersession').toBe(generation + 1)
      duringRestore = true
      s.slot.generation++
    }
    return group
  })
  try {
    await expect(s.f.registry.access('load-retries')).resolves.toHaveProperty(
      'key.groupID',
      'load-retries',
    )
    expect(beforeLoad).toBe(true)
    expect(duringRestore).toBe(true)
    expect(s.retained.retained('StaleRegistryGeneration')).toBeInstanceOf(Error)
  } finally {
    vi.restoreAllMocks()
    await s.f.close()
  }
})

test.each([
  { supersessions: 9, name: 'load supersession retries share one cap' },
  { supersessions: 3, name: 'bounded supersession still succeeds' },
])('$name', async ({ supersessions }) => {
  const s = await fixture()
  const execute = s.source.executor.execute.bind(s.source.executor)
  let calls = 0
  vi.spyOn(s.source.executor, 'execute').mockImplementation(async (request) => {
    const result = await execute(request)
    if (request.command === 'source.load' && ++calls <= supersessions) {
      s.slot.generation++
      if (calls % 2 === 1) throw new DisplacedGroupHandleError('Load displaced')
    }
    return result
  })
  try {
    const result = await s.f.registry.access('load-retries').catch((error: unknown) => error)
    if (supersessions === 9) {
      expect(calls, 'both retry branches share nine total attempts').toBe(9)
      expect(result).toBeInstanceOf(DisplacedGroupHandleError)
      expect(result).toMatchObject({ message: 'Registry load superseded too often' })
      expect(s.slot, 'failed load promise is cleared').toHaveProperty('load', null)
      expect((await s.f.registry.access('load-retries')).key.groupID).toBe('load-retries')
    } else {
      expect(result).toHaveProperty('key.groupID', 'load-retries')
      expect(calls).toBe(4)
    }
  } finally {
    vi.restoreAllMocks()
    await s.f.close()
  }
})
