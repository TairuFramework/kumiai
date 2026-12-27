import { Client } from '@enkaku/client'
import { normalizeDID } from '@kokuin/token'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { signLedgerEntry } from '@kumiai/mls'
import { afterEach, expect, test, vi } from 'vitest'

import { type ChatProtocol, createTunnelTeam } from './fixtures/device-tunnels.js'
import { createFaultyStorage } from './fixtures/faulty-storage.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
const waitFor = (callback: () => unknown) => vi.waitFor(callback, { timeout: 60_000 })
async function readAll<T>(readable: ReadableStream<T>): Promise<Array<T>> {
  const values: Array<T> = []
  for await (const value of readable) values.push(value)
  return values
}
const outcome = (work: Promise<unknown>) =>
  work.then(
    () => 'done',
    (error: unknown) => error,
  )

for (const anchored of [false, true]) {
  test(`requests, streams and channels of two protocols, anchored ${anchored}`, async () => {
    const f = await createTunnelTeam({ cleanup, anchored })
    const files = await f.connect(0, 1)
    const chat = new Client<ChatProtocol>({
      transport: await f.at(0).group.tunnel<ChatProtocol>({
        protocol: 'chat',
        memberDID: f.at(1).device.did,
      }),
    })
    const watched = files.createStream('files/watch', { param: 5 })
    const echoed = files.createChannel('files/echo', { param: 2 })
    const writer = echoed.writable.getWriter()
    await writer.write('one')
    await writer.write('two')
    const [size, greeting, values, echoes] = await Promise.all([
      files.request('files/size', { param: 'notes' }),
      chat.request('chat/greet', { param: 'hello' }),
      readAll(watched.readable),
      readAll(echoed.readable),
    ])
    expect(size).toBe(5)
    expect(greeting).toBe(`hello ${f.at(0).device.did}`)
    expect(values).toEqual([0, 1, 2, 3, 4])
    expect(echoes).toEqual(['ONE', 'TWO'])
    expect(await watched).toBe('watched')
    expect(await echoed).toBe(2)
    const back = await f.connect(1, 0)
    expect(await back.request('files/size', { param: 'x' })).toBe(1)
    await Promise.all([files.dispose(), chat.dispose(), back.dispose()])
  }, 120_000)

  test(`a stream goes on when a third member joins, anchored ${anchored}`, async () => {
    const f = await createTunnelTeam({ cleanup, anchored })
    const gate = Promise.withResolvers<void>()
    f.watch.next = (value) => (value === 2 ? gate.promise : Promise.resolve())
    const files = await f.connect(0, 1)
    const stream = files.createStream('files/watch', { param: 4 })
    const reader = stream.readable.getReader()
    expect((await reader.read()).value).toBe(0)
    expect((await reader.read()).value).toBe(1)
    await f.add()
    gate.resolve()
    expect((await reader.read()).value).toBe(2)
    expect((await reader.read()).value).toBe(3)
    expect(await stream).toBe('watched')
    const third = await f.connect(2, 1)
    expect(await third.request('files/size', { param: 'abc' })).toBe(3)
    await Promise.all([files.dispose(), third.dispose()])
  }, 120_000)

  test(`a removed member loses its session and can rejoin, anchored ${anchored}`, async () => {
    const f = await createTunnelTeam({ cleanup, anchored })
    const { device, group } = f.at(1)
    const transport = await f.admin.tunnel({ protocol: 'files', memberDID: device.did })
    const reading = outcome(transport.read())
    const own = outcome(
      (await group.tunnel({ protocol: 'files', memberDID: f.at(0).device.did })).read(),
    )
    await f.admin.remove(device.did)
    expect(await reading).toMatchObject({
      name: 'TunnelClosedError',
      detail: expect.stringMatching(/^(removed|peer)$/),
    })
    expect(await own).toMatchObject({ name: 'TunnelClosedError' })
    await expect(
      f.admin.tunnel({ protocol: 'files', memberDID: device.did }),
    ).rejects.toMatchObject({ name: 'TunnelMemberError', memberDID: device.did })
    await waitFor(() => expect(group.status).toBe('removed'))
    await expect(
      group.tunnel({ protocol: 'files', memberDID: f.at(0).device.did }),
    ).rejects.toThrow()
    const { request } = await device.prepareJoin()
    await device.join(await f.admin.invite(request))
    await f.current()
    const files = await f.connect(0, 1)
    expect(await files.request('files/size', { param: 'again' })).toBe(5)
    await files.dispose()
  }, 120_000)

  test(`a slow accept is waited for and a refusal is told, anchored ${anchored}`, async () => {
    const answers: Array<PromiseWithResolvers<boolean>> = []
    const f = await createTunnelTeam({
      cleanup,
      anchored,
      accept: () => {
        const answer = Promise.withResolvers<boolean>()
        answers.push(answer)
        return answer.promise
      },
    })
    const connecting = f.connect(0, 1)
    await waitFor(() => expect(answers).toHaveLength(1))
    answers[0]?.resolve(true)
    const files = await connecting
    expect(await files.request('files/size', { param: 'ab' })).toBe(2)
    const refused = outcome(f.connect(0, 1))
    await waitFor(() => expect(answers).toHaveLength(2))
    answers[1]?.resolve(false)
    expect(await refused).toMatchObject({ name: 'TunnelRefusedError', detail: 'refused' })
    await files.dispose()
  }, 120_000)

  test(`a session survives a restart of the hub, anchored ${anchored}`, async () => {
    const f = await createTunnelTeam({ cleanup, anchored })
    const files = await f.connect(0, 1)
    expect(await files.request('files/size', { param: 'before' })).toBe(6)
    await f.wire.restart()
    expect(await files.request('files/size', { param: 'afterwards' })).toBe(10)
    await files.dispose()
  }, 120_000)
}

test('a hub that refuses mailbox topics rejects the call and leaves the group working', async () => {
  const f = await createTunnelTeam({ cleanup, anchored: true })
  f.policy.allows = (request) => request.action !== 'subscribe'
  expect(await outcome(f.connect(0, 1))).toMatchObject({
    name: 'RequestError',
    data: { reason: 'TOPIC_DENIED' },
  })
  f.policy.allows = (request) => request.action !== 'publish' || request.retain === 'log'
  expect(await outcome(f.connect(0, 1))).toMatchObject({
    name: 'RequestError',
    data: { reason: 'AUTHORIZATION_DENIED' },
  })
  await f.admin.protocol('app').dispatch('note', { data: { value: 1 } })
  await waitFor(() => expect(f.at(1).received).toEqual([1]))
  f.policy.allows = () => true
  const files = await f.connect(0, 1)
  await files.dispose()
}, 120_000)

test('tunnels open in both directions after a commit whose storage reply was lost', async () => {
  const { storage, failWrite, failed } = createFaultyStorage(await createMemoryDeviceWorld().open())
  const f = await createTunnelTeam({
    cleanup,
    anchored: false,
    isPaced: false,
    adminStorage: storage,
  })
  const { identity } = f.at(0)
  const { commitJournal } = await storage.group(storage.base, f.admin.id)
  let position = 0
  do {
    position++
    const token = await signLedgerEntry({
      identity,
      entry: {
        type: 'app.value',
        groupID: f.admin.id,
        subject: normalizeDID(identity.id),
        value: position,
      },
    })
    failWrite(position, 'applied')
    await outcome(f.admin.commitLedger({ tokens: [token] }))
    await waitFor(async () => {
      expect(await commitJournal.get()).toBeNull()
      expect(f.admin.health()).toMatchObject({ blocked: null, running: true })
    })
    await f.current()
    const reached = failed()
    failWrite(0, 'applied')
    for (const [from, to] of [
      [0, 1],
      [1, 0],
    ] as const) {
      const files = await f.connect(from, to)
      expect(await files.request('files/size', { param: 'later' })).toBe(5)
      await files.dispose()
    }
    if (!reached) break
  } while (position < 60)
  expect(position).toBeGreaterThan(5)
  expect(position).toBeLessThan(60)
}, 300_000)

test('messages of the group still work after 2,000 frames in one session', async () => {
  const f = await createTunnelTeam({ cleanup, anchored: false, isPaced: false })
  const files = await f.connect(0, 1)
  const values = await readAll(files.createStream('files/watch', { param: 2000 }).readable)
  expect(values).toHaveLength(2000)
  for (const from of [0, 1]) {
    await f
      .at(from)
      .group.protocol('app')
      .dispatch('note', { data: { value: from } })
    await waitFor(() => expect(f.at(1 - from).received).toEqual([from]))
  }
  await files.dispose()
}, 300_000)

test('opening and closing one tunnel takes a fixed number of hub requests', async () => {
  const f = await createTunnelTeam({ cleanup, anchored: false })
  const [opener, acceptor] = [f.at(0).device.did, f.at(1).device.did]
  await (await f.connect(0, 1)).dispose()
  await waitFor(() => {
    expect(f.closedTopics(opener)).toBe(3)
    expect(f.closedTopics(acceptor)).toBe(1)
  })
  f.resetCounts()
  await (await f.connect(0, 1)).dispose()
  await (await f.connect(1, 0)).dispose()
  await waitFor(() => {
    expect(f.closedTopics(opener)).toBe(3)
    expect(f.closedTopics(acceptor)).toBe(3)
  })
  f.resetCounts()
  const transport = await f.admin.tunnel({ protocol: 'files', memberDID: acceptor })
  await vi.waitFor(
    () =>
      expect({ opener: f.counts(opener), acceptor: f.counts(acceptor) }).toEqual({
        opener: { subscribe: 2, unsubscribe: 1, publish: 2 },
        acceptor: { subscribe: 1, unsubscribe: 0, publish: 2 },
      }),
    { timeout: 25_000 },
  )
  f.resetCounts()
  await transport.dispose()
  await waitFor(() => {
    expect({ opener: f.counts(opener), acceptor: f.counts(acceptor) }).toEqual({
      opener: { subscribe: 0, unsubscribe: 1, publish: 1 },
      acceptor: { subscribe: 0, unsubscribe: 1, publish: 0 },
    })
  })
}, 120_000)

test('a device opens tunnels to ten members, and ten members open one to it', async () => {
  const f = await createTunnelTeam({ cleanup, anchored: false, count: 11 })
  const { did } = f.at(0).device
  const others = Array.from({ length: 10 }, (_, index) => index + 1)
  f.resetCounts()
  await Promise.all(others.map(async (index) => (await f.connect(0, index)).dispose()))
  await waitFor(() => {
    expect(f.closedTopics(did)).toBe(20)
    for (const index of others) expect(f.closedTopics(f.at(index).device.did)).toBe(1)
  })
  for (const direction of ['to', 'from'] as const) {
    f.resetCounts()
    const clients = await Promise.all(
      others.map((index) => (direction === 'to' ? f.connect(0, index) : f.connect(index, 0))),
    )
    await Promise.all(clients.map((client) => client.request('files/size', { param: 'x' })))
    await Promise.all(clients.map((client) => client.dispose()))
    const opener = { subscribe: 2, unsubscribe: 2, publish: 4 }
    const acceptor = { subscribe: 1, unsubscribe: 1, publish: 3 }
    const [one, member] = direction === 'to' ? [opener, acceptor] : [acceptor, opener]
    await waitFor(() => {
      expect(f.counts(did)).toEqual({
        subscribe: one.subscribe * 10,
        unsubscribe: one.unsubscribe * 10,
        publish: one.publish * 10,
      })
      for (const index of others) expect(f.counts(f.at(index).device.did)).toEqual(member)
    })
  }
}, 300_000)
