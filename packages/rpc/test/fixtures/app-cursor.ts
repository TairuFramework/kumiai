import type { ConformanceAppCursorKey } from '@kumiai/rpc-conformance'
import { createMemoryPeerStoresFixture } from '@kumiai/rpc-testing'

export type MemoryAppCursorStore = ReturnType<typeof createMemoryAppCursorStore>

export function createMemoryAppCursorStore(options: { anchored?: boolean } = {}) {
  const fixture = createMemoryPeerStoresFixture()
  const store = fixture.stores.appCursorStore
  const validate = (key: ConformanceAppCursorKey): void => {
    if (options.anchored && key.authority == null)
      throw new Error('Anchored cursor requires authority')
  }
  const positions = new Map<string, string>()
  const writes = new Map<string, Array<string>>()
  return {
    load: async (key: ConformanceAppCursorKey) => {
      validate(key)
      return store.load(key)
    },
    reopen: async () => (await fixture.reopen()).appCursorStore,
    rejectNext: fixture.rejectCursor,
    save: async (params: ConformanceAppCursorKey & { position: string }) => {
      validate(params)
      await store.save(params)
      positions.set(params.topicID, params.position)
      const log = writes.get(params.topicID) ?? []
      log.push(params.position)
      writes.set(params.topicID, log)
    },
    stored: (topicID: string) => positions.get(topicID) ?? null,
    history: (topicID: string) => [...(writes.get(topicID) ?? [])],
  }
}
