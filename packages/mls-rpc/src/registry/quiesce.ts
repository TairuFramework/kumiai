import {
  type GroupKey,
  GroupQuiescedError,
  type QuiesceLease,
  quiesceAllowsWire,
  type WireUse,
} from '@kumiai/rpc'
import { defer } from '@sozai/async'

import type { AdmissionExecution } from './admission-configuration.js'

type Active = { execution: AdmissionExecution; done: Promise<void> }
type State = {
  lease: QuiesceLease
  wireClosed: boolean
  ready: Promise<QuiesceLease>
  released: Promise<void>
}
const keyOf = (key: GroupKey) => JSON.stringify([key.groupID, key.incarnation])
const allowed = new Set([
  'app.open',
  'app.receive',
  'app.maintain',
  'app.publicationSnapshot',
  'checkpoint.signInstalled',
])

/** Registry-only contention reduction. Durable-version validation supplies safety. */
export function createSourceQuiesce(params: { beforeRefuse?: (key: GroupKey) => void } = {}) {
  const states = new Map<string, State>()
  const active = new Map<string, Set<Active>>()
  const released = new Map<string, Set<() => void>>()
  return {
    enter(key: GroupKey, command: string, execution: AdmissionExecution): () => void {
      const id = keyOf(key)
      const state = states.get(id)
      if (
        state !== undefined &&
        execution.lease !== state.lease &&
        execution !== state.lease.owner &&
        !allowed.has(command)
      ) {
        params.beforeRefuse?.(key)
        throw new GroupQuiescedError(`Source quiesced for ${state.lease.transition}`, {
          key,
          released: state.released,
        })
      }
      const done = defer<void>()
      const item = { execution, done: done.promise }
      let entries = active.get(id)
      if (entries === undefined) {
        entries = new Set()
        active.set(id, entries)
      }
      entries.add(item)
      return () => {
        entries.delete(item)
        if (entries.size === 0) active.delete(id)
        done.resolve()
      }
    },
    quiesce(key: GroupKey, transition: string, options: { owner: object }): Promise<QuiesceLease> {
      const id = keyOf(key)
      const previous = states.get(id)
      if (previous !== undefined) {
        if (previous.lease.owner === options.owner && previous.lease.transition === transition)
          return previous.ready
        return Promise.reject(
          new GroupQuiescedError(`Source quiesced for ${previous.lease.transition}`, {
            key,
            released: previous.released,
          }),
        )
      }
      const ready = defer<QuiesceLease>()
      const release = defer<void>()
      const lease: QuiesceLease = Object.freeze({
        key: Object.freeze({ ...key }),
        transition,
        owner: options.owner,
        release() {
          if (states.get(id)?.lease !== lease) return
          states.delete(id)
          release.resolve()
          for (const listener of released.get(id) ?? []) listener()
          released.delete(id)
        },
      })
      const state = { lease, wireClosed: false, ready: ready.promise, released: release.promise }
      states.set(id, state)
      // The acquiring execution and nested commands carrying its context must never join themselves.
      const joined = [...(active.get(id) ?? [])].filter(
        (item) => item.execution !== options.owner && item.execution.lease !== lease,
      )
      void Promise.all(joined.map((item) => item.done)).then(() => {
        if (states.get(id) === state) state.wireClosed = true
        ready.resolve(lease)
      })
      return ready.promise
    },
    quiescing(key: GroupKey): { transition: string } | null {
      const state = states.get(keyOf(key))
      return state === undefined ? null : { transition: state.lease.transition }
    },
    assertWire(key: GroupKey, use?: WireUse): void {
      const state = states.get(keyOf(key))
      if (state?.wireClosed && !quiesceAllowsWire(use))
        throw new GroupQuiescedError(`Source quiesced for ${state.lease.transition}`, {
          key,
          released: state.released,
        })
    },
    afterRelease(key: GroupKey): Promise<void> {
      const id = keyOf(key)
      if (!states.has(id)) return Promise.resolve()
      const done = defer<void>()
      let listeners = released.get(id)
      if (listeners === undefined) {
        listeners = new Set()
        released.set(id, listeners)
      }
      listeners.add(() => done.resolve())
      return done.promise
    },
    dispose() {
      for (const state of [...states.values()]) state.lease.release()
    },
  }
}
