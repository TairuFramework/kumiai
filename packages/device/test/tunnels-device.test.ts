import type { TransportType } from '@enkaku/transport'
import { HUB_ENTRY_TYPE, signLedgerEntry } from '@kumiai/mls'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import type { Device, DeviceGroup } from '../src/device-types.js'
import { createTunnelTopicOpener, type TunnelContext } from '../src/tunnel-context.js'
import { createDeviceTunnelSlots } from '../src/tunnel-limits.js'
import { openTunnelAttempt } from '../src/tunnel-opener.js'
import type { TunnelDefinitions, TunnelServer } from '../src/tunnel-types.js'
import {
  active,
  addMember,
  commitValue,
  countOpen,
  hubURL,
  otherURL,
  type Protocols,
  rejoinInvite,
  type Setup,
  setup,
  waitFor,
} from './fixtures/hub.js'
import { TUNNEL_PROTOCOL } from './fixtures/tunnel-keys.js'

type Fixture = Awaited<ReturnType<typeof start>>
type Handle = Awaited<ReturnType<typeof addMember>>['handle']
type Served = { transport: TransportType<unknown, unknown>; dispose: () => Promise<void> }

const outcome = (work: Promise<unknown>) =>
  work.then(
    () => 'done',
    (error: unknown) => error,
  )

function joinTunnels(f: Setup, did: string, handle: Handle) {
  const lease = f.hub.lease(hubURL)
  const topics = createTunnelTopicOpener({ hub: () => lease, localDID: did })
  const context: TunnelContext = {
    localDID: did,
    runtime: createRuntime(),
    slots: createDeviceTunnelSlots({ now: () => performance.now() }),
    hub: () => lease,
    isConnected: () => true,
    groupEpoch: () => Number(handle.epoch),
    readHandle: (fn) => fn(handle.clone()),
    openTopic: topics.open,
  }
  const attempts: Array<ReturnType<typeof openTunnelAttempt>> = []
  return {
    did,
    open: (memberDID: string) => {
      const attempt = openTunnelAttempt({
        context,
        memberDID,
        protocol: TUNNEL_PROTOCOL,
        caughtUp: Promise.resolve(),
      })
      attempts.push(attempt)
      void attempt.transport.catch(() => {})
      return attempt
    },
    leave: async () => {
      for (const attempt of attempts) attempt.end({ error: new Error('left'), notify: false })
      await Promise.all(attempts.map((attempt) => attempt.finished))
      await topics.released()
      await lease.dispose()
    },
  }
}

async function start(definition: Partial<TunnelDefinitions<Protocols>[string]> = {}) {
  const served: Array<Served> = []
  const stopping = { wait: async (): Promise<void> => {} }
  const serve = vi.fn(
    ({ transport }: { transport: TransportType<unknown, unknown> }): TunnelServer => {
      const dispose = vi.fn(() => stopping.wait())
      served.push({ transport, dispose })
      return { dispose }
    },
  )
  const f = await setup({ tunnels: { [TUNNEL_PROTOCOL]: { serve, ...definition } } })
  const { device } = await f.open()
  const group = await device.createGroup({ hub: hubURL, anchored: false })
  await active(group)
  const { member, handle } = await addMember({ group, identity: f.identity })
  await active(group)
  const other = joinTunnels(f, member.id, handle)
  return { f, device, group, served, serve, stopping, other }
}

const actions: Record<string, (context: Fixture) => Promise<unknown>> = {
  forget: ({ group }) => group.forget(),
  dispose: ({ device }) => device.dispose(),
  failure: async ({ f, device, group }) => {
    f.observed.fail(new Error('runtime failed'))
    await waitFor(() => expect(device.failedGroups()).toHaveLength(1))
    await waitFor(() => expect(f.observed.running()).toHaveLength(0))
    await device.retryHubs()
    await active(group)
  },
  'hub change': ({ group }) => group.setHub({ hub: otherURL }),
  rejoin: async ({ f, device, group }) => {
    await device.join(await rejoinInvite({ f, device, group, url: hubURL }))
  },
}
const names = Object.keys(actions)

for (const name of names) {
  test(`${name} with an open session ends it, then gives up the hub`, async () => {
    const context = await start()
    const { f, device, served, stopping, other } = context
    const transport = await other.open(device.did).transport
    await waitFor(() => expect(served).toHaveLength(1))
    const gate = Promise.withResolvers<void>()
    stopping.wait = () => gate.promise
    const read = outcome(served[0]?.transport.read() ?? Promise.resolve())
    const readOther = outcome(transport.read())
    const action = actions[name]?.(context)
    expect(await read).toMatchObject({
      name: 'TunnelClosedError',
      reason: expect.stringMatching(/^(stopped|hub|removed)$/),
    })
    expect(await readOther).toMatchObject({ name: 'TunnelClosedError' })
    await waitFor(() => expect(served[0]?.dispose).toHaveBeenCalledOnce())
    expect(f.leases().filter((url) => url === hubURL)).toHaveLength(2)
    gate.resolve()
    await action
    await other.leave()
    await device.dispose()
    expect(f.leases()).toEqual([])
    expect(countOpen(f.hub.open)).toBe(0)
    expect(countOpen(f.other.open)).toBe(0)
  }, 60_000)

  test(`${name} while accept is still running waits for it and serves nothing`, async () => {
    const answer = Promise.withResolvers<boolean>()
    const signals: Array<AbortSignal> = []
    const context = await start({
      accept: ({ signal }) => {
        signals.push(signal)
        return answer.promise
      },
    })
    const { f, device, serve, other } = context
    other.open(device.did)
    await waitFor(() => expect(signals).toHaveLength(1))
    const action = actions[name]?.(context)
    await waitFor(() => expect(signals[0]?.aborted).toBe(true))
    answer.resolve(true)
    await action
    expect(serve).not.toHaveBeenCalled()
    await other.leave()
    await device.dispose()
    expect(f.leases()).toEqual([])
    expect(countOpen(f.hub.open)).toBe(0)
  }, 60_000)

  test(`${name} rejects a call that waits for an answer`, async () => {
    const context = await start()
    const { f, device, group, other } = context
    const { length } = f.hub.open.owners
    const opening = outcome(group.tunnel({ protocol: TUNNEL_PROTOCOL, memberDID: other.did }))
    await waitFor(() => expect(f.hub.open.owners.length).toBeGreaterThan(length))
    await actions[name]?.(context)
    expect(await opening).toBeInstanceOf(Error)
    await other.leave()
    await device.dispose()
    expect(f.leases()).toEqual([])
    expect(countOpen(f.hub.open)).toBe(0)
  }, 60_000)
}

test('an accept that never settles does not hold up the peer', async () => {
  const answer = Promise.withResolvers<boolean>()
  const accept = vi.fn(() => answer.promise)
  const { f, device, group, other } = await start({ accept })
  other.open(device.did)
  await waitFor(() => expect(accept).toHaveBeenCalledOnce())
  await other.leave()
  const disposed = vi.fn()
  const disposing = device.dispose().then(disposed)
  await waitFor(() => expect(countOpen(f.hub.open)).toBe(0))
  await expect(group.commitLedger({ tokens: [] })).rejects.toThrow()
  expect(disposed).not.toHaveBeenCalled()
  expect(f.leases()).toHaveLength(1)
  answer.resolve(false)
  await disposing
  expect(f.leases()).toEqual([])
}, 60_000)

test('a session goes on through a commit of the device', async () => {
  const { f, device, group, served, other } = await start()
  const transport = await other.open(device.did).transport
  await waitFor(() => expect(served).toHaveLength(1))
  await commitValue(f, group, 'during the session')
  await transport.write('still here')
  expect((await served[0]?.transport.read())?.value).toBe('still here')
  await other.leave()
}, 60_000)

test('a group that moves refuses new tunnels and keeps the open one', async () => {
  const { f, device, group, served, other } = await start()
  const transport = await other.open(device.did).transport
  await waitFor(() => expect(served).toHaveLength(1))
  const incoming = countOpen(f.hub.open)
  f.other.unreachable = true
  await group.commitLedger({
    tokens: [
      await signLedgerEntry({
        identity: f.identity,
        entry: {
          type: HUB_ENTRY_TYPE,
          groupID: group.id,
          subject: group.id,
          value: {
            hubURL: otherURL,
            hubStoreID: f.other.storeID,
            serverDID: f.other.serverDID,
          },
        },
      }),
    ],
  })
  await waitFor(() => expect(group.health().move).toMatchObject({ step: 'checking' }))
  await expect(
    group.tunnel({ protocol: TUNNEL_PROTOCOL, memberDID: other.did }),
  ).rejects.toMatchObject({ name: 'HubChangingError' })
  await waitFor(() => expect(countOpen(f.hub.open)).toBeLessThan(incoming))
  await transport.write('still here')
  expect((await served[0]?.transport.read())?.value).toBe('still here')
  const read = outcome(served[0]?.transport.read() ?? Promise.resolve())
  f.other.unreachable = false
  await device.networkChanged()
  expect(await read).toMatchObject({ name: 'TunnelClosedError', reason: 'hub' })
  await waitFor(() => expect(group.hubURL).toBe(otherURL))
  await other.leave()
}, 60_000)

test('refreshTunnels ends a session that is no longer allowed', async () => {
  let isAllowed = true
  const { device, served, other } = await start({ accept: async () => isAllowed })
  const transport = await other.open(device.did).transport
  await waitFor(() => expect(served).toHaveLength(1))
  await device.refreshTunnels()
  await transport.write('still here')
  isAllowed = false
  await device.refreshTunnels()
  await waitFor(() => expect(served[0]?.dispose).toHaveBeenCalledOnce())
  await expect(transport.read()).rejects.toMatchObject({ reason: 'peer' })
  await other.leave()
}, 60_000)

test('a group without a hub, a removed name and a bad setting are refused', async () => {
  const f = await setup({ tunnels: { [TUNNEL_PROTOCOL]: {} } })
  const { device } = await f.open()
  const group: DeviceGroup<Protocols> = await device.createGroup()
  await expect(
    group.tunnel({ protocol: TUNNEL_PROTOCOL, memberDID: device.did }),
  ).rejects.toMatchObject({ name: 'NoHubError' })
  await group.forget()
  await expect(
    group.tunnel({ protocol: TUNNEL_PROTOCOL, memberDID: device.did }),
  ).rejects.toMatchObject({ name: 'GroupForgottenError' })
  const refused: Promise<Device<Protocols>> = setup({ tunnels: { 'device/x': {} } }).then(
    async (other) => (await other.open()).device,
  )
  await expect(refused).rejects.toThrow('Reserved tunnel protocol')
}, 60_000)
