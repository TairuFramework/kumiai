import { expect, test } from 'vitest'

import { active, countOpen, otherURL, waitFor } from './fixtures/hub.js'
import { outcome, startTunnelDevice, type TunnelDevice } from './fixtures/tunnel-device.js'
import { TUNNEL_PROTOCOL } from './fixtures/tunnel-keys.js'

type Side = 'device' | 'other'
type HeldRequest = { kind: Request['kind']; did: string; topicID: string }
type Request = { kind: 'subscribe' | 'publish'; side: Side; at: number }

const incoming: Record<string, Request> = {
  'frame topic': { kind: 'subscribe', side: 'device', at: 1 },
  answer: { kind: 'publish', side: 'device', at: 1 },
  'first frame of the other side': { kind: 'publish', side: 'other', at: 2 },
  'own first frame': { kind: 'publish', side: 'device', at: 2 },
}
const outgoing: Record<string, Request> = {
  'answer topic': { kind: 'subscribe', side: 'device', at: 1 },
  opening: { kind: 'publish', side: 'device', at: 1 },
  answer: { kind: 'publish', side: 'other', at: 1 },
  'frame topic': { kind: 'subscribe', side: 'device', at: 2 },
  'first frame': { kind: 'publish', side: 'device', at: 2 },
}
const actions: Record<string, (context: TunnelDevice) => Promise<unknown>> = {
  dispose: ({ device }) => device.dispose(),
  forget: ({ group }) => group.forget(),
  'hub change': ({ group }) => group.setHub({ hub: otherURL }),
  removal: ({ group, other }) => group.remove(other.did),
}

function holdRequest({ f, device, other }: TunnelDevice, wanted: Request) {
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const owners: Array<AbortSignal | undefined> = []
  const tunnelTopics = new Set<string>()
  let isHeld = false
  const seen = new Set<string>()
  const hold = async ({ kind, did, topicID }: HeldRequest) => {
    const side = did === device.did ? 'device' : did === other.did ? 'other' : undefined
    if (kind !== wanted.kind || side !== wanted.side || seen.has(topicID)) return
    if (seen.add(topicID).size !== wanted.at) return
    isHeld = true
    entered.resolve()
    await gate.promise
  }
  f.hub.beforeSubscribe = async ({ subscriberDID, topicID, ownerSignal }) => {
    tunnelTopics.add(topicID)
    if (subscriberDID === device.did && !isHeld) owners.push(ownerSignal)
    await hold({ kind: 'subscribe', did: subscriberDID, topicID })
  }
  f.hub.beforeLive = async ({ senderDID, topicID }) => {
    if (senderDID === other.did || tunnelTopics.has(topicID))
      await hold({ kind: 'publish', did: senderDID, topicID })
  }
  return {
    entered: entered.promise,
    release: () => {
      f.hub.beforeSubscribe = async () => {}
      gate.resolve()
    },
    expectReleased: () =>
      waitFor(() => expect(owners.every((signal) => signal?.aborted === true)).toBe(true)),
  }
}

async function act(context: TunnelDevice, name: string, release: () => void) {
  const { f } = context
  const acting = actions[name]?.(context)
  if (name === 'removal') await acting
  else await waitFor(() => expect(f.observed.stops).not.toHaveLength(0))
  release()
  await acting
}

async function expectClosed({ f, device, other }: TunnelDevice) {
  await other.leave()
  await device.dispose()
  expect(f.leases()).toEqual([])
  expect(countOpen(f.hub.open)).toBe(0)
  expect(countOpen(f.other.open)).toBe(0)
}

for (const name of Object.keys(actions)) {
  for (const [step, request] of Object.entries(incoming))
    test(`${name} at the step "${step}" ends an incoming tunnel`, async () => {
      const context = await startTunnelDevice()
      const { device, served, serve, other } = context
      const held = holdRequest(context, request)
      other.open(device.did)
      await held.entered
      await act(context, name, held.release)
      await held.expectReleased()
      const isServed = step === 'own first frame'
      expect(serve).toHaveBeenCalledTimes(isServed ? 1 : 0)
      if (isServed) await waitFor(() => expect(served[0]?.dispose).toHaveBeenCalledOnce())
      if (name === 'removal') await active(context.group)
      await expectClosed(context)
    }, 60_000)

  for (const [step, request] of Object.entries(outgoing))
    test(`${name} at the step "${step}" rejects an outgoing tunnel`, async () => {
      const context = await startTunnelDevice()
      const { group, other } = context
      const held = holdRequest(context, request)
      const listener = await other.listen()
      const isReached = step !== 'answer topic' && step !== 'opening'
      const opening = outcome(group.tunnel({ protocol: TUNNEL_PROTOCOL, memberDID: other.did }))
      if (isReached) {
        await waitFor(() => expect(listener.received).toHaveLength(1))
        void listener.received[0]?.accept().catch(() => {})
      }
      await held.entered
      await act(context, name, held.release)
      expect(await opening).toBeInstanceOf(Error)
      await held.expectReleased()
      await listener.close()
      await expectClosed(context)
    }, 60_000)
}
