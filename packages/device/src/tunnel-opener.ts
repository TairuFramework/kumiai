import type { TransportType } from '@enkaku/transport'
import {
  type LeafChanges,
  openTunnel,
  readTunnelEpoch,
  TunnelDisposedError,
  TunnelEpochChangedError,
  TunnelMessageError,
  type TunnelOpening,
  type TunnelPeer,
  type TunnelSession,
} from '@kumiai/mls'
import { defer, onAbort, raceSignal, sleep } from '@sozai/async'

import {
  TunnelClosedError,
  TunnelMemberError,
  TunnelRefusedError,
  TunnelTimeoutError,
} from './errors.js'
import {
  assertTunnelPeer,
  endsPeer,
  openReadyTopic,
  publishTunnelMessage,
  type TunnelContext,
  type TunnelEnd,
  type TunnelEntry,
  takeResult,
} from './tunnel-context.js'
import {
  ANSWER_TIMEOUT_MS,
  OPENING_REPEAT_MS,
  OPENING_TIMEOUT_MS,
  RETRY_PAUSE_MS,
  WAITING_ANSWERS,
} from './tunnel-limits.js'
import { createTunnelSession, type DeviceTunnelSession } from './tunnel-session.js'
import { isFinalHubError, type TunnelTopic } from './tunnel-topic.js'

export type OpenTunnelAttemptParams = {
  context: TunnelContext
  memberDID: string
  protocol: string
  idleTimeoutMs?: number
  signal?: AbortSignal
  caughtUp: Promise<void>
}
export type TunnelOpenAttempt = TunnelEntry & {
  transport: Promise<TransportType<unknown, unknown>>
}

type OpeningRound = { opening: TunnelOpening; epoch: number }
type AcceptedOpening = { keys: TunnelSession; answerTopic: TunnelTopic }
type Timer = ReturnType<typeof setTimeout>

export function openTunnelAttempt({
  context,
  memberDID,
  protocol,
  idleTimeoutMs,
  signal: userSignal,
  caughtUp,
}: OpenTunnelAttemptParams): TunnelOpenAttempt {
  const attempt = new AbortController()
  const { signal } = attempt
  const finished = defer<void>()
  let round: AbortController | undefined
  let peer: TunnelPeer | undefined
  let session: DeviceTunnelSession | undefined
  let answerTimer: Timer | undefined
  let lastError: unknown

  const end = ({ error, notify }: TunnelEnd) => {
    attempt.abort(error)
    session?.close({ kind: 'error', error, notify })
  }
  const timeOut = () =>
    end({ error: new TunnelTimeoutError(memberDID, { cause: lastError }), notify: true })
  const stopUserSignal = onAbort(userSignal, () => end({ error: userSignal?.reason, notify: true }))

  const createOpening = () =>
    context.readHandle(async (group): Promise<OpeningRound> => {
      const epoch = await readTunnelEpoch({ group })
      try {
        const opening = await openTunnel({ group, epoch, peerDID: memberDID, protocol })
        return { opening, epoch: Number(epoch.epoch) }
      } catch (error) {
        if (error instanceof TunnelMessageError && error.detail === 'recipient')
          throw new TunnelMemberError(memberDID, { cause: error })
        throw error
      } finally {
        epoch.dispose()
      }
    })

  const exchange = async (
    opening: TunnelOpening,
    roundSignal: AbortSignal,
  ): Promise<AcceptedOpening> => {
    const accepted = defer<TunnelSession>()
    const answers: Array<Uint8Array> = []
    let answerTopic: TunnelTopic | undefined
    let keys: TunnelSession | undefined
    let reading = false
    let publishing = false
    let repeat: ReturnType<typeof setInterval> | undefined
    const readAnswers = async () => {
      if (reading) return
      reading = true
      while (keys == null && !roundSignal.aborted) {
        const message = answers.shift()
        if (message == null) break
        try {
          const answer = await opening.readAnswer(message)
          if (answer.kind === 'refuse') {
            if (!roundSignal.aborted)
              end({ error: new TunnelRefusedError(answer.reason), notify: false })
          } else if (roundSignal.aborted) answer.session.dispose()
          else {
            round = undefined
            keys = answer.session
            accepted.resolve(keys)
          }
        } catch (error) {
          if (error instanceof TunnelDisposedError) break
          context.logger?.debug('A tunnel answer was dropped', { error })
        }
      }
      reading = false
    }
    const publish = async () => {
      if (publishing || roundSignal.aborted) return
      publishing = true
      try {
        await publishTunnelMessage({
          context,
          topicID: opening.topicID,
          payload: opening.message,
        })
        if (keys == null && !roundSignal.aborted)
          answerTimer ??= setTimeout(timeOut, ANSWER_TIMEOUT_MS)
      } catch (error) {
        lastError = error
        if (isFinalHubError(error) && !roundSignal.aborted) end({ error, notify: false })
      } finally {
        publishing = false
      }
    }
    try {
      await openReadyTopic({
        context,
        signal: roundSignal,
        topicID: opening.answerTopicID,
        opened: (topic) => {
          answerTopic = topic
        },
        retried: (error) => {
          lastError = error
        },
        onMessage: ({ payload }) => {
          if (answers.length >= WAITING_ANSWERS) return
          answers.push(payload)
          void readAnswers()
        },
        onFailed: (error) => end({ error, notify: false }),
      })
      void publish()
      repeat = setInterval(publish, OPENING_REPEAT_MS)
      const result = await raceSignal(accepted.promise, roundSignal)
      clearTimeout(answerTimer)
      if (answerTopic == null) throw new Error('Missing answer topic')
      return { keys: result, answerTopic }
    } catch (error) {
      keys?.dispose()
      void answerTopic?.release()
      throw error
    } finally {
      clearInterval(repeat)
      opening.dispose()
    }
  }

  const shakeHands = async (): Promise<AcceptedOpening> => {
    for (;;) {
      signal.throwIfAborted()
      const current = new AbortController()
      round = current
      peer = undefined
      const roundSignal = AbortSignal.any([signal, current.signal])
      try {
        const { opening, epoch } = await takeResult({
          work: createOpening(),
          signal: roundSignal,
          discard: (late) => late.opening.dispose(),
        })
        if (epoch !== context.groupEpoch()) {
          opening.dispose()
          throw new TunnelEpochChangedError()
        }
        peer = opening.peer
        return await exchange(opening, roundSignal)
      } catch (error) {
        signal.throwIfAborted()
        if (current.signal.aborted) continue
        if (!(error instanceof TunnelEpochChangedError)) throw error
        lastError = error
        await sleep(RETRY_PAUSE_MS, roundSignal).catch(() => {})
      }
    }
  }

  const connect = async ({ keys, answerTopic }: AcceptedOpening) => {
    let topic: TunnelTopic | undefined
    const opened = createTunnelSession({
      role: 'opener',
      keys,
      hub: context.hub(),
      localDID: context.localDID,
      runtime: context.runtime,
      logger: context.logger,
      idleTimeoutMs,
      isConnected: context.isConnected,
      release: async () => {
        await topic?.release()
      },
    })
    session = opened
    try {
      signal.throwIfAborted()
      await raceSignal(assertTunnelPeer(context, keys.peer), signal)
      await openReadyTopic({
        context,
        signal,
        topicID: keys.receiveTopicID,
        opened: (next) => {
          topic = next
        },
        retried: (error) => {
          lastError = error
        },
        onMessage: ({ payload }) => opened.receive(payload),
        onFailed: (error) => end({ error, notify: false }),
      })
    } finally {
      void answerTopic.release()
    }
    await raceSignal(opened.confirm(), signal)
    return opened.transport
  }

  const run = async (): Promise<TransportType<unknown, unknown>> => {
    const release = await context.slots.outgoing.take(signal)
    const timer = setTimeout(timeOut, OPENING_TIMEOUT_MS)
    try {
      await raceSignal(caughtUp, signal)
      return await connect(await shakeHands())
    } finally {
      clearTimeout(timer)
      clearTimeout(answerTimer)
      release()
    }
  }
  const transport = run()
  void transport
    .catch((error) => end({ error, notify: !(error instanceof TunnelClosedError) }))
    .then(() => session?.closed)
    .then(() => {
      stopUserSignal()
      attempt.abort()
      finished.resolve()
    })

  return {
    transport,
    finished: finished.promise,
    session: () => session,
    end,
    epochChanged: (changes: LeafChanges | null) => {
      const affected = peer != null && endsPeer(changes, peer)
      if (affected) end({ error: new TunnelClosedError('removed'), notify: false })
      else round?.abort()
    },
  }
}
