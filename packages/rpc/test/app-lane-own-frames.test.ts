import { setTimeout } from 'node:timers/promises'
import { encodeEventFrame } from '@kumiai/broadcast'
import { expect, test } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { makeMLSPeer } from './fixtures/peer.js'

test('the app-log drain never opens a frame the hub attributes to this member', async () => {
  const hub = new DurableFakeHub()
  const topicID = protocolTopic({
    secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
    epoch: 1,
    protocol: 'chat',
  })
  const aad = encodeAppAAD({ topicID, intent: 'log' })

  const bobSealed = await createFakeCrypto({ epoch: 1, localDID: 'bob' }).wrap({
    bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'mine' } }),
    aad,
  })
  await hub.publish({ senderDID: 'bob', topicID, payload: bobSealed, retain: 'log' })
  const carolSealed = await createFakeCrypto({ epoch: 1, localDID: 'carol' }).wrap({
    bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'from carol' } }),
    aad,
  })
  await hub.publish({ senderDID: 'carol', topicID, payload: carolSealed, retain: 'log' })

  const base = Object.freeze(createFakeCrypto({ epoch: 1, localDID: 'bob' }))
  const opened: Array<Uint8Array> = []
  const crypto: typeof base = {
    hubAnchor: () => base.hubAnchor(),
    hubEpochKey: () => base.hubEpochKey(),
    signRotation: (params) => base.signRotation(params),
    signHubProof: (params) => base.signHubProof(params),
    signHubDelegation: (params) => base.signHubDelegation(params),
    epoch: () => base.epoch(),
    exportSecret: (params) => base.exportSecret(params),
    wrap: (params) => base.wrap(params),
    unwrap: (params) => {
      opened.push(params.bytes)
      return base.unwrap(params)
    },
    frameAAD: (bytes) => base.frameAAD(bytes),
    frameEpoch: (bytes) => base.frameEpoch(bytes),
    sealEntries: (bytes) => base.sealEntries(bytes),
    openEntries: (bytes) => base.openEntries(bytes),
    setEpoch: (epoch) => base.setEpoch(epoch),
    saveState: () => base.saveState(),
    forceUnnamedSender: () => base.forceUnnamedSender(),
  }
  const seen: Array<unknown> = []
  const bob = makeMLSPeer({
    hub,
    localDID: 'bob',
    recoverySecret: new Uint8Array(32).fill(0x77),
    options: {
      epoch: 1,
      crypto,
      handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
    },
  })
  await setTimeout(0)

  expect(seen).toEqual([{ text: 'from carol' }])
  expect(opened).toEqual([carolSealed])

  await bob.peer.dispose()
  const restarted = makeMLSPeer({
    hub,
    localDID: 'bob',
    recoverySecret: new Uint8Array(32).fill(0x77),
    options: {
      restartOf: bob,
      handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
    },
  })
  await setTimeout(0)
  expect(seen).toEqual([{ text: 'from carol' }])
  expect(opened).toEqual([carolSealed])

  await restarted.peer.dispose()
})
