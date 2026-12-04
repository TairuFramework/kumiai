import type { Anchor, AnchorSlot, AnchorStore } from '../../src/anchor.js'

export type MemoryAnchorStore = AnchorStore & {
  stored: () => Anchor | null
  saves: () => number
  captures: () => number
}

export type MemoryAnchorStoreOptions = {
  anchor?: Anchor | null
}

export function createMemoryAnchorStore(options: MemoryAnchorStoreOptions = {}): MemoryAnchorStore {
  let slot: AnchorSlot | null = options.anchor == null ? null : { anchor: options.anchor }
  let saves = 0
  let captures = 0

  return {
    async load() {
      return slot
    },
    async save(next: AnchorSlot) {
      if (next.anchor !== slot?.anchor) captures += 1
      saves += 1
      slot = next
    },
    stored: () => slot?.anchor ?? null,
    saves: () => saves,
    captures: () => captures,
  }
}
