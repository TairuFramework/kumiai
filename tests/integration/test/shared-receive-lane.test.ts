import {
  createHubTunnelTransport,
  createSharedHub,
  type HubBaseSubscribeParams,
  type HubFrameMessageBody,
} from '@kumiai/hub-tunnel'
import { commitInvite } from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { expect, test, vi } from 'vitest'

import {
  buildLedgerCommit,
  createEntryBodies,
  createFoundingGroup,
  joinFromWelcome,
  makeMember,
  mintInvite,
} from './app-lane-e2e.js'
import { fixtureTopic } from './fixture-topic.js'
import { deviceIdentity } from './fixtures/device.js'
import { createWireHub } from './log-hub-over-wire.js'

async function within<T>(operation: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not complete`)), 3000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function message(text: string): HubFrameMessageBody {
  return { header: {}, payload: { typ: 'request', text } }
}

test('one host connection keeps peers and directed tunnels live across rotation and teardown', async () => {
  const wire = createWireHub({ authorize: () => true })
  const bodies = createEntryBodies()
  const aliceID = await deviceIdentity()
  const bobID = await deviceIdentity()
  const aliceSlot = createLedgerEntrySlot()
  const bobSlot = createLedgerEntrySlot()
  for (const slot of [aliceSlot, bobSlot]) {
    slot.install(async (ids) =>
      ids.map((id) => {
        const body = bodies.get(id)
        if (body == null) throw new Error(`Missing entry ${id}`)
        return body
      }),
    )
  }
  const group = await createFoundingGroup({
    creator: aliceID,
    groupID: 'shared-host-receive',
    entrySlot: aliceSlot,
  })
  const material = await mintInvite({
    admin: group,
    adminIdentity: aliceID,
    invitee: bobID,
    bodies,
  })
  const added = await commitInvite({
    identity: aliceID,
    now: Date.now,
    group,
    keyPackage: material.bundle.publicPackage,
    invite: material.invite,
  })
  const joined = await joinFromWelcome({
    identity: bobID,
    invite: material.invite,
    welcome: added.welcomeMessage,
    bundle: material.bundle,
    entrySlot: bobSlot,
  })
  const aliceWire = wire.connect(aliceID)
  const bobWire = wire.connect(bobID)
  const aliceShared = createSharedHub({ hub: aliceWire, inboxCapacity: 4 })
  const bobShared = createSharedHub({ hub: bobWire, inboxCapacity: 4 })
  const aliceHub = { ...aliceWire, ...aliceShared.createView() }
  const bobHub = { ...bobWire, ...bobShared.createView() }
  const host = {
    ...wire,
    connect: (identity: typeof aliceID) => (identity.id === aliceID.id ? aliceHub : bobHub),
  }
  const received: Array<unknown> = []
  const alice = makeMember({
    hub: host,
    identity: aliceID,
    group: added.newGroup,
    entrySlot: aliceSlot,
  })
  const bob = makeMember({
    hub: host,
    identity: bobID,
    group: joined,
    entrySlot: bobSlot,
    handlers: {
      'chat/changed': ({ data }: { data: unknown }) => received.push(data),
      'chat/double': ({ param }: { param: { n: number } }) => ({ n: param.n * 2 }),
    },
  })
  await Promise.all([alice.peer.resync(), bob.peer.resync()])
  const requestTopic = fixtureTopic('shared-tunnel-request')
  const replyTopic = fixtureTopic('shared-tunnel-reply')
  const aliceTunnel = createHubTunnelTransport<HubFrameMessageBody, HubFrameMessageBody>({
    hub: aliceShared.hub,
    localDID: aliceID.id,
    sessionID: 'shared-host',
    sendTopicID: requestTopic,
    receiveTopicID: replyTopic,
  })
  const bobTunnel = createHubTunnelTransport<HubFrameMessageBody, HubFrameMessageBody>({
    hub: bobShared.hub,
    localDID: bobID.id,
    sessionID: 'shared-host',
    sendTopicID: replyTopic,
    receiveTopicID: requestTopic,
  })
  try {
    await Promise.all([
      aliceShared.hub.subscribe({ subscriberDID: aliceID.id, topicID: replyTopic }),
      bobShared.hub.subscribe({ subscriberDID: bobID.id, topicID: requestTopic }),
    ])
    await aliceTunnel.write(message('request before rotation'))
    expect((await within(bobTunnel.read(), 'directed request')).value).toEqual(
      message('request before rotation'),
    )
    await bobTunnel.write(message('reply before rotation'))
    expect((await within(aliceTunnel.read(), 'directed reply')).value).toEqual(
      message('reply before rotation'),
    )

    for (let index = 0; index < 12; index++) {
      const request = message(`burst request ${index}`)
      await aliceTunnel.write(request)
      expect((await within(bobTunnel.read(), 'burst request')).value).toEqual(request)
      const reply = message(`burst reply ${index}`)
      await bobTunnel.write(reply)
      expect((await within(aliceTunnel.read(), 'burst reply')).value).toEqual(reply)
    }
    await alice.peer.protocol('chat').dispatch('chat/changed', { data: { before: true } })
    await vi.waitFor(() => expect(received).toEqual([{ before: true }]), { timeout: 2000 })
    received.length = 0
    await within(
      alice.peer.commit({
        build: buildLedgerCommit({
          member: alice,
          identity: aliceID,
          subject: bobID.id,
          value: 'member',
        }),
      }),
      'rotation',
    )
    await vi.waitFor(() => expect(bob.handle().epoch).toBe(alice.handle().epoch), { timeout: 2000 })
    await alice.peer.protocol('chat').dispatch('chat/changed', { data: { rotated: true } })
    await vi.waitFor(() => expect(received).toEqual([{ rotated: true }]), { timeout: 2000 })
    const directed = await alice.peer.protocol('chat').to(bobID.id)
    expect(await directed.request('chat/double', { param: { n: 21 } })).toEqual({ n: 42 })

    await aliceTunnel.write(message('request after rotation'))
    expect((await within(bobTunnel.read(), 'directed request')).value).toEqual(
      message('request after rotation'),
    )
    await bobTunnel.write(message('reply after rotation'))
    expect((await within(aliceTunnel.read(), 'directed reply')).value).toEqual(
      message('reply after rotation'),
    )
    aliceTunnel.dispose()
    bobTunnel.dispose()
    await alice.peer.protocol('chat').dispatch('chat/changed', { data: { closed: true } })
    await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 2000 })
  } finally {
    aliceTunnel.dispose()
    bobTunnel.dispose()
    await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
    aliceShared.dispose()
    bobShared.dispose()
    await wire.dispose()
  }
})

test('traffic for a disposed peer stays durable without ending a surviving tunnel', async () => {
  const wire = createWireHub({ authorize: () => true })
  const aliceID = await deviceIdentity()
  const bobID = await deviceIdentity()
  const aliceWire = wire.connect(aliceID)
  const bobWire = wire.connect(bobID)
  const receive = vi.spyOn(aliceWire, 'receive')
  const unsubscribe = vi.spyOn(aliceWire, 'unsubscribe')
  const shared = createSharedHub({ hub: aliceWire, inboxCapacity: 4 })
  const view = shared.createView()
  const peerTopics = new Set<string>()
  const peerHub = {
    ...aliceWire,
    ...view,
    subscribe: async (params: HubBaseSubscribeParams) => {
      await view.subscribe(params)
      peerTopics.add(params.topicID)
    },
  }
  const entrySlot = createLedgerEntrySlot()
  const group = await createFoundingGroup({
    creator: aliceID,
    groupID: 'disposed-peer-tunnel',
    entrySlot,
  })
  const alice = makeMember({
    hub: { ...wire, connect: () => peerHub },
    identity: aliceID,
    group,
    entrySlot,
  })
  const requestTopic = fixtureTopic('disposed-peer-request')
  const replyTopic = fixtureTopic('disposed-peer-reply')
  const aliceTunnel = createHubTunnelTransport<HubFrameMessageBody, HubFrameMessageBody>({
    hub: shared.hub,
    localDID: aliceID.id,
    sessionID: 'disposed-peer',
    sendTopicID: requestTopic,
    receiveTopicID: replyTopic,
  })
  const bobTunnel = createHubTunnelTransport<HubFrameMessageBody, HubFrameMessageBody>({
    hub: bobWire,
    localDID: bobID.id,
    sessionID: 'disposed-peer',
    sendTopicID: replyTopic,
    receiveTopicID: requestTopic,
  })
  try {
    await alice.peer.resync()
    await Promise.all([
      shared.hub.subscribe({ subscriberDID: aliceID.id, topicID: replyTopic }),
      bobWire.subscribe({ subscriberDID: bobID.id, topicID: requestTopic }),
    ])
    await alice.peer.dispose()
    await alice.peer.drained()
    expect(peerTopics.size).toBeGreaterThan(0)
    expect(unsubscribe).not.toHaveBeenCalled()

    const abandoned: Array<string> = []
    for (const topicID of peerTopics) {
      for (let index = 0; index < 6; index++) {
        const result = await bobWire.publish({
          senderDID: bobID.id,
          topicID,
          payload: new Uint8Array([index]),
        })
        abandoned.push(result.sequenceID)
      }
    }
    await aliceTunnel.write(message('request after peer disposal'))
    expect((await within(bobTunnel.read(), 'surviving request')).value).toEqual(
      message('request after peer disposal'),
    )
    await bobTunnel.write(message('reply after peer disposal'))
    expect((await within(aliceTunnel.read(), 'surviving reply')).value).toEqual(
      message('reply after peer disposal'),
    )
    expect(receive).toHaveBeenCalledTimes(1)

    aliceTunnel.dispose()
    bobTunnel.dispose()
    const reopened = aliceWire.receive({ subscriberDID: aliceID.id })
    const iterator = reopened[Symbol.asyncIterator]()
    const replayed: Array<string> = []
    try {
      while (replayed.length < abandoned.length) {
        const next = await within(iterator.next(), 'abandoned peer backlog')
        expect(next.done).toBe(false)
        if (next.value != null && abandoned.includes(next.value.sequenceID)) {
          replayed.push(next.value.sequenceID)
        }
      }
      expect(replayed).toEqual(abandoned)
    } finally {
      reopened.return?.()
    }
  } finally {
    aliceTunnel.dispose()
    bobTunnel.dispose()
    await alice.peer.dispose()
    shared.dispose()
    await wire.dispose()
  }
})
