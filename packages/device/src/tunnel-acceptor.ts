import {
  type LeafChanges,
  readTunnelOpen,
  type TunnelEpoch,
  type TunnelOpenRequest,
  type TunnelRefusalReason,
} from '@kumiai/mls'
import { raceSignal } from '@sozai/async'
import { toB64U } from '@sozai/codec'

import type { DeviceGroup, DeviceProtocols } from './device-types.js'
import { TunnelClosedError } from './errors.js'
import { type AcceptedTunnel, acceptTunnel } from './tunnel-acceptance.js'
import { createTunnelAccess, tunnelUseKey } from './tunnel-access.js'
import { createTunnelAnswer, createTunnelOpenings, type KnownOpening } from './tunnel-answers.js'
import type { TunnelContext, TunnelEnd, TunnelEntry } from './tunnel-context.js'
import { createKeyedTunnelSlots, MEMBER_SESSIONS } from './tunnel-limits.js'
import type { TunnelDefinitions } from './tunnel-types.js'

export type IncomingOpening = { epoch: TunnelEpoch; senderDID: string; payload: Uint8Array }
export type TunnelAcceptor = {
  receive(opening: IncomingOpening): void
  entries(): Array<TunnelEntry>
  epochChanged(changes: LeafChanges | null): void
  end(end: TunnelEnd): void
  refresh(): Promise<void>
  drained(): Promise<void>
}
export type CreateTunnelAcceptorParams<Protocols extends DeviceProtocols> = {
  context: TunnelContext
  definitions: TunnelDefinitions<Protocols>
  group(): DeviceGroup<Protocols>
  added?(): void
}

export function createTunnelAcceptor<Protocols extends DeviceProtocols>({
  context,
  definitions,
  group,
  added,
}: CreateTunnelAcceptorParams<Protocols>): TunnelAcceptor {
  const access = createTunnelAccess({ context, definitions, group })
  const openings = createTunnelOpenings(context)
  const sessions = createKeyedTunnelSlots(MEMBER_SESSIONS)
  const living = new Map<string, AcceptedTunnel>()
  const entries = new Map<AcceptedTunnel, bigint>()
  const stopping = new AbortController()
  let pass = new AbortController()
  let refreshing: Promise<void> = Promise.resolve()
  let refreshPass = new AbortController()

  const read = ({ epoch, payload, senderDID }: IncomingOpening): Promise<TunnelOpenRequest> =>
    context.readHandle((handle) =>
      readTunnelOpen({ group: handle, epoch, message: payload, senderDID }),
    )
  const answerFor = (request: TunnelOpenRequest, payload: Uint8Array) =>
    createTunnelAnswer({ context, payload, topicID: request.answerTopicID })
  const takeSession = (key: string, epoch: bigint) => {
    const place = sessions.tryTake(key)
    if (place != null) return place
    const waiting = [...entries].find(
      ([entry, opened]) => opened < epoch && entry.isWaiting() && tunnelUseKey(entry.use) === key,
    )
    waiting?.[0].giveUpPlace()
    return sessions.tryTake(key)
  }
  type RefuseParams = {
    request: TunnelOpenRequest
    known: KnownOpening
    reason: TunnelRefusalReason
    signal: AbortSignal
  }
  const refuse = async ({ request, known, reason, signal }: RefuseParams) => {
    const payload = await request.refuse(reason)
    signal.throwIfAborted()
    const answer = answerFor(request, payload)
    openings.answer({ opening: known, answer })
    await raceSignal(answer.send(), signal)
  }

  type StartParams = { request: TunnelOpenRequest; known: KnownOpening; opening: IncomingOpening }
  const start = ({ request, known, opening }: StartParams) => {
    const { protocol, peer } = request
    const definition = Object.hasOwn(definitions, protocol) ? definitions[protocol] : undefined
    const { serve } = definition ?? {}
    const { signal } = pass
    const { epoch } = opening.epoch
    if (serve == null || access.isRefused({ memberDID: peer.did, protocol })) {
      const reason = serve == null ? 'unsupported' : 'refused'
      void refuse({ request, known, reason, signal })
        .catch((error) => context.logger?.debug('A tunnel refusal was not sent', { error }))
        .finally(() => request.dispose())
      return
    }
    const entry = acceptTunnel({
      context,
      access,
      request,
      idleTimeoutMs: definition?.idleTimeoutMs,
      takeSession: () => takeSession(tunnelUseKey({ memberDID: peer.did, protocol }), epoch),
      createAnswer: (payload) => answerFor(request, payload),
      serve: (transport) =>
        serve.call(definition, {
          group: group(),
          memberDID: peer.did,
          transport: transport as never,
        }),
      refuse: async (reason, isUsed) => {
        if (!isUsed) return await refuse({ request, known, reason, signal })
        const again = await read(opening)
        try {
          await again.verify()
          await refuse({ request: again, known, reason, signal })
        } finally {
          again.dispose()
        }
      },
      ended: () => living.delete(known.digest),
    })
    living.set(known.digest, entry)
    entries.set(entry, epoch)
    void entry.finished.then(() => entries.delete(entry))
    added?.()
  }

  const check = async (opening: IncomingOpening, signal: AbortSignal) => {
    const request = await read(opening)
    let isStarted = false
    try {
      if (signal.aborted) return
      const known = { memberDID: request.peer.did, digest: toB64U(request.openDigest) }
      const attempt = living.get(known.digest)
      if (attempt != null) {
        attempt.repeatAnswer()
        return
      }
      if (openings.has(known)) {
        openings.repeat(known)
        return
      }
      if (!context.slots.openings.tryTake(known.memberDID)) return
      openings.remember(known)
      try {
        await request.verify()
      } catch (error) {
        if (!signal.aborted) openings.forget(known)
        throw error
      }
      if (signal.aborted) return
      isStarted = true
      start({ request, known, opening })
    } finally {
      if (!isStarted) request.dispose()
    }
  }

  const refreshRound = async (signal: AbortSignal) => {
    const round = access.startRound()
    const served = new Map<string, Array<AcceptedTunnel>>()
    for (const entry of entries.keys()) {
      if (!entry.isServed()) continue
      const key = tunnelUseKey(entry.use)
      served.set(key, [...(served.get(key) ?? []), entry])
    }
    await Promise.all(
      [...served.values()].map(async (tunnels) => {
        const [first] = tunnels
        if (first == null) return
        const decision = await access.askAgain(first.use, signal)
        if (access.round() !== round) return
        await Promise.all(
          tunnels.map(async (entry) => {
            if (decision.result === 'accepted') return
            entry.end({ error: new TunnelClosedError('refused'), notify: true })
            await entry.session()?.closed
          }),
        )
      }),
    )
  }

  return {
    entries: () => [...entries.keys()],
    receive: (opening) => {
      if (stopping.signal.aborted) return
      const releaseSender = context.slots.senders.tryTake(opening.senderDID)
      const release = releaseSender == null ? null : context.slots.incoming.tryTake()
      if (releaseSender == null || release == null) {
        releaseSender?.()
        return
      }
      void check(opening, pass.signal)
        .catch((error) => context.logger?.debug('A tunnel opening was dropped', { error }))
        .finally(() => {
          release()
          releaseSender()
        })
    },
    epochChanged: (changes) => {
      pass.abort()
      pass = new AbortController()
      openings.clear()
      for (const entry of [...entries.keys()]) entry.epochChanged(changes)
    },
    end: (end) => {
      stopping.abort(end.error)
      pass.abort()
      access.end()
      openings.clear()
      for (const entry of [...entries.keys()]) entry.end(end)
    },
    refresh: async () => {
      if (stopping.signal.aborted) return
      refreshPass.abort()
      refreshPass = new AbortController()
      const signal = AbortSignal.any([stopping.signal, refreshPass.signal])
      refreshing = refreshRound(signal).catch((error) => {
        if (!signal.aborted) throw error
      })
      for (;;) {
        const latest = refreshing
        await latest
        if (latest === refreshing) return
      }
    },
    drained: async () => {
      await access.drained()
      while (entries.size > 0) await Promise.all([...entries.keys()].map((entry) => entry.finished))
      await access.drained()
    },
  }
}
