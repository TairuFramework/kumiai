import { normalizeDID } from '@kokuin/token'
import type { HubLikeEvent } from '@kumiai/hub-client'
import {
  type CreateHubLikeParams,
  createHubLike,
  HubStoreChangedError,
  type ReconnectingDeviceHub,
} from '@kumiai/hub-client'
import type {
  HubChainCapability,
  HubConnectionGate,
  HubReceiveSubscription,
} from '@kumiai/hub-tunnel'
import { EventEmitter } from '@sozai/event'

import { canonicalHubURL } from './hub-url.js'

export type HubRegistry = {
  acquire: (params: AcquireHubParams) => ReconnectingDeviceHub
}

export type AcquireHubParams = CreateHubLikeParams & {
  hubURL: string
}

export type CreateHubRegistryParams = {
  create?: (params: CreateHubLikeParams) => ReconnectingDeviceHub
}

type Dialer = Pick<CreateHubLikeParams, 'createClient' | 'onAccessDenied'>

type Entry = {
  hub: ReconnectingDeviceHub
  dialers: Array<Dialer>
}

export function createHubRegistry(options: CreateHubRegistryParams = {}): HubRegistry {
  const create = options.create ?? createHubLike
  const entries = new Map<string, Entry>()

  return {
    acquire(params: AcquireHubParams): ReconnectingDeviceHub {
      const key = `${normalizeDID(params.localDID)} ${canonicalHubURL(params.hubURL)}`
      const { hubURL: _hubURL, createClient, onAccessDenied, ...adapterParams } = params
      const dialer: Dialer = { createClient, ...(onAccessDenied != null ? { onAccessDenied } : {}) }
      let entry = entries.get(key)
      if (entry == null) {
        const dialers: Array<Dialer> = []
        const current = (): Dialer => {
          const latest = dialers[dialers.length - 1]
          if (latest == null) throw new Error('shared hub adapter has no live lease')
          return latest
        }
        entry = {
          dialers,
          hub: create({
            ...adapterParams,
            createClient: (signal) => current().createClient(signal),
            onAccessDenied: async () => (await current().onAccessDenied?.()) ?? false,
          }),
        }
        entries.set(key, entry)
        const created = entry
        entry.hub.events?.on('status', (event) => {
          if (
            event.type === 'disconnected' &&
            event.error instanceof HubStoreChangedError &&
            entries.get(key) === created
          ) {
            entries.delete(key)
          }
        })
      }
      if (params.hubStoreID != null) entry.hub.pinStoreID(params.hubStoreID)
      entry.dialers.push(dialer)
      const owned = entry
      let released = false
      const hub = owned.hub

      const assertLive = () => {
        if (released) throw new Error('Hub lease disposed')
      }
      const events = new EventEmitter<{ status: HubLikeEvent }>()
      const stopEvents = hub.events?.on('status', async (event) => {
        if (released) return
        try {
          await events.emit('status', event)
        } catch (error) {
          params.logger?.warn('Hub lease status listener failed', { error })
        }
      })
      const gates = new WeakMap<HubConnectionGate, HubConnectionGate>()
      const chains = new WeakMap<HubChainCapability, HubChainCapability>()
      const owner = new AbortController()
      const bindings = new Map<string, { original?: AbortSignal; signal: AbortSignal }>()
      const subscriptions = new Set<HubReceiveSubscription>()
      return {
        get connected() {
          assertLive()
          return hub.connected
        },
        get connectionGate() {
          assertLive()
          const gate = hub.connectionGate
          if (gate == null) return undefined
          const held = gates.get(gate)
          if (held != null) return held
          const guarded: HubConnectionGate = {
            get expectedStoreID() {
              assertLive()
              return gate.expectedStoreID
            },
            ready: async () => {
              assertLive()
              await gate.ready()
            },
            drained: async () => {
              assertLive()
              await gate.drained()
            },
          }
          gates.set(gate, guarded)
          return guarded
        },
        get chain() {
          assertLive()
          const chain = hub.chain
          if (chain == null) return undefined
          const held = chains.get(chain)
          if (held != null) return held
          const capability: HubChainCapability = {
            get audience() {
              assertLive()
              return chain.audience
            },
            register: async (p) => {
              assertLive()
              return chain.register(p)
            },
            bind: async (p) => {
              assertLive()
              return chain.bind(p)
            },
            prove: async (p) => {
              assertLive()
              return chain.prove(p)
            },
            info: async (p) => {
              assertLive()
              return chain.info(p)
            },
            control: async (p) => {
              assertLive()
              return chain.control(p)
            },
          }
          chains.set(chain, capability)
          return capability
        },
        ...(hub.info == null
          ? {}
          : {
              info: async () => {
                assertLive()
                const info = hub.info
                if (info == null) throw new Error('Hub info unavailable')
                return info.call(hub)
              },
            }),
        publish: async (publishParams) => {
          assertLive()
          return hub.publish(publishParams)
        },
        fetchTopic: async (fetchParams) => {
          assertLive()
          return hub.fetchTopic(fetchParams)
        },
        subscribe: async ({ subscriberDID, topicID, ...options }) => {
          assertLive()
          const signal =
            options.ownerSignal == null
              ? owner.signal
              : AbortSignal.any([owner.signal, options.ownerSignal])
          bindings.set(JSON.stringify([subscriberDID, topicID]), {
            original: options.ownerSignal,
            signal,
          })
          await hub.subscribe({ subscriberDID, topicID, ...options, ownerSignal: signal })
        },
        unsubscribe: async (params) => {
          assertLive()
          const binding = bindings.get(JSON.stringify([params.subscriberDID, params.topicID]))
          if (
            binding == null ||
            (params.ownerSignal != null && params.ownerSignal !== binding.original)
          )
            return
          await hub.unsubscribe?.({ ...params, ownerSignal: binding.signal })
        },
        receive: ({ subscriberDID, ...receiveOptions }) => {
          assertLive()
          const subscription = hub.receive({ subscriberDID, ...receiveOptions })
          const iterator = subscription[Symbol.asyncIterator]()
          const guarded: HubReceiveSubscription = {
            [Symbol.asyncIterator]: () => ({
              next: async () => {
                if (released) return { done: true, value: undefined }
                const result = await iterator.next()
                return released ? { done: true, value: undefined } : result
              },
              return: async () => {
                guarded.return?.()
                return { done: true, value: undefined }
              },
            }),
            return: () => {
              subscriptions.delete(guarded)
              if (subscription.return != null) subscription.return()
              else void iterator.return?.()
            },
            ...(subscription.ack == null
              ? {}
              : {
                  ack: async (sequenceID: string) => {
                    assertLive()
                    await subscription.ack?.(sequenceID)
                  },
                }),
          }
          subscriptions.add(guarded)
          return guarded
        },
        get events() {
          assertLive()
          return events
        },
        pinStoreID: (storeID) => {
          assertLive()
          hub.pinStoreID(storeID)
        },
        retryNow: async () => {
          assertLive()
          return hub.retryNow()
        },
        dispose: async () => {
          if (released) return
          released = true
          owner.abort()
          stopEvents?.()
          for (const subscription of subscriptions) {
            if (subscription.return != null) subscription.return()
            else void subscription[Symbol.asyncIterator]().return?.()
          }
          subscriptions.clear()
          const index = owned.dialers.indexOf(dialer)
          if (index !== -1) owned.dialers.splice(index, 1)
          if (owned.dialers.length > 0) return
          if (entries.get(key) === owned) entries.delete(key)
          await hub.dispose()
        },
      }
    },
  }
}
