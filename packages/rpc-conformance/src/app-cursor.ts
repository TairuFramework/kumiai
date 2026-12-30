import { describe, expect, test } from 'vitest'

export type ConformanceAppCursorKey = {
  source: string
  topicID: string
  authority?: { audience: string; chainID: string; nodeID: string }
}

export type ConformanceAppCursorStore = {
  load(key: ConformanceAppCursorKey): Promise<string | null>
  save(params: ConformanceAppCursorKey & { position: string }): Promise<void>
}

export type AppCursorStoreConformanceParams = {
  label: string
  createFixture(): Promise<{
    store: ConformanceAppCursorStore
    reopen(): Promise<ConformanceAppCursorStore>
    rejectNext(params: { landed: boolean }): void
  }>
}

export function testAppCursorStoreConformance(params: AppCursorStoreConformanceParams): void {
  describe(`AppCursorStore conformance — ${params.label}`, () => {
    test('app cursor namespaces isolate source topic audience chain and node', async () => {
      const fixture = await params.createFixture()
      const { store } = fixture
      const exactKey = {
        source: 'hub:one',
        topicID: 'topic',
        authority: { audience: 'audience', chainID: 'chain', nodeID: 'node' },
      }
      const position = '000000000001'
      expect(await store.load(exactKey)).toBeNull()
      await store.save({ ...exactKey, position })
      for (const otherKey of [
        { ...exactKey, source: 'hub:two' },
        { ...exactKey, topicID: 'other' },
        ...['audience', 'chainID', 'nodeID'].map((field) => ({
          ...exactKey,
          authority: { ...exactKey.authority, [field]: 'other' },
        })),
        { source: exactKey.source, topicID: exactKey.topicID },
      ])
        expect(await store.load(otherKey)).toBeNull()
      const reopened = await fixture.reopen()
      expect(await reopened.load(exactKey)).toBe(position)
      const unanchored = { source: 'loopback:one', topicID: 'topic' }
      await store.save({ ...unanchored, position })
      expect(await reopened.load(unanchored)).toBe(position)
      for (const landed of [false, true]) {
        const next = landed ? '000000000003' : '000000000002'
        fixture.rejectNext({ landed })
        await expect(store.save({ ...exactKey, position: next })).rejects.toThrow()
        const reopenedStore = await fixture.reopen()
        expect(await reopenedStore.load(exactKey)).toBe(landed ? next : position)
      }
    })
  })
}
