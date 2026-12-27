import type {
  HubChainCapability,
  HubConnectionGate,
  HubProofFactory,
  HubReceiveSubscription,
  LogHub,
} from '@kumiai/hub-tunnel'
import { raceSignal } from '@sozai/async'

import { DeviceErrors } from './error-registry.js'
import { DeviceDisposedError } from './errors.js'

export type GroupHub = { hub: LogHub; close(error?: unknown): void }

export function createGroupHub(hub: LogHub): GroupHub {
  const owner = new AbortController()
  const { signal } = owner
  const subscriptions = new Set<HubReceiveSubscription>()
  const bindings = new Map<string, { original?: AbortSignal; signal: AbortSignal }>()
  const gates = new WeakMap<HubConnectionGate, HubConnectionGate>()
  const chains = new WeakMap<HubChainCapability, HubChainCapability>()
  const run = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    signal.throwIfAborted()
    return await raceSignal(
      Promise.resolve().then(() => {
        signal.throwIfAborted()
        return fn()
      }),
      signal,
    )
  }
  const proof = (factory?: HubProofFactory): HubProofFactory | undefined => {
    if (factory == null) return undefined
    return () => run(factory)
  }
  const view: LogHub = {
    get chain() {
      const chain = hub.chain
      if (chain == null) return undefined
      let held = chains.get(chain)
      if (held == null) {
        held = {
          get audience() {
            return chain.audience
          },
          register: (p) => run(() => chain.register(p)),
          bind: (p) => run(() => chain.bind(p)),
          prove: (p) => run(() => chain.prove(p)),
          info: (p) => run(() => chain.info(p)),
          control: (p) => run(() => chain.control(p)),
        }
        chains.set(chain, held)
      }
      return held
    },
    get connectionGate() {
      const gate = hub.connectionGate
      if (gate == null) return undefined
      let held = gates.get(gate)
      if (held == null) {
        held = {
          get expectedStoreID() {
            return gate.expectedStoreID
          },
          ready: () => run(() => gate.ready()),
          drained: () => run(() => gate.drained()),
        }
        gates.set(gate, held)
      }
      return held
    },
    ...(hub.events == null ? {} : { events: hub.events }),
    ...(hub.info == null
      ? {}
      : {
          info: () =>
            run(() => hub.info?.()).then((value) => {
              if (value == null)
                throw DeviceErrors.create('HUB_INFO_UNSUPPORTED', {
                  message: 'Hub info unavailable',
                })
              return value
            }),
        }),
    publish: (p) => run(() => hub.publish({ ...p, proof: proof(p.proof) })),
    fetchTopic: (p) => run(() => hub.fetchTopic({ ...p, proof: proof(p.proof) })),
    subscribe: ({ subscriberDID, topicID, ...options }) =>
      run(async () => {
        const ownerSignal =
          options.ownerSignal == null ? signal : AbortSignal.any([signal, options.ownerSignal])
        const key = JSON.stringify([subscriberDID, topicID])
        const binding = { original: options.ownerSignal, signal: ownerSignal }
        bindings.set(key, binding)
        try {
          await hub.subscribe({
            ...options,
            subscriberDID,
            topicID,
            ownerSignal,
            proof: proof(options.proof),
          })
        } catch (error) {
          if (bindings.get(key) === binding) bindings.delete(key)
          throw error
        }
      }),
    ...(hub.unsubscribe == null
      ? {}
      : {
          unsubscribe: (p) =>
            run(async () => {
              const key = JSON.stringify([p.subscriberDID, p.topicID])
              const binding = bindings.get(key)
              if (binding == null || (p.ownerSignal != null && p.ownerSignal !== binding.original))
                return
              await hub.unsubscribe?.({ ...p, ownerSignal: binding.signal })
              if (bindings.get(key) === binding) bindings.delete(key)
            }),
        }),
    receive: (p) => {
      signal.throwIfAborted()
      const subscription = hub.receive(p)
      const iterator = subscription[Symbol.asyncIterator]()
      let closed = false
      const close = () => {
        if (closed) return
        closed = true
        subscriptions.delete(guarded)
        if (subscription.return != null) subscription.return()
        else void iterator.return?.().catch(() => {})
      }
      const guarded: HubReceiveSubscription = {
        return: close,
        ...(subscription.ack == null
          ? {}
          : { ack: (id: string) => run(() => subscription.ack?.(id)) }),
        [Symbol.asyncIterator]: () => ({
          next: () => run(() => iterator.next()),
          return: async () => {
            close()
            return { done: true, value: undefined }
          },
        }),
      }
      subscriptions.add(guarded)
      return guarded
    },
  }
  if (!('chain' in hub)) delete view.chain
  if (!('connectionGate' in hub)) delete view.connectionGate
  return {
    hub: view,
    close: (error = new DeviceDisposedError()) => {
      if (signal.aborted) return
      owner.abort(error)
      bindings.clear()
      for (const subscription of subscriptions) subscription.return?.()
      subscriptions.clear()
    },
  }
}
