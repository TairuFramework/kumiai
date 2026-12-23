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
}

export function createTunnelAcceptor<Protocols extends DeviceProtocols>({
  context,
  definitions,
  group,
}: CreateTunnelAcceptorParams<Protocols>): TunnelAcceptor {
  const access = createTunnelAccess({ context, definitions, group })
  const openings = createTunnelOpenings(context)
  const sessions = createKeyedTunnelSlots(MEMBER_SESSIONS)
  const living = new Map<string, AcceptedTunnel>()
  const entries = new Set<AcceptedTunnel>()
  const stopping = new AbortController()
  let pass = new AbortController()
  let refreshing: Promise<void> = Promise.resolve()
  let refreshPass = new AbortController()

  const read = ({ epoch, payload, senderDID }: IncomingOpening): Promise<TunnelOpenRequest> =>
    context.readHandle((handle) =>
      readTunnelOpen({ group: handle, epoch, message: payload, senderDID }),
    )
  const answerFor = (request: TunnelOpenRequest, payload: Uint8Array) =>
    createTunnelAnswer({
      context,
      payload,
      topicID: request.answerTopicID,
      mayRepeat: () => openings.mayRepeat(request.peer.did),
    })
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
    openings.answer(known, answer)
    await raceSignal(answer.send(), signal)
  }

  const start = (request: TunnelOpenRequest, known: KnownOpening, opening: IncomingOpening) => {
    const { protocol, peer } = request
    const definition = Object.hasOwn(definitions, protocol) ? definitions[protocol] : undefined
    const { serve } = definition ?? {}
    const { signal } = pass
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
      takeSession: () => sessions.tryTake(tunnelUseKey({ memberDID: peer.did, protocol })),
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
    entries.add(entry)
    void entry.finished.then(() => entries.delete(entry))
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
      if (!openings.mayOpen(known.memberDID)) return
      openings.remember(known)
      try {
        await request.verify()
      } catch (error) {
        if (!signal.aborted) openings.forget(known)
        throw error
      }
      if (signal.aborted) return
      isStarted = true
      start(request, known, opening)
    } finally {
      if (!isStarted) request.dispose()
    }
  }

  const refreshRound = async (signal: AbortSignal) => {
    const round = access.startRound()
    const served = new Map<string, Array<AcceptedTunnel>>()
    for (const entry of entries) {
      if (!entry.isServed()) continue
      const key = tunnelUseKey(entry.use)
      served.set(key, [...(served.get(key) ?? []), entry])
    }
    await Promise.all(
      [...served.values()].map(async (tunnels) => {
        const [first] = tunnels
        if (first == null) return
        const decision = await access.ask(first.use, signal)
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
    entries: () => [...entries],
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
      for (const entry of [...entries]) entry.epochChanged(changes)
    },
    end: (end) => {
      stopping.abort(end.error)
      pass.abort()
      openings.clear()
      for (const entry of [...entries]) entry.end(end)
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
      while (entries.size > 0) await Promise.all([...entries].map((entry) => entry.finished))
      await access.drained()
    },
  }
}
