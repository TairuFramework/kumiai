import type { AppCursorStore } from '../../src/app-cursor.js'

export type MemoryAppCursorStore = AppCursorStore & {
  stored: (topicID: string) => string | null
  history: (topicID: string) => Array<string>
}

export function createMemoryAppCursorStore(): MemoryAppCursorStore {
  const positions = new Map<string, string>()
  const writes = new Map<string, Array<string>>()

  return {
    async load(topicID: string) {
      return positions.get(topicID) ?? null
    },
    async save({ topicID, position }) {
      const held = positions.get(topicID)
      if (held != null && position < held) {
        throw new Error(`app cursor for ${topicID} may not move back from ${held} to ${position}`)
      }
      positions.set(topicID, position)
      const log = writes.get(topicID)
      if (log == null) writes.set(topicID, [position])
      else log.push(position)
    },
    stored: (topicID) => positions.get(topicID) ?? null,
    history: (topicID) => [...(writes.get(topicID) ?? [])],
  }
}
