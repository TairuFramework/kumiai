import { createKeyedQueue } from '@sozai/async'

import type { ProvedPosition } from './adoption-types.js'
import type { AnchorSlot, AnchorStore } from './anchor.js'

export type AnchorSlotMutation =
  | {
      kind: 'anchor'
      update: (latest: AnchorSlot | null) => Pick<AnchorSlot, 'anchor' | 'pending'>
    }
  | { kind: 'proved'; proved: ProvedPosition }
export type AnchorSlotQueue = {
  load(): Promise<AnchorSlot | null>
  mutate(change: AnchorSlotMutation): Promise<AnchorSlot>
  drained(): Promise<void>
}

export function createAnchorSlotQueue({ store }: { store: AnchorStore }): AnchorSlotQueue {
  const queue = createKeyedQueue<string>()
  let retained: ProvedPosition | undefined
  let parked: { cause: unknown } | undefined
  const reload = async (): Promise<AnchorSlot | null> => {
    try {
      let latest = structuredClone(await store.load())
      if (retained != null) {
        if (latest == null) throw new Error('Missing anchor for retained proof')
        if (
          latest.proved?.audience !== retained.audience ||
          latest.proved.chainID !== retained.chainID ||
          latest.proved.nodeID !== retained.nodeID ||
          latest.proved.epoch !== retained.epoch
        ) {
          latest = { ...latest, proved: structuredClone(retained) }
          await store.save(structuredClone(latest))
        }
        retained = undefined
      }
      parked = undefined
      return latest
    } catch (cause) {
      if (retained != null) parked = { cause }
      throw cause
    }
  }
  return {
    load: () => queue.run('slot', reload),
    mutate: (change) => {
      const mutation = change.kind === 'proved' ? structuredClone(change) : change
      return queue.run('slot', async () => {
        if (parked != null) throw parked.cause
        const latest = await reload()
        let slot: AnchorSlot
        if (mutation.kind === 'anchor') {
          const next = mutation.update(structuredClone(latest))
          slot = { anchor: next.anchor, proved: latest?.proved ?? null }
          if (next.pending != null) slot.pending = next.pending
        } else {
          if (latest == null) throw new Error('Cannot save proof without an anchor')
          slot = { ...latest, proved: mutation.proved }
          retained = structuredClone(mutation.proved)
        }
        await store.save(structuredClone(slot))
        retained = undefined
        return structuredClone(slot)
      })
    },
    drained: () => queue.run('slot', () => {}),
  }
}
