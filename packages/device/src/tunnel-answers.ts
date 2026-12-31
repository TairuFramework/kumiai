import { publishTunnelMessage, type TunnelContext } from './tunnel-context.js'
import { ANSWER_REPEAT_MS, REFUSAL_LIFETIME_MS, REMEMBERED_OPENINGS } from './tunnel-limits.js'

export type TunnelAnswer = {
  send(): Promise<void>
  repeat(): void
}
export type CreateTunnelAnswerParams = {
  context: TunnelContext
  topicID: string
  payload: Uint8Array
}

export function createTunnelAnswer({
  context,
  topicID,
  payload,
}: CreateTunnelAnswerParams): TunnelAnswer {
  let isSending = false
  let sentAt = Number.NEGATIVE_INFINITY
  const send = async () => {
    isSending = true
    sentAt = context.runtime.monotonicNow()
    try {
      await publishTunnelMessage({ context, topicID, payload })
    } finally {
      isSending = false
    }
  }
  return {
    send,
    repeat: () => {
      if (isSending || context.runtime.monotonicNow() - sentAt < ANSWER_REPEAT_MS) return
      if (!context.slots.repeats.tryTake()) return
      void send().catch((error) => {
        context.logger?.debug('A tunnel answer was not sent again', { error })
      })
    },
  }
}

export type KnownOpening = { memberDID: string; digest: string }
export type AnswerOpeningParams = {
  opening: KnownOpening
  answer?: TunnelAnswer
  lifetimeMs?: number
}
export type TunnelOpenings = {
  has(opening: KnownOpening): boolean
  repeat(opening: KnownOpening): void
  remember(opening: KnownOpening): void
  forget(opening: KnownOpening): void
  answer(params: AnswerOpeningParams): void
  clear(): void
}

type Remembered = { answer?: TunnelAnswer; until: number }

export function createTunnelOpenings(context: TunnelContext): TunnelOpenings {
  const now = () => context.runtime.monotonicNow()
  const members = new Map<string, Map<string, Remembered>>()
  const find = ({ memberDID, digest }: KnownOpening) => members.get(memberDID)?.get(digest)
  return {
    has: (opening) => find(opening) != null,
    repeat: (opening) => {
      const known = find(opening)
      if (known?.answer == null) return
      if (now() >= known.until) known.answer = undefined
      else known.answer.repeat()
    },
    remember: ({ memberDID, digest }) => {
      const known = members.get(memberDID) ?? new Map<string, Remembered>()
      members.set(memberDID, known)
      known.set(digest, { until: 0 })
      const [oldest] = known.keys()
      if (known.size > REMEMBERED_OPENINGS && oldest != null) known.delete(oldest)
    },
    forget: ({ memberDID, digest }) => {
      const known = members.get(memberDID)
      known?.delete(digest)
      if (known?.size === 0) members.delete(memberDID)
    },
    answer: ({ opening, answer, lifetimeMs = REFUSAL_LIFETIME_MS }) => {
      const known = find(opening)
      if (known == null) return
      known.answer = answer
      known.until = now() + lifetimeMs
    },
    clear: () => members.clear(),
  }
}
