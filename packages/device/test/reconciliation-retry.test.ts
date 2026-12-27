import { HubClientErrors } from '@kumiai/hub-client'
import { expect, test, vi } from 'vitest'

import * as runtimeModule from '../src/group-runtime.js'
import { active, hubURL, setup } from './fixtures/hub.js'
import { pass, turns, until, useFakeClock } from './fixtures/turns.js'

test.each(['reconnect', 'recovery advanced'] as const)(
  '%s interrupts a maximum settlement retry for an ordinary group',
  async (trigger) => {
    const f = await setup()
    const { device } = await f.open()
    const group = await device.createGroup({ hub: hubURL, anchored: false })
    await active(group)
    const runtime = vi.mocked(runtimeModule.createGroupRuntime).mock.results.at(-1)?.value
    if (runtime == null) throw new Error('Missing runtime')
    let settlements = 0
    let failing = true
    f.observed.afterSettle = async () => {
      settlements++
      if (failing) throw HubClientErrors.create('HUB_UNREACHABLE')
    }
    useFakeClock()
    const timers = vi.spyOn(globalThis, 'setTimeout')
    const cleared = vi.spyOn(globalThis, 'clearTimeout')
    let committed = false
    let command: Promise<void> | undefined
    try {
      runtime.reconcile()
      await until(() => settlements === 1)
      await pass(0)
      for (const delay of [250, 500, 1000, 2000, 4000, 8000, 16_000]) {
        const before = settlements
        await pass(delay)
        await until(() => settlements > before)
        await pass(0)
      }
      const index = timers.mock.calls.findLastIndex(([, delay]) => delay === 20_000)
      expect(index).toBeGreaterThanOrEqual(0)
      const pending = timers.mock.results[index]?.value
      expect(cleared).not.toHaveBeenCalledWith(pending)
      const before = settlements
      command = runtime.commit(async () => {
        committed = true
      })
      await turns(3)
      expect(committed).toBe(false)
      failing = false
      if (trigger === 'reconnect') {
        f.hub.lose()
        f.hub.restore()
      } else {
        const recovery = runtime.recovery
        if (recovery == null) throw new Error('Missing recovery')
        recovery.report('unproven')
        const event = { groupID: group.id, attemptID: 'advanced', trigger: 'automatic' as const }
        recovery.observe({ ...event, phase: 'started' })
        recovery.observe({ ...event, phase: 'succeeded' })
      }
      expect(cleared).toHaveBeenCalledWith(pending)
      await until(() => settlements === before + 1)
      await command
      expect(committed).toBe(true)
      await pass(20_000)
      expect(settlements).toBe(before + 1)
    } finally {
      await device.dispose()
      await command?.catch(() => {})
      timers.mockRestore()
      cleared.mockRestore()
      vi.useRealTimers()
    }
  },
)

test('retryHubs wakes a temporary subscription pause and forgetting clears pending retries', async () => {
  const f = await setup()
  const { device } = await f.open()
  useFakeClock()
  const requests = vi.fn()
  let failing = true
  f.hub.beforeSubscribe = async () => {
    requests()
    if (failing) throw HubClientErrors.create('HUB_UNREACHABLE')
  }
  let group: Awaited<ReturnType<typeof device.createGroup>> | undefined
  try {
    group = await device.createGroup({ hub: hubURL, anchored: false })
    await until(() => requests.mock.calls.length > 0)
    await pass(0)
    const before = requests.mock.calls.length
    failing = false
    await device.retryHubs()
    await until(() => requests.mock.calls.length > before)
    await until(() => group?.health().activation === 'active')
    await device.forget(group.id)
    const stopped = requests.mock.calls.length
    await pass(60000)
    expect(requests).toHaveBeenCalledTimes(stopped)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    failing = false
    await device.dispose()
    vi.useRealTimers()
  }
})

test.each(['forget', 'dispose'] as const)(
  '%s during a subscription pause cancels every retry',
  async (action) => {
    const f = await setup()
    const { device } = await f.open()
    useFakeClock()
    const requests = vi.fn()
    f.hub.beforeSubscribe = async () => {
      requests()
      throw HubClientErrors.create('HUB_UNREACHABLE')
    }
    try {
      const group = await device.createGroup({ hub: hubURL, anchored: false })
      await until(() => requests.mock.calls.length > 0)
      await pass(0)
      if (action === 'forget') await device.forget(group.id)
      else await device.dispose()
      const before = requests.mock.calls.length
      await pass(60000)
      expect(requests).toHaveBeenCalledTimes(before)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      await device.dispose()
      vi.useRealTimers()
    }
  },
)

test.each(['connection', 'network change', 'manual retry'] as const)(
  'repeated subscription failures show in health until a %s lets them succeed',
  async (trigger) => {
    const f = await setup()
    const { device } = await f.open()
    useFakeClock()
    const requests = vi.fn()
    const failed = vi.fn()
    device.events.on('groupFailed', failed)
    let failing = true
    f.hub.beforeSubscribe = async () => {
      requests()
      if (failing) throw HubClientErrors.create('HUB_UNREACHABLE')
    }
    try {
      const group = await device.createGroup({ hub: hubURL, anchored: false })
      await until(() => requests.mock.calls.length > 0)
      for (const delay of [300, 600, 1200]) await pass(delay)
      expect(group.health().blocked).toBeNull()
      for (const delay of [2400, 4800, 9600]) await pass(delay)
      expect(group.health()).toMatchObject({
        running: true,
        blocked: { reason: 'hub', error: { reason: 'HUB_UNREACHABLE' } },
      })
      failing = false
      const before = requests.mock.calls.length
      if (trigger === 'connection') {
        f.hub.lose()
        f.hub.restore()
      } else if (trigger === 'network change') void device.networkChanged()
      else void device.retryHubs()
      await until(() => requests.mock.calls.length > before)
      await until(() => group.health().blocked == null)
      expect(failed).not.toHaveBeenCalled()
    } finally {
      failing = false
      await device.dispose()
      vi.useRealTimers()
    }
  },
)
