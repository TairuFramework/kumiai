import { getReporter } from '@sozai/log'
import type { Scheduler } from '@sozai/runtime'

import type { SendAdmission } from './crypto.js'
import {
  AppEntryTooLargeError,
  AppOutboxFullError,
  PeerDisposedError,
  PeerRemovedError,
  SendNotAdmissibleError,
} from './errors.js'

const report = getReporter(['kumiai', 'rpc'], '@kumiai/rpc')

export const MAX_APP_ENTRY_BYTES = 524_288

export type AppOutboxEntry = {
  seq: number
  protocol: string
  prc: string
  data: Uint8Array
  lastAttempt: { epoch: number; floor: string | null; attempts: number } | null
}

export type CommitCursor = {
  source: string
  position: string | null
  epoch: number
  stranded?: true
  unproven?: true
  authority?: { audience: string; chainID: string; nodeID: string }
}

export type AppOutbox = {
  getCommitCursor(): Promise<CommitCursor | null>
  putCommitCursor(cursor: CommitCursor | null): Promise<void>
  put(entry: AppOutboxEntry): Promise<void>
  list(): Promise<Array<AppOutboxEntry>>
  remove(seq: number): Promise<void>
  clear(): Promise<void>
}

export type AppOutboxAcceptanceParams = {
  outbox: AppOutbox
  limit: number
  admission: () => SendAdmission
  scheduler: Scheduler
}

export type AppOutboxAcceptance = {
  ready: () => Promise<void>
  accept: (input: Pick<AppOutboxEntry, 'protocol' | 'prc' | 'data'>) => Promise<void>
  entries: () => Array<AppOutboxEntry>
  lowestUnresolvedSeq: () => number | null
  replace: (entry: AppOutboxEntry) => void
  remove: (seq: number) => void
  clear: () => void
  stop: () => void
  close: () => void
}

export function createAppOutboxAcceptance(params: AppOutboxAcceptanceParams): AppOutboxAcceptance {
  const accepted = new Map<number, AppOutboxEntry>()
  const reservations = new Set<number>()
  let nextSeq = 0
  let listed = false
  let reported = false
  let waiting = 0
  let closed = false
  let stopped = false
  let resolveReady: () => void = () => {}
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve
  })

  const retry = params.scheduler.alarm(
    () => {
      void load()
    },
    { name: 'app-outbox-load', keepAlive: true },
  )
  const load = async (): Promise<void> => {
    try {
      const entries = await params.outbox.list()
      if (closed) return
      for (const entry of entries) {
        accepted.set(entry.seq, entry)
        nextSeq = Math.max(nextSeq, entry.seq + 1)
      }
      listed = true
      resolveReady()
    } catch (error) {
      if (closed) return
      retry.set(1000)
      if (!reported) {
        reported = true
        report(
          'The stored outgoing messages cannot be read. Sending waits until a retry works.',
          error,
        )
      }
    }
  }
  void load()

  const accept = async (
    input: Pick<AppOutboxEntry, 'protocol' | 'prc' | 'data'>,
  ): Promise<void> => {
    if (!listed || waiting > 0) {
      waiting++
      try {
        await ready
      } finally {
        waiting--
      }
    }
    if (closed) throw new PeerDisposedError('App outbox acceptance is closed')
    if (stopped) throw new PeerRemovedError('App outbox sender was removed')
    const admission = params.admission()
    if (!admission.admissible) throw new SendNotAdmissibleError(admission.reason)
    if (input.data.byteLength > MAX_APP_ENTRY_BYTES) {
      throw new AppEntryTooLargeError('App entry exceeds the plaintext bound')
    }
    if (accepted.size + reservations.size >= params.limit) {
      throw new AppOutboxFullError('App outbox is full')
    }
    const seq = nextSeq++
    const entry: AppOutboxEntry = { ...input, data: input.data.slice(), seq, lastAttempt: null }
    reservations.add(seq)
    try {
      await params.outbox.put(entry)
      accepted.set(seq, entry)
    } finally {
      reservations.delete(seq)
    }
  }

  return {
    ready: () => ready,
    accept,
    entries: (): Array<AppOutboxEntry> => [...accepted.values()].sort((a, b) => a.seq - b.seq),
    lowestUnresolvedSeq: (): number | null => {
      const first = reservations.values().next()
      return first.done ? null : first.value
    },
    replace: (entry: AppOutboxEntry): void => {
      accepted.set(entry.seq, entry)
    },
    remove: (seq: number): void => {
      accepted.delete(seq)
    },
    clear: (): void => {
      accepted.clear()
    },
    stop: (): void => {
      stopped = true
    },
    close: (): void => {
      closed = true
      retry.clear()
      resolveReady()
    },
  }
}
