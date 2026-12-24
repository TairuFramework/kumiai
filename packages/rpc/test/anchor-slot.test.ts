import { expect, test, vi } from 'vitest'

import type { AnchorSlot, AnchorStore } from '../src/anchor.js'
import { createAnchorSlotQueue } from '../src/anchor-slot.js'

const savedProof = { audience: 'hub', chainID: 'chain', nodeID: 'eight', epoch: 8 }
const anchor = { secret: new Uint8Array([1]), epoch: 3 }

test('uncertain proof saves survive every later slot mutation', async () => {
  for (const lands of [true, false]) {
    let durable: AnchorSlot = { anchor, proved: null }
    let failSave = true
    let failLoad = false
    const store: AnchorStore = {
      async load() {
        if (failLoad) throw new Error('reload failed')
        return structuredClone(durable)
      },
      async save(slot) {
        if (!failSave || lands) durable = structuredClone(slot)
        if (failSave) {
          failSave = false
          throw new Error('save uncertain')
        }
      },
    }
    let slots = createAnchorSlotQueue({ store })
    await expect(slots.mutate({ kind: 'proved', proved: savedProof })).rejects.toThrow('uncertain')
    failLoad = true
    const update = vi.fn(() => ({ anchor }))
    await expect(slots.mutate({ kind: 'anchor', update })).rejects.toThrow('reload failed')
    expect(update).toHaveBeenCalledTimes(0)
    failLoad = false
    await expect(slots.mutate({ kind: 'anchor', update })).rejects.toThrow('reload failed')
    expect(update).toHaveBeenCalledTimes(0)
    await slots.load()
    const pending = {
      epochBefore: 3,
      epochAfter: 4,
      rosterBefore: ['alice'],
      forced: false,
      advance: 'digest',
    }
    for (const change of [
      () => ({ anchor, pending }),
      () => ({ anchor: { ...anchor, epoch: 4 } }),
      (latest: AnchorSlot | null) => ({ anchor: latest?.anchor ?? anchor }),
      () => ({ anchor }),
    ]) {
      await slots.mutate({ kind: 'anchor', update: change })
      await slots.drained()
      slots = createAnchorSlotQueue({ store })
      expect((await slots.load())?.proved).toEqual(savedProof)
    }
  }
})

test('queued anchor callbacks observe repaired proof and latest independent state', async () => {
  let durable: AnchorSlot = { anchor, proved: null }
  let rejectProof = true
  const slots = createAnchorSlotQueue({
    store: {
      async load() {
        return structuredClone(durable)
      },
      async save(slot) {
        if (rejectProof) {
          rejectProof = false
          throw new Error('uncertain')
        }
        durable = structuredClone(slot)
      },
    },
  })
  await expect(slots.mutate({ kind: 'proved', proved: savedProof })).rejects.toThrow('uncertain')
  await Promise.all(
    [1, 2].map(() =>
      slots.mutate({
        kind: 'anchor',
        update(latest) {
          expect(durable.proved).toEqual(savedProof)
          expect(latest?.proved).toEqual(savedProof)
          if (latest?.proved != null) latest.proved.nodeID = 'mutated callback input'
          return { anchor: { ...anchor, epoch: (latest?.anchor.epoch ?? 0) + 1 } }
        },
      }),
    ),
  )
  expect(durable.anchor.epoch).toBe(5)
  expect(durable.proved).toEqual(savedProof)
  const loaded = await slots.load()
  if (loaded?.proved != null) loaded.proved.nodeID = 'mutated load result'
  expect((await slots.load())?.proved).toEqual(savedProof)
})

test('one failed load does not refuse later anchor mutations when no proof is owed', async () => {
  const durable: { slot: AnchorSlot } = { slot: { anchor, proved: savedProof } }
  let failLoad = true
  const slots = createAnchorSlotQueue({
    store: {
      async load() {
        if (failLoad) throw new Error('load failed')
        return structuredClone(durable.slot)
      },
      async save(slot) {
        durable.slot = structuredClone(slot)
      },
    },
  })
  const advance = () => slots.mutate({ kind: 'anchor', update: () => ({ anchor: next }) })
  const next = { ...anchor, epoch: 4 }
  await expect(advance()).rejects.toThrow('load failed')
  await expect(slots.load()).rejects.toThrow('load failed')
  failLoad = false
  await advance()
  expect(durable.slot).toEqual({ anchor: next, proved: savedProof })
})
