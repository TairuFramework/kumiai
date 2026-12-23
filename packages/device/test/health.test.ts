import { expect, test } from 'vitest'

import { equalHealth, type GroupHealthFacts, groupHealth } from '../src/health.js'

const base: GroupHealthFacts = {
  local: false,
  hub: 'connecting',
  running: true,
  settled: false,
  activation: 'pending',
  recovery: { recovery: 'idle', refused: false },
}
const rows: Array<{
  name: string
  facts: Partial<GroupHealthFacts>
  expected: Record<string, unknown>
}> = [
  {
    name: 'local replay',
    facts: { local: true, settled: true },
    expected: { hub: 'none', activation: 'active' },
  },
  { name: 'first contact', facts: {}, expected: { activation: 'pending', hub: 'connecting' } },
  {
    name: 'connected without proof',
    facts: { hub: 'connected', settled: true },
    expected: { activation: 'pending' },
  },
  {
    name: 'proved',
    facts: { hub: 'connected', activation: 'active' },
    expected: { activation: 'active' },
  },
  {
    name: 'hub lost',
    facts: { hub: 'unavailable' },
    expected: { hub: 'unavailable', blocked: { reason: 'hub' } },
  },
  {
    name: 'terminal failure',
    facts: { running: false, failed: new Error('terminal') },
    expected: { running: false, activation: 'pending', blocked: { reason: 'failed' } },
  },
  {
    name: 'refused activation',
    facts: { running: false, activation: 'refused' },
    expected: { activation: 'refused', running: false },
  },
  {
    name: 'strand',
    facts: { recovery: { recovery: 'stranded', refused: false } },
    expected: { recovery: 'stranded' },
  },
  {
    name: 'recovery running',
    facts: { recovery: { recovery: 'running', refused: false } },
    expected: { recovery: 'running' },
  },
  {
    name: 'renewal',
    facts: { recovery: { recovery: 'renewalRequired', refused: false } },
    expected: { recovery: 'renewalRequired' },
  },
  {
    name: 'refused recovery',
    facts: { recovery: { recovery: 'stranded', refused: true } },
    expected: { blocked: { reason: 'recoveryRefused' } },
  },
  {
    name: 'removed',
    facts: { running: false, local: true, settled: true },
    expected: { activation: 'pending', running: false },
  },
  {
    name: 'rejoining',
    facts: { running: false, activation: 'active' },
    expected: { activation: 'pending' },
  },
]
for (const row of rows)
  test(row.name, () => expect(groupHealth({ ...base, ...row.facts })).toMatchObject(row.expected))
test('health equality compares error identity', () => {
  const error = new Error('failure')
  const health = groupHealth({ ...base, failed: error })
  expect(equalHealth(health, { ...health, blocked: { reason: 'failed', error } })).toBe(true)
  expect(equalHealth(health, groupHealth({ ...base, failed: new Error('failure') }))).toBe(false)
})

test('device health follows replay and shutdown, and preserves event error identity', async () => {
  const { createMemoryDeviceWorld } = await import('@kumiai/device-testing')
  const { randomDeviceIdentity } = await import('@kumiai/mls-rpc-testing')
  const { createRuntime } = await import('@sozai/runtime')
  const { createDevice } = await import('../src/device.js')
  const device = await createDevice({
    identity: await randomDeviceIdentity(),
    storage: await createMemoryDeviceWorld().open(),
    runtime: createRuntime(),
    protocols: {},
    handlers: () => ({}),
  })
  const values: Array<unknown> = []
  device.events.on('healthChanged', ({ health }) => {
    values.push(health)
  })
  const group = await device.createGroup()
  await expect(group.recover()).rejects.toMatchObject({ name: 'NoHubError' })
  const { vi } = await import('vitest')
  await vi.waitFor(() =>
    expect(group.health()).toMatchObject({ running: true, activation: 'active', hub: 'none' }),
  )
  const before = values.length
  group.health()
  group.health()
  expect(values).toHaveLength(before)
  await device.dispose()
  expect(group.health()).toMatchObject({ running: false, activation: 'pending' })
})

test('health event copying keeps the blocked error object', async () => {
  const { copyDeviceEvent } = await import('../src/events.js')
  const error = new Error('hook failed')
  const event = { groupID: 'group', health: groupHealth({ ...base, settlementError: error }) }
  const copied = copyDeviceEvent(event)
  expect(copied).not.toBe(event)
  expect(copied.health).not.toBe(event.health)
  expect(copied.health.blocked?.error).toBe(error)
})

test('a failed group reports no peer and manual recovery rejects with its original failure', async () => {
  const { createMemoryDeviceWorld } = await import('@kumiai/device-testing')
  const { randomDeviceIdentity } = await import('@kumiai/mls-rpc-testing')
  const { createRuntime } = await import('@sozai/runtime')
  const { vi } = await import('vitest')
  const { createDevice } = await import('../src/device.js')
  const error = new Error('handler factory failed')
  const device = await createDevice({
    identity: await randomDeviceIdentity(),
    storage: await createMemoryDeviceWorld().open(),
    runtime: createRuntime(),
    protocols: {},
    handlers: () => {
      throw error
    },
  })
  try {
    const group = await device.createGroup()
    await vi.waitFor(() =>
      expect(group.health()).toMatchObject({
        running: false,
        activation: 'pending',
        blocked: { reason: 'failed', error },
      }),
    )
    await expect(group.recover()).rejects.toBe(error)
  } finally {
    await device.dispose()
  }
})

for (const row of [
  { name: 'ready without proof', state: 'ready', proof: undefined, expected: 'pending' },
  { name: 'ready with old proof', state: 'ready', proof: 1, expected: 'pending' },
  { name: 'ready with current proof', state: 'ready', proof: 2, expected: 'active' },
  { name: 'blocked with current proof', state: 'blocked', proof: 2, expected: 'pending' },
] as const)
  test(row.name, async () => {
    const { adoptionActivation } = await import('../src/health.js')
    expect(
      adoptionActivation({
        result: { state: row.state, pending: 0 },
        epoch: 2,
        provedEpoch: row.proof,
      }),
    ).toBe(row.expected)
  })

for (const action of ['forget', 'dispose', 'recover', 'throw'] as const) {
  test(`a health listener can ${action} without breaking the device`, async () => {
    const { createMemoryDeviceWorld } = await import('@kumiai/device-testing')
    const { randomDeviceIdentity } = await import('@kumiai/mls-rpc-testing')
    const { createRuntime } = await import('@sozai/runtime')
    const { vi } = await import('vitest')
    const { createDevice } = await import('../src/device.js')
    const device = await createDevice({
      identity: await randomDeviceIdentity(),
      storage: await createMemoryDeviceWorld().open(),
      runtime: createRuntime(),
      protocols: {},
      handlers: () => ({}),
    })
    const called = Promise.withResolvers<void>()
    let pending: Promise<unknown> | undefined
    let once = false
    device.events.on('healthChanged', ({ groupID, health }) => {
      if (health.activation !== 'active' || once) return
      once = true
      called.resolve()
      if (action === 'forget') pending = device.forget(groupID)
      if (action === 'dispose') pending = device.dispose()
      if (action === 'recover')
        pending = device
          .group(groupID)
          ?.recover()
          .catch((error: unknown) => error)
      if (action === 'throw') throw new Error('listener failure')
    })
    try {
      const group = await device.createGroup()
      await called.promise
      const outcome = await pending
      if (action === 'forget') expect(device.group(group.id)).toBeUndefined()
      if (action === 'dispose') expect(group.health().running).toBe(false)
      if (action === 'recover') expect(outcome).toMatchObject({ name: 'NoHubError' })
      if (action === 'throw')
        await vi.waitFor(() => expect(group.health().activation).toBe('active'))
    } finally {
      await device.dispose()
    }
  })
}
