import { afterEach, expect, test, vi } from 'vitest'

import { createAnchoredApplyFixture, disposeAnchoredApply } from './fixtures/anchored-apply.js'

afterEach(async () => {
  vi.useRealTimers()
  await disposeAnchoredApply()
})

const settling = { timeout: 8000 }

async function pendingDeliveryFixture({ durable = true }: { durable?: boolean } = {}) {
  const delivered: Array<unknown> = []
  const handler = { refusing: true }
  const f = await createAnchoredApplyFixture({
    durable,
    handlers: {
      'chat/posted': ({ data }: { data: unknown }) => {
        if (handler.refusing) throw new Error('Handler unavailable')
        delivered.push(data)
      },
    },
  })
  const pending = async () => (await f.member.crypto.pending?.list())?.length
  return {
    ...f,
    delivered,
    pending,
    holdRecord: async () => {
      const alice = await f.openMember({ localDID: 'alice' })
      await alice.peer.protocol('chat').dispatch('chat/posted', { data: { label: 'restored' } })
      await expect.poll(pending, settling).toBe(1)
      await alice.peer.dispose()
      expect(delivered).toEqual([])
    },
    accept: () => {
      handler.refusing = false
    },
  }
}

async function activateWithRestoredRecord() {
  const f = await pendingDeliveryFixture()
  await f.holdRecord()
  await f.member.peer.dispose()
  f.accept()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  f.appFetches.splice(0)
  const restarted = f.restart()
  await restarted.peer.resync()
  expect(f.appFetches).toEqual([])
  expect(f.delivered).toEqual([])
  return { ...f, peer: restarted.peer }
}

test('dispose after activation stops the requested startup delivery', async () => {
  const control = await activateWithRestoredRecord()
  await vi.advanceTimersByTimeAsync(300_000)
  expect(control.appFetches).toHaveLength(1)
  expect(control.delivered).toEqual([{ label: 'restored' }])
  await control.peer.dispose()
  vi.useRealTimers()
  const f = await activateWithRestoredRecord()
  await f.peer.dispose()
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(300_000)
  expect(f.appFetches).toEqual([])
  expect(f.delivered).toEqual([])
  expect(await f.pending()).toBe(1)
})

test('no app pull is armed until an activation succeeds', async () => {
  const f = await pendingDeliveryFixture()
  await f.holdRecord()
  await f.member.peer.dispose()
  f.accept()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  f.appFetches.splice(0)
  f.refuseProofs(true)
  const restarted = f.restart()
  await expect(restarted.peer.resync()).rejects.toThrow()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(f.appFetches).toEqual([])
  expect(f.delivered).toEqual([])
  expect(vi.getTimerCount()).toBe(1)
  f.refuseProofs(false)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(f.delivered).toEqual([{ label: 'restored' }])
  expect(await f.pending()).toBe(0)
})

test('routine lifecycle checks do not repeat the startup pull', async () => {
  const f = await pendingDeliveryFixture()
  await f.member.peer.dispose()
  f.accept()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  f.appFetches.splice(0)
  const restarted = f.restart()
  await restarted.peer.resync()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(f.appFetches).toHaveLength(1)
  for (let check = 0; check < 3; check++) {
    await restarted.peer.resync()
    await restarted.peer.reconcileAdoptions()
    await vi.advanceTimersByTimeAsync(60_000)
  }
  expect(f.appFetches).toHaveLength(1)
})

test('the startup pull replaces an armed walk retry and leaves it wanted', async () => {
  const f = await pendingDeliveryFixture()
  await f.holdRecord()
  const commit = await f.build({ nonce: 'malformed', payload: new Uint8Array([1, 2, 3]) })
  await commit.send()
  await f.member.peer.dispose()
  f.accept()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  f.appFetches.splice(0)
  const restarted = f.restart()
  await restarted.peer.resync()
  await vi.advanceTimersByTimeAsync(10)
  expect(f.delivered).toEqual([{ label: 'restored' }])
  expect(f.appFetches).toHaveLength(1)
  expect(vi.getTimerCount()).toBe(1)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(f.appFetches.length).toBeGreaterThan(1)
  expect(vi.getTimerCount()).toBe(1)
})

test.each([true, false])(
  'a requested recovery delivers frames published before its runtime subscribed (durable %s)',
  async (durable) => {
    const f = await pendingDeliveryFixture({ durable })
    f.accept()
    const responder = await f.openMember({ localDID: 'carol' })
    let posting: Promise<void> | undefined
    f.onSubscribe(async () => {
      if (f.mls.epoch() !== 2) return
      posting ??= responder.peer
        .protocol('chat')
        .dispatch('chat/posted', { data: { label: 'recovered' } })
        .then(() => expect.poll(() => responder.appOutbox.list(), settling).toEqual([]))
      await posting
    })
    await f.member.peer.recover()
    await expect.poll(() => f.delivered, settling).toEqual([{ label: 'recovered' }])
    expect(responder.mls.epoch()).toBe(2)
  },
  20_000,
)

test('recovery that builds the runtime delivers restored records', async () => {
  const f = await pendingDeliveryFixture()
  await f.holdRecord()
  const commit = await f.build({ nonce: 'malformed', payload: new Uint8Array([1, 2, 3]) })
  await commit.send()
  await commit.adopt()
  await expect.poll(async () => (await f.cursor())?.stranded, settling).toBe(true)
  await f.member.peer.dispose()
  expect(f.delivered).toEqual([])
  f.accept()
  await commit.respond()
  const restarted = f.restart()
  await expect.poll(() => restarted.mls.epoch(), settling).toBe(3)
  await expect.poll(() => f.delivered, settling).toEqual([{ label: 'restored' }])
  await expect.poll(f.pending, settling).toBe(0)
}, 20_000)

async function missedFrameFixture() {
  const delivered: Array<unknown> = []
  const f = await createAnchoredApplyFixture({
    handlers: {
      'chat/posted': ({ data }: { data: unknown }) => {
        delivered.push(data)
      },
    },
  })
  await f.member.peer.dispose()
  const alice = await f.openMember({ localDID: 'alice' })
  await alice.peer.protocol('chat').dispatch('chat/posted', { data: { label: 'missed' } })
  await expect.poll(() => alice.appOutbox.list(), settling).toEqual([])
  await alice.peer.dispose()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  f.appFetches.splice(0)
  return { ...f, delivered }
}

test('a restart without durable storage delivers frames published while it was closed', async () => {
  const f = await missedFrameFixture()
  const restarted = f.restart()
  await restarted.peer.resync()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.delivered).toEqual([{ label: 'missed' }])
  const fetches = f.appFetches.length
  for (let check = 0; check < 3; check++) {
    await restarted.peer.resync()
    await vi.advanceTimersByTimeAsync(60_000)
  }
  expect(f.appFetches).toHaveLength(fetches)
  await restarted.peer.dispose()
  const again = f.restart()
  await again.peer.resync()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(f.delivered).toEqual([{ label: 'missed' }])
})

test('a startup read that fails without durable storage is retried', async () => {
  const f = await missedFrameFixture()
  f.refuseAppFetches(true)
  const restarted = f.restart()
  await restarted.peer.resync()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(f.appFetches.length).toBeGreaterThan(2)
  expect(f.appFetches.length).toBeLessThan(12)
  expect(f.delivered).toEqual([])
  f.refuseAppFetches(false)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(f.delivered).toEqual([{ label: 'missed' }])
  expect(restarted.mls.epoch()).toBe(1)
})

test('a disconnect during the startup read defers it to the reconnect', async () => {
  const f = await missedFrameFixture()
  f.refuseAppFetches(true)
  f.onAppFetch(() => {
    void f.hubEvents.emit('status', { type: 'disconnected' })
  })
  f.restart()
  await expect.poll(() => f.appFetches).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(300_000)
  expect(f.appFetches).toHaveLength(1)
  f.onAppFetch(() => {})
  f.refuseAppFetches(false)
  await f.hubEvents.emit('status', { type: 'connected' })
  await vi.advanceTimersByTimeAsync(0)
  expect(f.delivered).toEqual([{ label: 'missed' }])
})
