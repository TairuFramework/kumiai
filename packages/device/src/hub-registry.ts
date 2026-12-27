import { normalizeDID } from '@kokuin/token'
import type { HubLikeEvent } from '@kumiai/hub-client'
import {
  type CreateAuthenticatedHubLikeParams,
  type CreateHubLikeParams,
  createHubLike,
  type HubAccessDenial,
  type ReconnectingDeviceHub,
} from '@kumiai/hub-client'
import type {
  HubChainCapability,
  HubConnectionGate,
  HubReceiveSubscription,
} from '@kumiai/hub-tunnel'
import { raceSignal } from '@sozai/async'
import { EventEmitter } from '@sozai/event'

import { DeviceErrors } from './error-registry.js'
import { createHubAddresses, type HubAddresses } from './hub-url.js'
import { checkRequestTimeout, HUB_REQUEST_TIMEOUT_MS } from './timeout.js'

export type HubRegistry = {
  acquire: (params: AcquireHubParams) => ReconnectingDeviceHub
}

type HubParams = CreateHubLikeParams | CreateAuthenticatedHubLikeParams

export type AcquireHubParams = HubParams & {
  hubURL: string
}

export type CreateHubRegistryParams = {
  addresses?: HubAddresses
  create?: (params: HubParams) => ReconnectingDeviceHub
  requestTimeoutMs?: number
}

type Dialer = HubParams

type Entry = {
  hub: ReconnectingDeviceHub
  reconnect?: Promise<boolean>
  dialers: Array<Dialer>
}

const checkTargets = new WeakMap<ReconnectingDeviceHub, ReconnectingDeviceHub>()
const checks = new WeakMap<ReconnectingDeviceHub, Promise<void>>()
const checkOwners = new WeakMap<ReconnectingDeviceHub, Set<AbortSignal>>()

export async function checkHubConnection(
  lease: ReconnectingDeviceHub,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  const hub = checkTargets.get(lease) ?? lease
  let owners = checkOwners.get(hub)
  if (owners == null) {
    owners = new Set()
    checkOwners.set(hub, owners)
  }
  owners.add(signal)
  const active = owners
  const reconnect = hub.connected ? hub.checkStream?.(signal) : undefined
  let task = checks.get(hub)
  if (task == null) {
    task = (async () => {
      if (!hub.connected) {
        void hub.retryNow().catch(() => {})
        return
      }
      const limit = new AbortController()
      const timer = setTimeout(() => limit.abort(), 3000)
      try {
        if (hub.info == null)
          throw DeviceErrors.create('HUB_INFO_UNSUPPORTED', { message: 'Hub info unavailable' })
        await raceSignal(hub.info(), limit.signal)
      } catch {
        if ([...active].some((owner) => !owner.aborted)) {
          if (reconnect != null) reconnect()
          else void hub.reconnect().catch(() => {})
        }
      } finally {
        clearTimeout(timer)
      }
    })()
    checks.set(hub, task)
    void task
      .finally(() => {
        if (checks.get(hub) === task) {
          checks.delete(hub)
          checkOwners.delete(hub)
        }
      })
      .catch(() => {})
  }
  await raceSignal(task, signal)
}

export function createHubRegistry(options: CreateHubRegistryParams = {}): HubRegistry {
  checkRequestTimeout(options.requestTimeoutMs)
  const create = options.create ?? createHubLike
  const addresses = options.addresses ?? createHubAddresses()
  const entries = new Map<string, Entry>()
  const disposing = new Map<string, Promise<void>>()

  return {
    acquire(params: AcquireHubParams): ReconnectingDeviceHub {
      const key = `${normalizeDID(params.localDID)} ${addresses.canonical(params.hubURL)}`
      const { hubURL: _hubURL, ...adapterParams } = params
      const dialer: Dialer = adapterParams
      let entry = entries.get(key)
      if (
        entry != null &&
        (entry.dialers[0]?.authenticatedHub != null) !== (params.authenticatedHub != null)
      ) {
        throw DeviceErrors.create('HUB_LEASE_MISMATCH', {
          message: 'Hub leases on one key must use the same form',
        })
      }
      if (entry == null) {
        const dialers: Array<Dialer> = []
        let creating: Dialer | undefined = dialer
        const current = (): Dialer => {
          const latest = dialers[dialers.length - 1] ?? creating
          if (latest == null)
            throw DeviceErrors.create('HUB_LEASE_MISSING', {
              message: 'shared hub adapter has no live lease',
            })
          return latest
        }
        const previous = disposing.get(key)
        let closed: Promise<void> | undefined
        const waitForPrevious = async (signal: AbortSignal) => {
          if (previous != null) {
            closed ??= new Promise((resolve) => {
              const timer = setTimeout(() => {
                params.logger?.warn('Previous hub connection did not close within five seconds')
                resolve()
              }, 5000)
              void previous.then(() => {
                clearTimeout(timer)
                resolve()
              })
            })
            await raceSignal(closed, signal)
          }
          signal.throwIfAborted()
        }
        let opening: Dialer | undefined
        const onAccessDenied = async (denial: HubAccessDenial) =>
          (await (opening != null && dialers.includes(opening)
            ? opening
            : current()
          ).onAccessDenied?.(denial)) ?? false
        const shared: HubParams =
          adapterParams.authenticatedHub != null
            ? {
                ...adapterParams,
                authenticatedHub: {
                  ...adapterParams.authenticatedHub,
                  requestTimeoutMs:
                    options.requestTimeoutMs ??
                    adapterParams.authenticatedHub.requestTimeoutMs ??
                    HUB_REQUEST_TIMEOUT_MS,
                  getHubDID: () => {
                    const live = (opening ?? current()).authenticatedHub
                    if (live == null)
                      throw DeviceErrors.create('HUB_LEASE_MISSING', {
                        message: 'Expected authenticated lease',
                      })
                    return live.getHubDID()
                  },
                  resolveHubDID: async (signal) => {
                    opening = current()
                    const live = opening.authenticatedHub
                    if (live == null)
                      throw DeviceErrors.create('HUB_LEASE_MISSING', {
                        message: 'Expected authenticated lease',
                      })
                    const did =
                      live.resolveHubDID == null
                        ? live.getHubDID()
                        : await live.resolveHubDID(signal)
                    if (did == null)
                      throw DeviceErrors.create('HUB_DID_UNAVAILABLE', {
                        message: 'Hub DID is unavailable before connection',
                      })
                    return did
                  },
                  get candidates() {
                    const live = (opening ?? current()).authenticatedHub
                    if (live?.candidates == null) return undefined
                    return async (signal: AbortSignal) => {
                      await waitForPrevious(signal)
                      const live = (opening ?? current()).authenticatedHub
                      if (live?.candidates == null)
                        throw DeviceErrors.create('HUB_LEASE_MISSING', {
                          message: 'Expected candidate lease',
                        })
                      return live.candidates(signal)
                    }
                  },
                  onCandidate: (address: string) => {
                    const live = (opening ?? current()).authenticatedHub
                    live?.onCandidate?.(address)
                  },
                  createTransport: async (signal) => {
                    await waitForPrevious(signal)
                    const live = (opening ?? current()).authenticatedHub
                    if (live == null)
                      throw DeviceErrors.create('HUB_LEASE_MISSING', {
                        message: 'Expected authenticated lease',
                      })
                    return live.createTransport(signal)
                  },
                },
                onAccessDenied,
              }
            : {
                ...adapterParams,
                createClient: async (signal) => {
                  opening = current()
                  await waitForPrevious(signal)
                  const live = opening.createClient
                  if (live == null)
                    throw DeviceErrors.create('HUB_LEASE_MISSING', {
                      message: 'Expected client lease',
                    })
                  return live(signal)
                },
                onAccessDenied,
              }
        entry = { dialers, hub: create(shared) }
        creating = undefined
        entries.set(key, entry)
        const created = entry
        entry.hub.events?.on('status', (event) => {
          if (
            event.type === 'disconnected' &&
            event.error != null &&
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
        if (released)
          throw DeviceErrors.create('HUB_LEASE_DISPOSED', { message: 'Hub lease disposed' })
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
      const lease: ReconnectingDeviceHub = {
        get connected() {
          return !released && hub.connected
        },
        get connectionGate() {
          if (released) return undefined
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
          if (released) return undefined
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
                if (info == null)
                  throw DeviceErrors.create('HUB_INFO_UNSUPPORTED', {
                    message: 'Hub info unavailable',
                  })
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
          const key = JSON.stringify([subscriberDID, topicID])
          const binding = { original: options.ownerSignal, signal }
          bindings.set(key, binding)
          try {
            await hub.subscribe({ subscriberDID, topicID, ...options, ownerSignal: signal })
          } catch (error) {
            if (bindings.get(key) === binding) bindings.delete(key)
            throw error
          }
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
          const key = JSON.stringify([params.subscriberDID, params.topicID])
          if (bindings.get(key) === binding) bindings.delete(key)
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
          return hub.events == null ? undefined : events
        },
        pinStoreID: (storeID) => {
          assertLive()
          hub.pinStoreID(storeID)
        },
        checkStream:
          hub.checkStream == null
            ? undefined
            : (signal) => {
                assertLive()
                return hub.checkStream?.(signal)
              },
        reconnect: async () => {
          assertLive()
          if (owned.reconnect != null) return owned.reconnect
          const task = Promise.resolve().then(() => hub.reconnect())
          owned.reconnect = task
          void task
            .finally(() => {
              if (owned.reconnect === task) owned.reconnect = undefined
            })
            .catch(() => {})
          return task
        },
        retryNow: async () => {
          assertLive()
          return hub.retryNow()
        },
        dispose: async () => {
          if (released) return
          released = true
          owner.abort()
          bindings.clear()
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
          const work = Promise.resolve().then(() => hub.dispose())
          const settled = Promise.allSettled([disposing.get(key), work]).then(() => {})
          disposing.set(key, settled)
          void settled.then(() => {
            if (disposing.get(key) === settled) disposing.delete(key)
          })
          await work
        },
      }
      checkTargets.set(lease, hub)
      return lease
    },
  }
}
