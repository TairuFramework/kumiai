import type { TransportType } from '@enkaku/transport'
import type { TunnelOpenRequest, TunnelRefusalReason, TunnelSession } from '@kumiai/mls'
import { raceSignal } from '@sozai/async'

import { TunnelClosedError } from './errors.js'
import type { TunnelAccess, TunnelDecision, TunnelUse } from './tunnel-access.js'
import type { TunnelAnswer } from './tunnel-answers.js'
import {
  assertTunnelPeer,
  endsPeer,
  openReadyTopic,
  type TunnelContext,
  type TunnelEnd,
  type TunnelEntry,
  takeResult,
} from './tunnel-context.js'
import { CONFIRM_TIMEOUT_MS, type ReleaseSlot } from './tunnel-limits.js'
import { serveTunnel } from './tunnel-serving.js'
import { createTunnelSession, type DeviceTunnelSession } from './tunnel-session.js'
import { isFinalHubError, type TunnelTopic } from './tunnel-topic.js'
import type { TunnelServer } from './tunnel-types.js'

export type AcceptedTunnel = TunnelEntry & {
  use: TunnelUse
  isServed(): boolean
  isWaiting(): boolean
  giveUpPlace(): void
  repeatAnswer(): void
}
export type AcceptTunnelParams = {
  context: TunnelContext
  access: TunnelAccess
  request: TunnelOpenRequest
  idleTimeoutMs?: number
  takeSession(): ReleaseSlot | null
  createAnswer(payload: Uint8Array): TunnelAnswer
  refuse(reason: TunnelRefusalReason, isUsed: boolean): Promise<void>
  serve(transport: TransportType<unknown, unknown>): TunnelServer
  ended(): void
}

type Timer = ReturnType<typeof setTimeout>

export function acceptTunnel(params: AcceptTunnelParams): AcceptedTunnel {
  const { context, access, request } = params
  const use = { memberDID: request.peer.did, protocol: request.protocol }
  const attempt = new AbortController()
  const { signal } = attempt
  let state: 'opening' | 'accepted' | 'served' = 'opening'
  let session: DeviceTunnelSession | undefined
  let answer: TunnelAnswer | undefined
  let timer: Timer | undefined
  let serving: Promise<void> | undefined
  let release: ReleaseSlot | null = null

  const end = ({ error, notify }: TunnelEnd) => {
    if (!signal.aborted) {
      clearTimeout(timer)
      params.ended()
      answer = undefined
      attempt.abort(error)
    }
    session?.close({ kind: 'error', error, notify })
  }

  const serve = async (opened: DeviceTunnelSession, decision: TunnelDecision) => {
    await raceSignal(assertTunnelPeer(context, opened.peer), signal)
    const latest = await access.renew({ use, decision, signal })
    signal.throwIfAborted()
    if (latest.result !== 'accepted') throw new TunnelClosedError('refused')
    state = 'served'
    await serveTunnel({ session: opened, signal, logger: context.logger, serve: params.serve })
  }

  type HandOverParams = { keys: TunnelSession; message: Uint8Array; decision: TunnelDecision }
  const handOver = async ({ keys, message, decision }: HandOverParams) => {
    let topic: TunnelTopic | undefined
    const opened = createTunnelSession({
      role: 'acceptor',
      keys,
      hub: context.hub(),
      localDID: context.localDID,
      runtime: context.runtime,
      logger: context.logger,
      idleTimeoutMs: params.idleTimeoutMs,
      isConnected: context.isConnected,
      release: async () => {
        await topic?.release()
      },
      onConfirmed: () => {
        clearTimeout(timer)
        serving = serve(opened, latest)
        serving.catch((error) => end({ error, notify: true }))
      },
    })
    session = opened
    let latest = decision
    void opened.ended.then((kind) => {
      if (kind === 'error' || state === 'opening') {
        end({ error: new TunnelClosedError('ended'), notify: false })
        return
      }
      params.ended()
      answer = undefined
    })
    signal.throwIfAborted()
    timer = setTimeout(
      () => end({ error: new TunnelClosedError('hub'), notify: false }),
      CONFIRM_TIMEOUT_MS,
    )
    await openReadyTopic({
      context,
      signal,
      topicID: keys.receiveTopicID,
      opened: (next) => {
        topic = next
      },
      onMessage: ({ payload }) => opened.receive(payload),
      onFailed: (error) => end({ error, notify: true }),
    })
    latest = await access.renew({ use, decision: latest, signal })
    signal.throwIfAborted()
    if (latest.result !== 'accepted') {
      await params.refuse(latest.result, true)
      throw new TunnelClosedError('refused')
    }
    state = 'accepted'
    clearTimeout(timer)
    timer = setTimeout(
      () => end({ error: new TunnelClosedError('peer'), notify: true }),
      CONFIRM_TIMEOUT_MS,
    )
    answer = params.createAnswer(message)
    try {
      await raceSignal(answer.send(), signal)
    } catch (error) {
      if (signal.aborted || isFinalHubError(error)) throw error
      context.logger?.debug('A tunnel answer was not sent', { error })
    }
  }

  const run = async () => {
    const decision = await access.renew({ use, signal, decision: await access.ask(use, signal) })
    signal.throwIfAborted()
    if (decision.result !== 'accepted') {
      await params.refuse(decision.result, false)
      return
    }
    release = params.takeSession()
    if (release == null) {
      await params.refuse('busy', false)
      return
    }
    const { message, session: keys } = await takeResult({
      work: request.accept(),
      signal,
      discard: (late) => late.session.dispose(),
    })
    await handOver({ keys, message, decision })
    await session?.ended
    await serving?.catch(() => {})
    await session?.closed
  }
  const releasePlace = () => {
    release?.()
    release = null
  }
  const finished = run()
    .catch((error) => {
      if (!signal.aborted) context.logger?.debug('A tunnel was not accepted', { error })
      end({ error, notify: false })
    })
    .then(async () => {
      await serving?.catch(() => {})
      end({ error: new TunnelClosedError('ended'), notify: false })
      request.dispose()
      await session?.closed
      releasePlace()
    })

  return {
    use,
    finished,
    session: () => session,
    isServed: () => state === 'served',
    isWaiting: () => release != null && serving == null,
    giveUpPlace: () => {
      end({ error: new TunnelClosedError('peer'), notify: true })
      releasePlace()
    },
    repeatAnswer: () => answer?.repeat(),
    end,
    epochChanged: (changes) => {
      if (state === 'opening' || endsPeer(changes, request.peer))
        end({ error: new TunnelClosedError('removed'), notify: false })
    },
  }
}
