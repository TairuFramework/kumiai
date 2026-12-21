import { sealWakeHint, type WakeRegistry, type WakeSender } from '@kumiai/hub-protocol'
import { fromB64U } from '@sozai/codec'

export type WakeDispatcherParams = {
  canWake: (params: WakeNotifyParams) => boolean | Promise<boolean>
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

type TopicWake = { sequenceID: string; order: number; count: number }
type WakeWindow = { timer: ReturnType<typeof setTimeout>; topics: Map<string, TopicWake> }
type DeviceState = { cancelled: boolean; tasks: number; window: WakeWindow | null }

const DEFAULT_DEBOUNCE_MS = 10_000
const MAX_WINDOW_TOPICS = 16

export function createWakeDispatcher(params: WakeDispatcherParams): WakeDispatcher {
  const debounceMs = params.debounceMs ?? DEFAULT_DEBOUNCE_MS
  const states = new Map<string, DeviceState>()
  const inFlight = new Set<Promise<void>>()
  let disposed = false
  let nextOrder = 0

  function report(did: string, error: unknown): void {
    try {
      params.onError?.({ did, error })
    } catch {}
  }

  function clean(did: string, state: DeviceState): void {
    if (state.window === null && state.tasks === 0 && states.get(did) === state) states.delete(did)
  }

  function track({
    did,
    state,
    run,
  }: {
    did: string
    state: DeviceState
    run: () => Promise<void>
  }): void {
    state.tasks++
    const task = run()
      .catch((error) => report(did, error))
      .finally(() => {
        state.tasks--
        inFlight.delete(task)
        clean(did, state)
      })
    inFlight.add(task)
  }

  async function check(frame: WakeNotifyParams): Promise<boolean> {
    try {
      return await params.canWake(frame)
    } catch (error) {
      report(frame.did, error)
      return false
    }
  }

  async function send({
    frame,
    state,
    count,
  }: {
    frame: WakeNotifyParams
    state: DeviceState
    count: number
  }): Promise<void> {
    const { did, topicID, sequenceID } = frame
    const registration = await params.registry.get(did)
    if (registration == null) return
    const body = sealWakeHint({
      hint: { topicID, sequenceID, count },
      recipient: {
        publicKey: fromB64U(registration.publicKey),
        authSecret: fromB64U(registration.authSecret),
      },
    })
    if (disposed || state.cancelled) return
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
  }

  function openWindow(did: string, state: DeviceState): WakeWindow {
    const window: WakeWindow = {
      timer: setTimeout(() => {
        if (window.topics.size === 0) {
          state.window = null
          clean(did, state)
          return
        }
        state.window = openWindow(did, state)
        track({
          did,
          state,
          run: async () => {
            const passing = await Promise.all(
              Array.from(window.topics, async ([topicID, topic]) =>
                (await check({ did, topicID, sequenceID: topic.sequenceID }))
                  ? { topicID, ...topic }
                  : null,
              ),
            )
            let latest: (TopicWake & { topicID: string }) | null = null
            let count = 0
            for (const topic of passing) {
              if (topic === null) continue
              count += topic.count
              if (latest === null || topic.order > latest.order) latest = topic
            }
            if (latest !== null)
              await send({
                frame: { did, topicID: latest.topicID, sequenceID: latest.sequenceID },
                state,
                count,
              })
          },
        })
      }, debounceMs),
      topics: new Map(),
    }
    window.timer.unref?.()
    return window
  }

  return {
    notify(frame): void {
      if (disposed) return
      const order = nextOrder++
      const { did, topicID, sequenceID } = frame
      let state = states.get(did)
      if (state === undefined) {
        state = { cancelled: false, tasks: 0, window: null }
        states.set(did, state)
      }
      const current = state
      track({
        did,
        state: current,
        run: async () => {
          const allowed = await check(frame)
          if (!allowed || disposed || current.cancelled) return
          if (current.window === null) {
            current.window = openWindow(did, current)
            await send({ frame, state: current, count: 1 })
            return
          }
          const topics = current.window.topics
          const previous = topics.get(topicID)
          topics.set(topicID, {
            sequenceID:
              previous === undefined || order > previous.order ? sequenceID : previous.sequenceID,
            order: previous === undefined ? order : Math.max(order, previous.order),
            count: (previous?.count ?? 0) + 1,
          })
          if (topics.size > MAX_WINDOW_TOPICS) {
            let oldest: string | undefined
            let lowest = Number.POSITIVE_INFINITY
            for (const [id, topic] of topics) {
              if (topic.order < lowest) {
                oldest = id
                lowest = topic.order
              }
            }
            if (oldest !== undefined) topics.delete(oldest)
          }
        },
      })
    },
    online(did): void {
      const state = states.get(did)
      if (state === undefined) return
      state.cancelled = true
      if (state.window !== null) clearTimeout(state.window.timer)
      states.delete(did)
    },
    async dispose(): Promise<void> {
      disposed = true
      for (const state of states.values()) {
        if (state.window !== null) clearTimeout(state.window.timer)
      }
      states.clear()
      await Promise.all(inFlight)
    },
  }
}
