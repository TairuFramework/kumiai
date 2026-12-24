import type { TransportType } from '@enkaku/transport'
import {
  openTunnel,
  readTunnelEpoch,
  type TunnelRefusalReason,
  type TunnelSession,
} from '@kumiai/mls'
import { expect, vi } from 'vitest'

import type { DeviceGroup, DeviceProtocols } from '../../src/device-types.js'
import { createTunnelAcceptor } from '../../src/tunnel-acceptor.js'
import { openTunnelAttempt } from '../../src/tunnel-opener.js'
import { createTunnelSession, type DeviceTunnelSession } from '../../src/tunnel-session.js'
import type { TunnelTopic } from '../../src/tunnel-topic.js'
import type { TunnelDefinitions, TunnelServer } from '../../src/tunnel-types.js'
import { TUNNEL_PROTOCOL } from './tunnel-keys.js'
import { createTunnelWorld, type TunnelWorld } from './tunnel-world.js'
import { turns, until } from './turns.js'

export const HOST_GROUP = { id: 'tunnels' } as DeviceGroup<DeviceProtocols>
export type ServedTunnel = {
  memberDID: string
  transport: TransportType<unknown, unknown>
  dispose: ReturnType<typeof vi.fn<() => Promise<void>>>
}
type ServeTunnelParams = {
  group: DeviceGroup<DeviceProtocols>
  memberDID: string
  transport: TransportType<unknown, unknown>
}
export type KnockAnswer = { reason: TunnelRefusalReason } | { keys: TunnelSession }

export async function createTunnelHost(
  world: TunnelWorld,
  definitions: TunnelDefinitions<DeviceProtocols>,
) {
  const host = world.at(0)
  const acceptor = createTunnelAcceptor({
    context: host.context,
    definitions,
    group: () => HOST_GROUP,
  })
  let topic: TunnelTopic | undefined
  const listen = async () => {
    const previous = topic
    const epoch = await readTunnelEpoch({ group: host.handle() })
    topic = host.context.openTopic({
      topicID: epoch.incomingTopicID,
      onFailed: () => {},
      onMessage: ({ senderDID, payload }) => acceptor.receive({ epoch, senderDID, payload }),
    })
    await topic.ready
    await previous?.release()
  }
  await listen()
  host.listeners.add(acceptor)
  return { acceptor, listen, release: () => topic?.release() }
}

export function createServedTunnels() {
  const served: Array<ServedTunnel> = []
  const serve = vi.fn<(params: ServeTunnelParams) => TunnelServer>(({ memberDID, transport }) => {
    const dispose = vi.fn(async () => {
      await transport.dispose()
    })
    served.push({ memberDID, transport, dispose })
    return { dispose }
  })
  return { served, serve }
}

export async function setupTunnelHost(
  definitions: TunnelDefinitions<DeviceProtocols>,
  options: { size?: number } = {},
) {
  const world = await createTunnelWorld(options)
  const host = await createTunnelHost(world, definitions)
  const { did } = world.at(0)
  const attempts: Array<ReturnType<typeof openTunnelAttempt>> = []
  const sessions: Array<DeviceTunnelSession> = []
  const knock = async (index: number, protocol: string = TUNNEL_PROTOCOL) => {
    const { context, handle, did: senderDID } = world.at(index)
    const epoch = await readTunnelEpoch({ group: handle() })
    const opening = await openTunnel({ group: handle(), epoch, peerDID: did, protocol })
    const answers: Array<KnockAnswer> = []
    const messages: Array<Uint8Array> = []
    const topic = context.openTopic({
      topicID: opening.answerTopicID,
      onFailed: () => {},
      onMessage: ({ payload }) => {
        messages.push(payload)
        void opening.readAnswer(payload).then(
          (answer) =>
            answers.push(
              answer.kind === 'accept' ? { keys: answer.session } : { reason: answer.reason },
            ),
          () => {},
        )
      },
    })
    await topic.ready
    const send = () =>
      context.hub().publish({ senderDID, topicID: opening.topicID, payload: opening.message })
    const connect = async (): Promise<DeviceTunnelSession> => {
      const [answer] = answers
      if (answer == null || !('keys' in answer)) throw new Error('Missing keys')
      const session = createTunnelSession({
        role: 'opener',
        keys: answer.keys,
        hub: context.hub(),
        localDID: senderDID,
        runtime: context.runtime,
        isConnected: () => true,
        release: () => frames.release(),
      })
      sessions.push(session)
      const frames = context.openTopic({
        topicID: answer.keys.receiveTopicID,
        onFailed: () => {},
        onMessage: ({ payload }) => session.receive(payload),
      })
      await frames.ready
      await session.confirm()
      return session
    }
    await send()
    return { answers, messages, send, connect, release: () => topic.release() }
  }
  const open = (index: number, protocol: string = TUNNEL_PROTOCOL) => {
    const { context, listeners } = world.at(index)
    const attempt = openTunnelAttempt({
      context,
      memberDID: did,
      protocol,
      caughtUp: Promise.resolve(),
    })
    listeners.add(attempt)
    attempts.push(attempt)
    void attempt.transport.catch(() => {})
    return attempt
  }
  const settled = async () => {
    await until(() => {
      const place = world.at(0).slots.incoming.tryTake()
      place?.()
      return place != null && world.at(0).slots.senders.size() === 0
    })
    await turns(3)
  }
  return {
    ...host,
    world,
    did,
    knock,
    open,
    settled,
    stop: async () => {
      const error = new Error('stopped')
      host.acceptor.end({ error, notify: false })
      for (const attempt of attempts) attempt.end({ error, notify: false })
      for (const session of sessions) session.close({ kind: 'error', error, notify: false })
      await host.acceptor.drained()
      await Promise.all(attempts.map((attempt) => attempt.finished))
      await host.release()
      await turns(5)
      expect(world.hub.topics(did)).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
      expect(world.at(0).slots.senders.size()).toBe(0)
      const free: Array<() => void> = []
      for (let index = 0; index < 64; index++) {
        const place = world.at(0).slots.accepts.tryTake()
        if (place == null) throw new Error('An access call was not given back')
        free.push(place)
      }
      for (const release of free) release()
    },
  }
}
export type TunnelHostFixture = Awaited<ReturnType<typeof setupTunnelHost>>
