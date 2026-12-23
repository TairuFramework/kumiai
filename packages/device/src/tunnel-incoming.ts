import { readTunnelEpoch, type TunnelEpoch, TunnelEpochChangedError } from '@kumiai/mls'
import { type Deferred, defer, getBackoffDelay, raceSignal, sleep } from '@sozai/async'

import type { IncomingOpening } from './tunnel-acceptor.js'
import { type TunnelContext, takeResult } from './tunnel-context.js'
import { INCOMING_BACKOFF } from './tunnel-limits.js'
import type { TunnelTopic } from './tunnel-topic.js'

export type TunnelIncoming = { listen(): void; close(): void }
export type CreateTunnelIncomingParams = {
  context: TunnelContext
  receive(opening: IncomingOpening): void
}

type IncomingTopic = { epoch: TunnelEpoch; topic: TunnelTopic; failed: Deferred<unknown> }

export function createTunnelIncoming({
  context,
  receive,
}: CreateTunnelIncomingParams): TunnelIncoming {
  let pass = new AbortController()
  let active: IncomingTopic | undefined
  let lastWarning: string | undefined

  const releaseActive = () => {
    const current = active
    active = undefined
    void current?.topic.release()
    current?.epoch.dispose()
  }
  const openIncoming = async (signal: AbortSignal): Promise<IncomingTopic> => {
    const epoch = await takeResult({
      work: context.readHandle((group) => readTunnelEpoch({ group })),
      signal,
      discard: (late) => late.dispose(),
    })
    let topic: TunnelTopic | undefined
    try {
      signal.throwIfAborted()
      if (epoch.incomingTopicID === active?.epoch.incomingTopicID) {
        epoch.dispose()
        return active
      }
      if (Number(epoch.epoch) !== context.groupEpoch()) throw new TunnelEpochChangedError()
      const failed = defer<unknown>()
      topic = context.openTopic({
        topicID: epoch.incomingTopicID,
        onMessage: ({ senderDID, payload }) => receive({ epoch, senderDID, payload }),
        onFailed: failed.resolve,
      })
      await raceSignal(topic.ready, signal)
      signal.throwIfAborted()
      releaseActive()
      active = { epoch, topic, failed }
      return active
    } catch (error) {
      void topic?.release()
      epoch.dispose()
      throw error
    }
  }
  const warn = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    if (message === lastWarning) return
    lastWarning = message
    context.logger?.warn('Incoming tunnels are unavailable and will be tried again', { error })
  }
  const run = async (signal: AbortSignal) => {
    for (let attempt = 1; ; attempt++) {
      try {
        const opened = await openIncoming(signal)
        attempt = 0
        const error = await raceSignal(opened.failed.promise, signal)
        if (active === opened) releaseActive()
        signal.throwIfAborted()
        warn(error)
      } catch (error) {
        if (signal.aborted) return
        warn(error)
      }
      await sleep(getBackoffDelay(INCOMING_BACKOFF, Math.max(1, attempt)), signal)
    }
  }

  return {
    listen: () => {
      pass.abort()
      pass = new AbortController()
      const { signal } = pass
      void run(signal).catch((error) => {
        if (!signal.aborted) warn(error)
      })
    },
    close: () => {
      pass.abort()
      releaseActive()
    },
  }
}
