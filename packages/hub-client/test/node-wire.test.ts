import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createSharedHub } from '@kumiai/hub-tunnel'
import { toB64 } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { createHubLike } from '../src/hub-like.js'

const P = 'P'.repeat(43)
const topicID = 'T'.repeat(43)
const transition = { rotation: 'AQI=', handover: 'Aw==', delegation: 'BA==' }
const decodedTransition = {
  rotation: new Uint8Array([1, 2]),
  handover: new Uint8Array([3]),
  delegation: new Uint8Array([4]),
}

test('nodes survive publication fetch receive and reconnect', async () => {
  const identity = randomIdentity()
  const peer = randomIdentity()
  const wires: Array<
    DirectTransports<AnyServerMessageOf<HubProtocol>, AnyClientMessageOf<HubProtocol>>
  > = []
  const tasks: Array<Promise<void>> = []
  const publications: Array<Record<string, unknown>> = []
  const fetches: Array<Record<string, unknown>> = []
  const acks: Array<string> = []
  let rateLimited = false
  let proofCalls = 0
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: identity.id,
    ackFlushMs: 1,
    ackFlushMax: 1,
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    backoffJitter: 0,
    createClient: () => {
      const wire = new DirectTransports<
        AnyServerMessageOf<HubProtocol>,
        AnyClientMessageOf<HubProtocol>
      >()
      wires.push(wire)
      const sequenceID = String(wires.length)
      const frame = {
        sequenceID,
        senderDID: 'did:key:sender',
        topicID,
        payload: 'BQ==',
        node: P,
        transition,
      }
      let channelID: string | undefined
      tasks.push(
        (async () => {
          for (;;) {
            const message = (await wire.server.read()).value
            if (message == null) return
            const payload = message.payload
            if (payload.typ === 'channel') {
              channelID = payload.rid
            } else if (payload.typ === 'send') {
              acks.push(...payload.val.ack)
            } else if (payload.typ === 'request') {
              const param: Record<string, unknown> = payload.prm ?? {}
              if (payload.prc === 'hub/v1/publish') publications.push(param)
              if (payload.prc === 'hub/v1/topic/fetch') fetches.push(param)
              const needsNode =
                payload.prc === 'hub/v1/publish' || payload.prc === 'hub/v1/topic/fetch'
              if (needsNode && param.node !== P) {
                await wire.server.write(
                  await peer.signToken({
                    payload: {
                      typ: 'error',
                      rid: payload.rid,
                      code: 'KM02',
                      msg: 'Caller node lost',
                      data: { reason: 'INVALID_STATEMENT' },
                    },
                  }),
                )
                continue
              }
              if (payload.prc === 'hub/v1/publish' && !rateLimited) {
                rateLimited = true
                await wire.server.write(
                  await peer.signToken({
                    payload: {
                      typ: 'error',
                      rid: payload.rid,
                      code: 'KM07',
                      msg: 'Retry publication',
                      data: { reason: 'RATE_LIMITED' },
                    },
                  }),
                )
                continue
              }
              const val =
                payload.prc === 'hub/v1/subscribe'
                  ? { subscribed: true, generation: '1' }
                  : payload.prc === 'hub/v1/publish'
                    ? { sequenceID }
                    : { messages: [frame], head: sequenceID, oldest: sequenceID, gap: false }
              await wire.server.write(
                await peer.signToken({ payload: { typ: 'result', rid: payload.rid, val } }),
              )
              if (payload.prc === 'hub/v1/publish' && channelID != null) {
                await wire.server.write(
                  await peer.signToken({
                    payload: {
                      typ: 'receive',
                      rid: channelID,
                      val: { ...frame, logPosition: '10' },
                    },
                  }),
                )
              }
            }
          }
        })().catch(() => {}),
      )
      return new Client<HubProtocol>({ identity, transport: wire.client })
    },
  })
  const shared = createSharedHub({ hub: adapter })
  const view = shared.createView()
  const subscription = view.receive({ subscriberDID: identity.id, topicID })
  const iterator = subscription[Symbol.asyncIterator]()
  try {
    await view.subscribe({ subscriberDID: identity.id, topicID })
    for (const connection of [1, 2]) {
      const next = iterator.next()
      await view.publish({
        senderDID: identity.id,
        topicID,
        payload: new Uint8Array([5]),
        node: P,
        transition: decodedTransition,
        proof: async () => toB64(new Uint8Array([++proofCalls])),
      })
      const publishRequest = publications.at(-1)
      expect(publishRequest?.node).toBe(P)
      expect(publishRequest?.rotation).toBe(transition.rotation)
      const received = (await next).value
      expect(received?.nodeID).toBe(P)
      expect(received?.transition).toEqual(decodedTransition)
      expect(received?.logPosition).toBe('10')
      await subscription.ack?.(String(connection))
      await expect.poll(() => acks.includes(String(connection))).toBe(true)
      const page = await view.fetchTopic({ subscriberDID: identity.id, topicID, node: P })
      const fetchRequest = fetches.at(-1)
      expect(fetchRequest?.node).toBe(P)
      expect(page.messages[0]).toMatchObject({
        nodeID: P,
        transition: decodedTransition,
        logPosition: String(connection),
      })
      if (connection === 1) {
        await wires[0]?.dispose()
        await expect.poll(() => wires.length).toBe(2)
        await adapter.retryNow()
      }
    }
    expect(proofCalls).toBe(3)
    expect(publications.map((param) => param.node)).toEqual([P, P, P])
    expect(publications.map((param) => param.proof)).toEqual(['AQ==', 'Ag==', 'Aw=='])
  } finally {
    subscription.return?.()
    shared.dispose()
    await adapter.dispose()
    for (const wire of wires) await wire.dispose()
    await Promise.all(tasks)
  }
})
