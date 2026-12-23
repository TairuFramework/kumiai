import type { StoredMessage } from '@kumiai/hub-protocol'
import {
  readTunnelEpoch,
  readTunnelOpen,
  type TunnelOpenRequest,
  type TunnelRefusalReason,
} from '@kumiai/mls'

import { createTunnelSession, type DeviceTunnelSession } from '../../src/tunnel-session.js'
import type { TunnelTopic } from '../../src/tunnel-topic.js'
import type { TunnelWorld } from './tunnel-world.js'

export type ListenerRequest = {
  request: TunnelOpenRequest
  message: StoredMessage
  accept(): Promise<{ session: DeviceTunnelSession; answer: Uint8Array }>
  refuse(reason: TunnelRefusalReason): Promise<void>
}

type ListeningMember = Pick<ReturnType<TunnelWorld['at']>, 'context' | 'handle'> & { did: string }

export async function listenForTunnels(
  world: { at(index: number): ListeningMember },
  index: number,
) {
  const { context, handle, did } = world.at(index)
  const received: Array<ListenerRequest> = []
  const messages: Array<StoredMessage> = []
  const sessions: Array<DeviceTunnelSession> = []
  let topic: TunnelTopic | undefined
  const send = (topicID: string, payload: Uint8Array) =>
    context.hub().publish({ senderDID: did, topicID, payload })
  const listen = async () => {
    const epoch = await readTunnelEpoch({ group: handle() })
    topic = context.openTopic({
      topicID: epoch.incomingTopicID,
      onFailed: () => {},
      onMessage: (message) => {
        messages.push(message)
        void (async () => {
          const request = await readTunnelOpen({
            group: handle(),
            epoch,
            message: message.payload,
            senderDID: message.senderDID,
          })
          await request.verify()
          received.push({
            request,
            message,
            refuse: async (reason) => {
              await send(request.answerTopicID, await request.refuse(reason))
            },
            accept: async () => {
              const { message: answer, session: keys } = await request.accept()
              const session: DeviceTunnelSession = createTunnelSession({
                role: 'acceptor',
                keys,
                hub: context.hub(),
                localDID: did,
                runtime: context.runtime,
                isConnected: () => true,
                release: () => frames.release(),
                onConfirmed: () => void session.confirm().catch(() => {}),
              })
              const frames = context.openTopic({
                topicID: keys.receiveTopicID,
                onMessage: ({ payload }) => session.receive(payload),
                onFailed: () => {},
              })
              sessions.push(session)
              await frames.ready
              await send(request.answerTopicID, answer)
              return { session, answer }
            },
          })
        })().catch(() => {})
      },
    })
    await topic.ready
  }
  await listen()
  return {
    received,
    messages,
    sessions,
    send,
    close: async () => {
      await topic?.release()
      for (const session of sessions)
        session.close({ kind: 'error', error: new Error('done'), notify: false })
    },
    renew: async () => {
      await topic?.release()
      await listen()
    },
  }
}
export type TunnelListenerFixture = Awaited<ReturnType<typeof listenForTunnels>>
