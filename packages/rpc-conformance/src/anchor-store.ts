import { describe, expect, test } from 'vitest'

export type ConformanceAnchorSlot = {
  proved: { audience: string; chainID: string; nodeID: string; epoch: number } | null
  anchor: { secret: Uint8Array<ArrayBufferLike>; epoch: number }
  pending?: {
    epochBefore: number
    epochAfter: number
    admissionsBefore?: Array<string>
    rosterBefore: Array<string>
    recovery?: true
    forced: boolean
    advance: string
    cursor?: { from: string | null; to: string }
  }
}

export type ConformanceAnchorStore = {
  load(): Promise<ConformanceAnchorSlot | null>
  save(slot: ConformanceAnchorSlot): Promise<void>
}

export type AnchorStoreConformanceParams = {
  label: string
  createStore(): ConformanceAnchorStore & { reopen(): Promise<ConformanceAnchorStore> }
}

export function testAnchorStoreConformance(params: AnchorStoreConformanceParams): void {
  describe(`AnchorStore conformance — ${params.label}`, () => {
    test('anchor slots round trip proof pending and byte ownership', async () => {
      const store = params.createStore()
      const anchor = { secret: new Uint8Array([1, 2]), epoch: 3 }
      const proved = { audience: 'hub', chainID: 'chain', nodeID: 'node', epoch: 3 }
      const pending = {
        epochBefore: 3,
        epochAfter: 4,
        rosterBefore: ['alice'],
        admissionsBefore: ['grant'],
        recovery: true as const,
        forced: true,
        advance: 'digest',
        cursor: { from: null, to: '000000000041' },
      }
      const expected = structuredClone({ anchor, proved, pending })
      await store.save({ anchor, proved, pending })
      proved.nodeID = 'changed input'
      anchor.secret.fill(9)
      pending.rosterBefore.push('mallory')
      pending.admissionsBefore.push('bad')
      const reopened = await store.reopen()
      const loaded = await reopened.load()
      expect(loaded).toEqual(expected)
      expect(loaded?.anchor.secret).toEqual(new Uint8Array([1, 2]))
      expect(loaded?.pending?.rosterBefore).toEqual(['alice'])
      expect(loaded?.pending?.admissionsBefore).toEqual(['grant'])
      if (loaded == null) throw new Error('missing slot')
      loaded.anchor.secret.fill(8)
      if (loaded.proved != null) loaded.proved.nodeID = 'mutated'
      loaded.pending?.rosterBefore.push('changed output')
      loaded.pending?.admissionsBefore?.push('changed output')
      expect(await reopened.load()).toEqual(expected)
      const reopenedAgain = await store.reopen()
      expect(await reopenedAgain.load()).toEqual(expected)
      loaded.proved = null
      await store.save({
        ...(await store.load()),
        anchor: { secret: new Uint8Array([3]), epoch: 4 },
        proved: expected.proved,
      })
      expect((await store.load())?.proved).toEqual(expected.proved)
    })
    test('proof replacement preserves independent anchor and pending state across reopen', async () => {
      const store = params.createStore()
      const slot: ConformanceAnchorSlot = {
        anchor: { secret: new Uint8Array([1, 2]), epoch: 4 },
        proved: { audience: 'hub', chainID: 'chain', nodeID: 'eight', epoch: 8 },
        pending: {
          epochBefore: 4,
          epochAfter: 5,
          rosterBefore: ['alice'],
          forced: false,
          advance: 'digest',
        },
      }
      await store.save(slot)
      const reopened = await store.reopen()
      expect(await reopened.load()).toEqual(slot)
      const replacement = {
        ...slot,
        proved: { audience: 'other-hub', chainID: 'other-chain', nodeID: 'three', epoch: 3 },
      }
      await reopened.save(replacement)
      replacement.proved.nodeID = 'mutated'
      const reopenedAgain = await store.reopen()
      expect(await reopenedAgain.load()).toEqual({
        ...slot,
        proved: { audience: 'other-hub', chainID: 'other-chain', nodeID: 'three', epoch: 3 },
      })
    })
    test('the single slot durably preserves and replaces the anchor and one rotation record', async () => {
      const store = params.createStore()
      expect(await store.load()).toBeNull()
      const anchor = { secret: new Uint8Array([1, 2, 3]), epoch: 7 }
      await store.save({ anchor, proved: null })
      expect(await store.load()).toEqual({ anchor, proved: null })
      const pending = {
        epochBefore: 8,
        epochAfter: 9,
        rosterBefore: ['alice', 'bob'],
        forced: true,
        advance: 'digest-one',
      }
      await store.save({ anchor, proved: null, pending })
      expect(await store.load()).toEqual({ anchor, proved: null, pending })
      const retried = { ...pending, forced: false, advance: 'digest-two' }
      await store.save({ anchor, proved: null, pending: retried })
      expect(await store.load()).toEqual({ anchor, proved: null, pending: retried })
      const rotated = { secret: new Uint8Array([4, 5, 6]), epoch: 9 }
      await store.save({ anchor: rotated, proved: null })
      expect(await store.load()).toEqual({ anchor: rotated, proved: null })
    })
  })
}
