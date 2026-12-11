import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { describe, expect, test } from 'vitest'

export type ConformanceControllerKey = { alg: 'Ed25519'; bytes: Uint8Array }
export type ConformanceAdoptionRecord = {
  publishID: string
  audience: string
  parentNodeID: string
  childNodeID: string
  parentEpoch: number
  signerKey: ConformanceControllerKey | null
  signerIndex: number
  handover: { index: number; successorKey: ConformanceControllerKey } | null
}
export type ConformanceAdoptionObligations = {
  put(record: ConformanceAdoptionRecord): Promise<void>
  list(): Promise<Array<ConformanceAdoptionRecord>>
  clear(publishID: string): Promise<void>
}
export type AdoptionObligationsConformanceParams = {
  label: string
  createStore(): {
    store: ConformanceAdoptionObligations
    restart(): ConformanceAdoptionObligations | Promise<ConformanceAdoptionObligations>
  }
}

export function testAdoptionObligationsConformance(
  params: AdoptionObligationsConformanceParams,
): void {
  describe(`AdoptionObligations conformance - ${params.label}`, () => {
    const record = (): ConformanceAdoptionRecord => ({
      publishID: 'first',
      audience: 'did:key:z6MkiTBz1yKj9FZgJcJu3HNYEXv5p7Q7FYbVwnWDqDTP1QnP',
      parentNodeID: 'ClifitavmaEAEae0I_eGLq3kC-ndFaiPkGVrH3B8JP0',
      childNodeID: '0G1pa4w6HPf50aOyP4Moq28NgWGeCJgCF5weMUlO6wo',
      parentEpoch: 3,
      signerKey: {
        alg: 'Ed25519',
        bytes: hubKeyPairFromSeed(new Uint8Array(32).fill(2)).publicKey,
      },
      signerIndex: 0,
      handover: {
        index: 1,
        successorKey: {
          alg: 'Ed25519',
          bytes: hubKeyPairFromSeed(new Uint8Array(32).fill(3)).publicKey,
        },
      },
    })
    test('isolates nested bytes on insertion and every read across restart', async () => {
      const fixture = params.createStore()
      const value = record()
      const expected = structuredClone(value)
      await fixture.store.put(value)
      value.signerKey?.bytes.fill(7)
      value.handover?.successorKey.bytes.fill(7)
      value.childNodeID = 'changed'
      const reopened = await fixture.restart()
      expect(await reopened.list()).toEqual([expected])
      const listed = await reopened.list()
      listed[0]?.signerKey?.bytes.fill(8)
      listed[0]?.handover?.successorKey.bytes.fill(8)
      listed.splice(0)
      expect(await reopened.list()).toEqual([expected])
    })
    test('keeps multiple records and scopes idempotent clearance to the publish ID', async () => {
      const fixture = params.createStore()
      const first = record()
      const second = { ...record(), publishID: 'second', signerKey: null, handover: null }
      await fixture.store.put(first)
      await fixture.store.put(second)
      await fixture.store.clear('unrelated')
      expect(await fixture.store.list()).toEqual(expect.arrayContaining([first, second]))
      expect(await fixture.store.list()).toHaveLength(2)
      await fixture.store.clear(first.publishID)
      await fixture.store.clear(first.publishID)
      expect(await (await fixture.restart()).list()).toEqual([second])
    })
    test('accepts identical inserts and rejects conflicts without replacing the original', async () => {
      const fixture = params.createStore()
      const { store } = fixture
      const first = record()
      await store.put(first)
      await store.put(structuredClone(first))
      const { signerIndex, ...rest } = first
      await store.put({ ...rest, signerIndex })
      for (const changed of [
        { ...first, childNodeID: 'other' },
        { ...first, parentNodeID: 'other' },
        { ...first, parentEpoch: 4 },
        { ...first, audience: 'did:key:other' },
        { ...first, signerIndex: 1 },
        { ...first, signerKey: null },
        { ...first, handover: null },
        { ...first, signerKey: { alg: 'Ed25519' as const, bytes: new Uint8Array([9]) } },
        {
          ...first,
          handover: {
            index: 2,
            successorKey: {
              alg: 'Ed25519' as const,
              bytes: hubKeyPairFromSeed(new Uint8Array(32).fill(3)).publicKey,
            },
          },
        },
        {
          ...first,
          handover: {
            index: 1,
            successorKey: { alg: 'Ed25519' as const, bytes: new Uint8Array([9]) },
          },
        },
      ]) {
        await expect(store.put(changed)).rejects.toThrow()
        expect(await store.list()).toEqual([first])
        const reopened = await fixture.restart()
        expect(await reopened.list()).toEqual([first])
        await expect(reopened.put(changed)).rejects.toThrow()
        expect(await (await fixture.restart()).list()).toEqual([first])
        await reopened.put(structuredClone(first))
        expect(await reopened.list()).toEqual([first])
        await expect(reopened.put(changed)).rejects.toThrow()
        expect(await reopened.list()).toEqual([first])
        expect(await (await fixture.restart()).list()).toEqual([first])
      }
    })
  })
}
