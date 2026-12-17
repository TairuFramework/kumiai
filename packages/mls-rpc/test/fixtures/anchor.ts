import type { ConformanceAnchorSlot } from '@kumiai/rpc-conformance'
import { createMemoryPeerStoresFixture } from '@kumiai/rpc-testing'

type Anchor = ConformanceAnchorSlot['anchor']
export type MemoryAnchorStore = ReturnType<typeof createMemoryAnchorStore>
export type MemoryAnchorStoreOptions = { anchor?: Anchor | null }

export function createMemoryAnchorStore(options: MemoryAnchorStoreOptions = {}) {
  const fixture = createMemoryPeerStoresFixture()
  const store = fixture.stores.anchorStore
  let anchor = options.anchor == null ? null : structuredClone(options.anchor)
  let saves = 0
  let captures = 0
  if (anchor != null) void store.save({ anchor, proved: null })
  return {
    load: () => store.load(),
    reopen: async () => (await fixture.reopen()).anchorStore,
    save: async (next: ConformanceAnchorSlot) => {
      if (
        anchor == null ||
        anchor.epoch !== next.anchor.epoch ||
        anchor.secret.length !== next.anchor.secret.length ||
        anchor.secret.some((byte, index) => byte !== next.anchor.secret[index])
      )
        captures++
      await store.save(next)
      anchor = structuredClone(next.anchor)
      saves++
    },
    stored: () => (anchor == null ? null : structuredClone(anchor)),
    saves: () => saves,
    captures: () => captures,
  }
}
