import { createRuntime, getScheduler } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { createDevicePresence } from '../src/presence.js'

const controls: Array<{ dispose(): void }> = []
afterEach(() => {
  for (const control of controls.splice(0)) control.dispose()
  vi.useRealTimers()
})
function setup() {
  vi.useFakeTimers()
  const scheduler = getScheduler(createRuntime())
  vi.setSystemTime(0)
  let value: {
    clock: string
    profile: { label: string; availability: 'mobile'; capabilities: [] }
  } | null = {
    clock: 'one',
    profile: { label: 'device', availability: 'mobile', capabilities: [] },
  }
  let announced: string | null = null
  let eligible = true
  let activating = false
  let size = 0
  const send = vi.fn(async () => {})
  const read = vi.fn(async () => announced)
  const outbox = vi.fn(async () => size)
  const mark = vi.fn(async (input: { clock: string }) => {
    announced = input.clock
  })
  const membership = { acceptedAt: 0 }
  const params = {
    prepare: async () => {},
    local: () => value,
    announcedClock: read,
    eligible: () => eligible,
    activating: () => activating,
    outboxSize: outbox,
    send,
    markAnnounced: mark,
    membership,
    now: Date.now,
    scheduler,
  }
  const open = (overrides: { eligible?(): boolean; activating?(): boolean } = {}) => {
    const control = createDevicePresence({ ...params, ...overrides })
    controls.push(control)
    return control
  }
  const control = open()
  return {
    control,
    scheduler,
    open,
    send,
    read,
    outbox,
    mark,
    membership,
    change: () => {
      if (value != null) value = { ...value, clock: 'two' }
    },
    off: () => {
      value = null
    },
    eligible: (input: boolean) => {
      eligible = input
    },
    activating: (input: boolean) => {
      activating = input
    },
    size: (input: number) => {
      size = input
    },
  }
}

test('an announcement that meets a short activation gap is sent once the gap ends', async () => {
  const f = setup()
  f.eligible(false)
  f.activating(true)
  f.control.trigger()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.send).not.toHaveBeenCalled()
  f.eligible(true)
  f.activating(false)
  await vi.advanceTimersByTimeAsync(1000)
  expect(f.send).toHaveBeenCalledTimes(1)
})

test('checks during a long activation gap slow down and disposal ends them', async () => {
  const f = setup()
  const activating = vi.fn(() => true)
  const control = f.open({ eligible: () => false, activating })
  control.trigger()
  await vi.advanceTimersByTimeAsync(600_000)
  expect(f.read.mock.calls.length).toBeGreaterThan(5)
  expect(f.read.mock.calls.length).toBeLessThan(20)
  control.dispose()
  activating.mockClear()
  await vi.advanceTimersByTimeAsync(600_000)
  expect(activating).not.toHaveBeenCalled()
  expect(f.send).not.toHaveBeenCalled()
})

test.each(['no profile', 'an announced profile'] as const)(
  'an activation gap starts no repeated checks with %s',
  async (kind) => {
    const f = setup()
    if (kind === 'no profile') f.off()
    else {
      f.control.trigger()
      await vi.advanceTimersByTimeAsync(50)
      expect(f.send).toHaveBeenCalledOnce()
    }
    f.eligible(false)
    f.activating(true)
    f.control.settled()
    await vi.advanceTimersByTimeAsync(50)
    expect(vi.getTimerCount()).toBe(0)
    f.eligible(true)
    f.activating(false)
    if (kind === 'an announced profile') {
      f.change()
      f.control.settled()
      await vi.advanceTimersByTimeAsync(50)
      expect(f.send).toHaveBeenCalledTimes(2)
    }
  },
)

test('an announcement that is ineligible for another reason waits for the next trigger', async () => {
  const f = setup()
  f.eligible(false)
  f.control.trigger()
  await vi.advanceTimersByTimeAsync(50)
  f.eligible(true)
  await vi.advanceTimersByTimeAsync(600_000)
  expect(f.send).not.toHaveBeenCalled()
})

test('triggers merge and repeated settling and restarts do not announce again', async () => {
  const f = setup()
  for (let n = 0; n < 100; n++) f.control.trigger()
  await vi.advanceTimersByTimeAsync(49)
  expect(f.send).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(f.send).toHaveBeenCalledTimes(1)
  for (let n = 0; n < 100; n++) {
    f.control.settled()
    f.control.connected()
    await vi.advanceTimersByTimeAsync(50)
  }
  f.control.dispose()
  for (let n = 0; n < 100; n++) {
    const next = f.open()
    next.settled()
    await vi.advanceTimersByTimeAsync(50)
    next.dispose()
  }
  expect(f.send).toHaveBeenCalledTimes(1)
})

test('offline time and full outboxes retain debt without a retry loop', async () => {
  const f = setup()
  f.eligible(false)
  f.control.trigger()
  await vi.advanceTimersByTimeAsync(7 * 86400_000)
  expect(f.send).not.toHaveBeenCalled()
  f.eligible(true)
  f.size(64)
  f.control.settled()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.send).not.toHaveBeenCalled()
  f.size(63)
  f.control.settled()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.send).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(3_600_001)
  f.control.connected()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.send).toHaveBeenCalledTimes(2)
})

test('profile changes during a send owe another announcement', async () => {
  const f = setup()
  const release = Promise.withResolvers<void>()
  f.send.mockImplementationOnce(() => release.promise)
  f.control.settled()
  await vi.advanceTimersByTimeAsync(50)
  f.change()
  f.control.trigger()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.send).toHaveBeenCalledTimes(1)
  release.resolve()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.send.mock.calls).toHaveLength(2)
})

for (const stage of ['read', 'outbox', 'send', 'mark'] as const) {
  test(`stop during ${stage} starts no further work`, async () => {
    const f = setup()
    const release = Promise.withResolvers<void>()
    if (stage === 'read')
      f.read.mockImplementationOnce(async () => {
        await release.promise
        return null
      })
    else if (stage === 'outbox')
      f.outbox.mockImplementationOnce(async () => {
        await release.promise
        return 0
      })
    else f[stage].mockImplementationOnce(() => release.promise)
    f.control.trigger()
    await vi.advanceTimersByTimeAsync(50)
    f.control.dispose()
    release.resolve()
    await vi.advanceTimersByTimeAsync(100)
    expect(f.send).toHaveBeenCalledTimes(stage === 'send' || stage === 'mark' ? 1 : 0)
    expect(f.mark).toHaveBeenCalledTimes(stage === 'mark' ? 1 : 0)
  })
}

test('presence off and stopped timers send nothing', async () => {
  const f = setup()
  f.control.trigger()
  f.off()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.send).not.toHaveBeenCalled()
  f.control.trigger()
  f.control.dispose()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.send).not.toHaveBeenCalled()
})

test('announcement debt survives a runtime restart within the same membership', async () => {
  const f = setup()
  f.control.settled()
  await vi.advanceTimersByTimeAsync(50)
  f.eligible(false)
  f.control.trigger()
  await vi.advanceTimersByTimeAsync(50)
  f.control.dispose()
  f.eligible(true)
  const next = f.open()
  next.settled()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.send).toHaveBeenCalledTimes(2)
})

test('disconnect after outbox acceptance still records the announcement', async () => {
  const f = setup()
  const release = Promise.withResolvers<void>()
  f.send.mockImplementationOnce(() => release.promise)
  f.control.settled()
  await vi.advanceTimersByTimeAsync(50)
  f.eligible(false)
  release.resolve()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.mark).toHaveBeenCalledTimes(1)
  f.eligible(true)
  f.control.connected()
  f.control.settled()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.send).toHaveBeenCalledTimes(1)
})

test('a trigger during a send stays owed and is announced afterwards', async () => {
  const f = setup()
  const release = Promise.withResolvers<void>()
  f.send.mockImplementationOnce(() => release.promise)
  f.control.settled()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.send).toHaveBeenCalledTimes(1)
  f.control.trigger()
  release.resolve()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.mark).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.send).toHaveBeenCalledTimes(2)
  expect(f.mark).toHaveBeenCalledTimes(1)
})

test.each(['failed send', 'full outbox'] as const)(
  'a %s is tried again after a minute',
  async (reason) => {
    const f = setup()
    if (reason === 'failed send') f.send.mockRejectedValueOnce(new Error('Storage'))
    else f.size(64)
    f.control.settled()
    await vi.advanceTimersByTimeAsync(50)
    f.size(0)
    const calls = f.send.mock.calls.length
    await vi.advanceTimersByTimeAsync(59_000)
    expect(f.send).toHaveBeenCalledTimes(calls)
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.send).toHaveBeenCalledTimes(calls + 1)
    expect(f.mark).toHaveBeenCalledTimes(1)
  },
)

test('a trigger does not wait for a pending retry', async () => {
  const f = setup()
  f.size(64)
  f.control.settled()
  await vi.advanceTimersByTimeAsync(50)
  f.size(0)
  f.control.trigger()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.send).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(f.send).toHaveBeenCalledTimes(1)
})

test('settling does not hurry a failed announcement, a connection does', async () => {
  const f = setup()
  f.send.mockRejectedValue(new Error('Storage'))
  f.control.settled()
  await vi.advanceTimersByTimeAsync(50)
  for (let n = 0; n < 10; n++) {
    f.control.settled()
    await vi.advanceTimersByTimeAsync(1000)
  }
  expect(f.send).toHaveBeenCalledTimes(1)
  f.control.connected()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.send).toHaveBeenCalledTimes(2)
})

test('a retry that finds the group unavailable leaves settling able to announce', async () => {
  const f = setup()
  f.send.mockRejectedValueOnce(new Error('Storage'))
  f.control.settled()
  await vi.advanceTimersByTimeAsync(50)
  f.eligible(false)
  await vi.advanceTimersByTimeAsync(60_000)
  f.eligible(true)
  f.control.settled()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.send).toHaveBeenCalledTimes(2)
  expect(f.mark).toHaveBeenCalledTimes(1)
})

test('a waiting announcement is work of the given scheduler until it is disposed', () => {
  const f = setup()
  f.control.trigger()
  expect(f.scheduler.pending()).toMatchObject([{ name: 'presence announcement', kind: 'alarm' }])
  f.control.dispose()
  expect(f.scheduler.pending()).toEqual([])
})
