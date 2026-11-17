import { describe, expect, test } from 'vitest'

type WireUse = { kind: 'authority' | 'receive' | 'fetch' | 'checkpoint' | 'settlement' }
type GroupKey = { groupID: string; incarnation: number }
export type ConformanceSourceWireGate = {
  binding: { key: GroupKey; generation: number }
  assertInvocation(use?: WireUse): void
  assertRequest(request: object): void
  onRevoked(listener: (error: Error) => void): () => void
}

let generation = 0

/** Explicit host authority for standalone peer and tunnel fixtures. */
export function createMemorySourceWire(
  key: GroupKey = { groupID: crypto.randomUUID(), incarnation: 1 },
): ConformanceSourceWireGate {
  return createMemorySourceWireAuthority(key).gate
}

export function createMemorySourceWireAuthority(key: GroupKey): {
  gate: ConformanceSourceWireGate
  revoke(error: Error): void
  quiesce(): () => void
} {
  let reason: Error | undefined
  let holds = 0
  const listeners = new Set<(error: Error) => void>()
  const assertInvocation = (use?: WireUse) => {
    if (reason !== undefined) throw reason
    if (holds > 0 && use === undefined) {
      const error = new Error('Source quiesced')
      error.name = 'GroupQuiescedError'
      throw error
    }
  }
  const gate: ConformanceSourceWireGate = Object.freeze({
    binding: Object.freeze({ key: Object.freeze({ ...key }), generation: ++generation }),
    assertInvocation,
    assertRequest(_request) {
      assertInvocation()
    },
    onRevoked(listener) {
      if (reason !== undefined) listener(reason)
      else listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  })
  return {
    gate,
    quiesce() {
      holds++
      let released = false
      return () => {
        if (!released) {
          released = true
          holds--
        }
      }
    },
    revoke(error) {
      if (reason !== undefined) return
      reason = error
      for (const listener of [...listeners]) {
        try {
          listener(error)
        } catch {
          /* Notifications cannot interrupt revocation. */
        }
      }
      listeners.clear()
    },
  }
}

export function testSourceWireQuiesceConformance(params: {
  name: string
  create(): Promise<{
    gate: ConformanceSourceWireGate
    knownRequests: 'classified' | 'ordinary'
    recordUse(request: object, use: WireUse): void
    quiesce(): Promise<() => void>
    close(): Promise<void>
  }>
}): void {
  describe(`${params.name}: quiesce wire`, () => {
    test('an omitted use is refused while quiesced; authority is never refused by quiesce; unknown requests are ordinary', async () => {
      const fixture = await params.create()
      let release: (() => void) | undefined
      try {
        fixture.gate.assertInvocation()
        const checkpoint = {}
        fixture.recordUse(checkpoint, { kind: 'checkpoint' })
        release = await fixture.quiesce()
        const assertRequest = fixture.gate.assertRequest
        if (fixture.knownRequests === 'classified')
          expect(() => assertRequest(checkpoint)).not.toThrow()
        else
          expect(() => assertRequest(checkpoint)).toThrow(
            expect.objectContaining({ name: 'GroupQuiescedError' }),
          )
        expect(() => fixture.gate.assertInvocation()).toThrow(
          expect.objectContaining({ name: 'GroupQuiescedError' }),
        )
        for (const kind of ['authority', 'receive', 'fetch', 'checkpoint', 'settlement'] as const)
          expect(() => fixture.gate.assertInvocation({ kind })).not.toThrow()
        expect(() => fixture.gate.assertRequest({})).toThrow(
          expect.objectContaining({ name: 'GroupQuiescedError' }),
        )
        release()
        fixture.gate.assertInvocation()
      } finally {
        release?.()
        await fixture.close()
      }
    })
  })
}
