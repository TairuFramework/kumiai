import { sealWakeHint, type WakeRegistry, type WakeSender } from '@kumiai/hub-protocol'
import { fromB64U } from '@sozai/codec'

export type WakeDispatcherParams = {
  registry: WakeRegistry
  sender: WakeSender
  debounceMs?: number
  onError?: (params: { did: string; error: unknown }) => void
}

export type WakeNotifyParams = {
  did: string
  topicID: string
  sequenceID: string
}

export type WakeDispatcher = {
  notify(params: WakeNotifyParams): void
  online(did: string): void
  dispose(): Promise<void>
}

type Pending = {
  timer: ReturnType<typeof setTimeout>
  latest: { topicID: string; sequenceID: string } | null
  count: number
}

const DEFAULT_DEBOUNCE_MS = 10_000

export function createWakeDispatcher(params: WakeDispatcherParams): WakeDispatcher {
  const debounceMs = params.debounceMs ?? DEFAULT_DEBOUNCE_MS
  const pending = new Map<string, Pending>()
  const inFlight = new Set<Promise<void>>()
  let disposed = false

  function report(did: string, error: unknown): void {
    try {
      params.onError?.({ did, error })
    } catch {}
  }

  type SendParams = {
    did: string
    topicID: string
    sequenceID: string
    count: number
  }

  function send({ did, topicID, sequenceID, count }: SendParams): void {
    const task = (async () => {
      try {
        const registration = await params.registry.get(did)
        if (registration == null) return
        const body = sealWakeHint({
          hint: { topicID, sequenceID, count },
          recipient: {
            publicKey: fromB64U(registration.publicKey),
            authSecret: fromB64U(registration.authSecret),
          },
        })
        const verdict = await params.sender.send({ registration, body })
        switch (verdict) {
          case 'delivered':
            break
          case 'gone':
            if (!disposed) await params.registry.delete(did)
            break
          case 'retry':
            report(did, new Error('Wake send failed transiently'))
            break
          default:
            verdict satisfies never
        }
      } catch (error) {
        report(did, error)
      }
    })()
    inFlight.add(task)
    void task.finally(() => inFlight.delete(task))
  }

  function openWindow(did: string): Pending {
    const entry: Pending = {
      timer: setTimeout(() => {
        const current = pending.get(did)
        pending.delete(did)
        if (current?.latest == null) return
        send({
          did,
          topicID: current.latest.topicID,
          sequenceID: current.latest.sequenceID,
          count: current.count,
        })
        pending.set(did, openWindow(did))
      }, debounceMs),
      latest: null,
      count: 0,
    }
    entry.timer.unref?.()
    return entry
  }

  return {
    notify({ did, topicID, sequenceID }: WakeNotifyParams): void {
      if (disposed) return
      const entry = pending.get(did)
      if (entry == null) {
        pending.set(did, openWindow(did))
        send({ did, topicID, sequenceID, count: 1 })
        return
      }
      entry.latest = { topicID, sequenceID }
      entry.count += 1
    },
    online(did: string): void {
      const entry = pending.get(did)
      if (entry == null) return
      clearTimeout(entry.timer)
      pending.delete(did)
    },
    async dispose(): Promise<void> {
      disposed = true
      for (const entry of pending.values()) clearTimeout(entry.timer)
      pending.clear()
      await Promise.all(inFlight)
    },
  }
}
