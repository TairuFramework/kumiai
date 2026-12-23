import type { StoredMessage } from '@kumiai/hub-protocol'
import type { LogHub } from '@kumiai/hub-tunnel'
import { checkTunnelPeer, type GroupHandle, type LeafChanges, type TunnelPeer } from '@kumiai/mls'
import { getBackoffDelay, raceSignal, sleep } from '@sozai/async'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import { TunnelClosedError } from './errors.js'
import { type DeviceTunnelSlots, PUBLISH_BACKOFF } from './tunnel-limits.js'
import type { DeviceTunnelSession } from './tunnel-session.js'
import {
  isFinalHubError,
  openTunnelTopic,
  publishToTopic,
  type TunnelTopic,
} from './tunnel-topic.js'

export type OpenContextTopicParams = {
  topicID: string
  onMessage(message: StoredMessage): void
  onFailed(error: unknown): void
}
export type TunnelContext = {
  localDID: string
  runtime: Runtime
  logger?: Logger
  slots: DeviceTunnelSlots
  hub(): LogHub
  isConnected(): boolean
  groupEpoch(): number | null
  readHandle<T>(fn: (group: GroupHandle) => Promise<T>): Promise<T>
  openTopic(params: OpenContextTopicParams): TunnelTopic
}
export type TunnelEnd = { error: unknown; notify: boolean }
export type TunnelEntry = {
  session(): DeviceTunnelSession | undefined
  epochChanged(changes: LeafChanges | null): void
  end(end: TunnelEnd): void
  finished: Promise<void>
}

export type CreateTopicOpenerParams = {
  hub(): LogHub
  localDID: string
  logger?: Logger
}
export type TunnelTopicOpener = {
  open(params: OpenContextTopicParams): TunnelTopic
  released(): Promise<void>
}

export function createTunnelTopicOpener(params: CreateTopicOpenerParams): TunnelTopicOpener {
  const releasing = new Set<Promise<void>>()
  return {
    open: (input) => {
      const topic = openTunnelTopic({
        ...input,
        hub: params.hub(),
        localDID: params.localDID,
        logger: params.logger,
      })
      return {
        ready: topic.ready,
        release: () => {
          const release = topic.release()
          releasing.add(release)
          void release.then(() => releasing.delete(release))
          return release
        },
      }
    },
    released: async () => {
      while (releasing.size > 0) await Promise.all(releasing)
    },
  }
}

export type TakeResultParams<T> = {
  work: Promise<T>
  signal: AbortSignal
  discard(value: T): void
}

export function takeResult<T>({ work, signal, discard }: TakeResultParams<T>): Promise<T> {
  const pending = work.then((value) => {
    if (signal.aborted) {
      discard(value)
      throw signal.reason
    }
    return value
  })
  return raceSignal(pending, signal)
}

export type OpenReadyTopicParams = OpenContextTopicParams & {
  context: TunnelContext
  signal: AbortSignal
  opened(topic: TunnelTopic): void
  retried?(error: unknown): void
}

export async function openReadyTopic({
  context,
  signal,
  opened,
  retried,
  ...params
}: OpenReadyTopicParams): Promise<TunnelTopic> {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted()
    const topic = context.openTopic(params)
    opened(topic)
    try {
      await raceSignal(topic.ready, signal)
      return topic
    } catch (error) {
      void topic.release()
      if (signal.aborted || isFinalHubError(error)) throw error
      retried?.(error)
      await sleep(getBackoffDelay(PUBLISH_BACKOFF, attempt), signal)
    }
  }
}

export type PublishTunnelMessageParams = {
  context: TunnelContext
  topicID: string
  payload: Uint8Array
}

export async function publishTunnelMessage({
  context,
  topicID,
  payload,
}: PublishTunnelMessageParams): Promise<void> {
  await publishToTopic(context.hub(), { senderDID: context.localDID, topicID, payload })
}

export async function assertTunnelPeer(context: TunnelContext, peer: TunnelPeer): Promise<void> {
  let status: Awaited<ReturnType<typeof checkTunnelPeer>>
  try {
    status = await context.readHandle((group) => checkTunnelPeer({ group, peer }))
  } catch (cause) {
    throw new TunnelClosedError('lapsed', { cause })
  }
  if (status !== 'current') throw new TunnelClosedError(status === 'gone' ? 'removed' : 'lapsed')
}

export function endsPeer(changes: LeafChanges | null, peer: TunnelPeer): boolean {
  return (
    changes == null ||
    [changes.removed, changes.rejoined, changes.rekeyed].some((leaves) =>
      leaves.includes(peer.leafIndex),
    )
  )
}
