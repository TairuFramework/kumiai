import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { HUB_ENTRY_TYPE, signLedgerEntry } from '@kumiai/mls'
import { defineErrors } from '@sozai/error'
import { expect, test, vi } from 'vitest'

import type { Device, DeviceGroup } from '../src/device-types.js'
import {
  active,
  commitValue,
  countOpen,
  hubURL,
  otherURL,
  type Protocols,
  rejoinInvite,
  setup,
  waitFor,
} from './fixtures/hub.js'
import { outcome, startTunnelDevice, type TunnelDevice } from './fixtures/tunnel-device.js'
import { TUNNEL_PROTOCOL } from './fixtures/tunnel-keys.js'
import { type CommitFault, createUnconfirmedStorage } from './fixtures/unconfirmed-storage.js'

const StorageErrors = defineErrors('ST', { REPLY_LOST: 'outcomeUnknown' })

const actions: Record<string, (context: TunnelDevice) => Promise<unknown>> = {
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
const refusals: Record<string, object> = {
  forget: { reason: 'GROUP_FORGOTTEN' },
  dispose: { reason: 'DEVICE_DISPOSED' },
  failure: { message: 'runtime failed' },
  'hub change': { reason: 'HUB_CHANGING' },
  rejoin: { reason: 'GROUP_REJOINING' },
}

for (const name of names) {
  test(`${name} with an open session ends it, then gives up the hub`, async () => {
    const context = await startTunnelDevice()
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
      detail: expect.stringMatching(/^(stopped|hub|removed)$/),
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
    const context = await startTunnelDevice({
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
    const context = await startTunnelDevice()
    const { f, device, group, other } = context
    const { length } = f.hub.open.owners
    const opening = outcome(group.tunnel({ protocol: TUNNEL_PROTOCOL, memberDID: other.did }))
    await waitFor(() => expect(f.hub.open.owners.length).toBeGreaterThan(length))
    await actions[name]?.(context)
    expect([await opening]).toMatchObject([refusals[name]])
    await other.leave()
    await device.dispose()
    expect(f.leases()).toEqual([])
    expect(countOpen(f.hub.open)).toBe(0)
  }, 60_000)
}

test('an accept that never settles does not hold up the peer', async () => {
  const answer = Promise.withResolvers<boolean>()
  const accept = vi.fn(() => answer.promise)
  const { f, device, group, other } = await startTunnelDevice({ accept })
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
  const { f, device, group, served, other } = await startTunnelDevice()
  const transport = await other.open(device.did).transport
  await waitFor(() => expect(served).toHaveLength(1))
  await commitValue(f, group, 'during the session')
  await transport.write('still here')
  expect((await served[0]?.transport.read())?.value).toBe('still here')
  await other.leave()
}, 60_000)

test.each(['rolled back', 'applied', 'on the hub'] satisfies Array<CommitFault | 'on the hub'>)(
  'a commit that is finished later ends the sessions, when its reply was lost: %s',
  async (fault) => {
    const { storage, failCommit } = createUnconfirmedStorage(await createMemoryDeviceWorld().open())
    let isFailing = false
    const stateChanged = async () => {
      if (!isFailing || fault === 'on the hub') return
      isFailing = false
      failCommit(fault, StorageErrors.create('REPLY_LOST'))
    }
    const context = await startTunnelDevice({}, { storage, hooks: { stateChanged } })
    const { f, device, group, served, other } = context
    await other.open(device.did).transport
    await waitFor(() => expect(served).toHaveLength(1))
    const read = outcome(served[0]?.transport.read() ?? Promise.resolve())
    const { epoch } = await group.snapshot()
    isFailing = true
    f.hub.repliesLost = fault === 'on the hub'
    await outcome(commitValue(f, group, 'during the session'))
    f.hub.repliesLost = false
    await waitFor(async () => expect((await group.snapshot()).epoch).toBe(epoch + 1))
    expect(await read).toMatchObject({ reason: 'TUNNEL_PEER_REMOVED' })
    await active(group)
    await other.leave()
  },
  60_000,
)

test('a group that moves refuses new tunnels and keeps the open one', async () => {
  const { f, device, group, served, other } = await startTunnelDevice()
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
  expect(await read).toMatchObject({ name: 'TunnelClosedError', detail: 'hub' })
  await waitFor(() => expect(group.hubURL).toBe(otherURL))
  await other.leave()
}, 60_000)

test('refreshTunnels ends a session that is no longer allowed', async () => {
  let isAllowed = true
  const { device, served, other } = await startTunnelDevice({ accept: async () => isAllowed })
  const transport = await other.open(device.did).transport
  await waitFor(() => expect(served).toHaveLength(1))
  await device.refreshTunnels()
  await transport.write('still here')
  isAllowed = false
  await device.refreshTunnels()
  await waitFor(() => expect(served[0]?.dispose).toHaveBeenCalledOnce())
  await expect(transport.read()).rejects.toMatchObject({ detail: 'peer' })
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

test('no selected tunnel server makes no subscription, including after refresh and reconnect', async () => {
  const serve = vi.fn(() => ({ dispose: async () => {} }))
  const f = await setup({
    tunnels: { selected: {}, excluded: { serve } },
    servicesFor: () => ({ tunnels: ['selected'] }),
  })
  const { device } = await f.open()
  const group = await device.createGroup({ hub: hubURL, anchored: false })
  await active(group)
  const count = countOpen(f.hub.open)
  const plain = await setup()
  const { device: other } = await plain.open()
  const otherGroup = await other.createGroup({ hub: hubURL, anchored: false })
  await active(otherGroup)
  expect(count).toBe(countOpen(plain.hub.open))
  await device.refreshTunnels()
  await device.networkChanged()
  expect(countOpen(f.hub.open)).toBe(count)
  expect(serve).not.toHaveBeenCalled()
})

test('incoming excluded tunnels are unsupported while another selected server listens', async () => {
  let selected = false
  const options = {
    tunnels: { other: { serve: () => ({ dispose: async () => {} }) } },
    servicesFor: () => ({ tunnels: selected ? ['other'] : [TUNNEL_PROTOCOL, 'other'] }),
  }
  const context = await startTunnelDevice({}, options)
  const { f, device, group, serve, other } = context
  selected = true
  f.observed.fail(new Error('restart selection'))
  await waitFor(() => expect(device.failedGroups()).toHaveLength(1))
  await device.retryHubs()
  await active(group)
  await expect(other.open(device.did).transport).rejects.toMatchObject({
    reason: 'TUNNEL_UNSUPPORTED',
  })
  expect(serve).not.toHaveBeenCalled()
  await other.leave()
})
