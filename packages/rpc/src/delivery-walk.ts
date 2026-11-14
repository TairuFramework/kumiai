import type { GroupKey } from './control/types.js'
import type { PendingAppFrame } from './crypto.js'
import { compareLogPositions } from './cursor.js'

export type DeliverySegment = GroupKey & {
  protocol: string
  anchorEpoch: number
  topicID: string
}

export type DeliveryWalk = {
  /** Position is a proven durable completion cursor, never a fetch hint. */
  register(segment: DeliverySegment, position?: string | null): void
  traversed(topicID: string, position: string): void
  /** Fix the head of a validated delivery fetch. Observations withdraw it. */
  fetched(topicID: string, head: string | null): void
  frontier(segment: DeliverySegment): { head: string; complete: boolean } | null
  withdraw(segment: DeliverySegment): void
  observe(topicID: string, position: string, id: string): void
  settled(topicID: string, id: string): void
  forget(topicID: string): void
  eligible(record: PendingAppFrame): boolean
  version(): number
}

type SegmentWalk = {
  segment: DeliverySegment
  position: string | null
  head: string | null | undefined
  unsettled: Map<string, string>
}

export function createDeliveryWalk(): DeliveryWalk {
  const segments = new Map<string, SegmentWalk>()
  let version = 0
  const complete = (walk: SegmentWalk): boolean =>
    walk.head !== undefined &&
    walk.unsettled.size === 0 &&
    (walk.head === null ||
      (walk.position !== null && compareLogPositions(walk.position, walk.head) >= 0))
  const withdraw = (segment: DeliverySegment): void => {
    const walk = segments.get(segment.topicID)
    if (walk === undefined) return
    walk.head = undefined
    version++
  }
  return {
    register: (segment, position = null) => {
      const walk = segments.get(segment.topicID)
      if (walk === undefined) {
        segments.set(segment.topicID, { segment, position, head: undefined, unsettled: new Map() })
        version++
      } else if (position !== null) {
        if (walk.position === null || position > walk.position) {
          walk.position = position
          version++
        }
        // Ingress may run before the durable cursor's asynchronous load returns.
        for (const [id, observed] of walk.unsettled) {
          if (observed <= position) {
            walk.unsettled.delete(id)
            version++
          }
        }
      }
    },
    traversed: (topicID, position) => {
      const walk = segments.get(topicID)
      if (walk !== undefined && (walk.position === null || position > walk.position)) {
        walk.position = position
        version++
      }
    },
    fetched: (topicID, head) => {
      const walk = segments.get(topicID)
      if (walk !== undefined && walk.head === undefined) {
        walk.head = head
        version++
      }
    },
    frontier: (segment) => {
      const walk = segments.get(segment.topicID)
      // An empty validated log needs no head token, but still releases later segments.
      return walk?.head == null ? null : { head: walk.head, complete: complete(walk) }
    },
    withdraw,
    observe: (topicID, position, id) => {
      const walk = segments.get(topicID)
      if (walk === undefined || walk.unsettled.has(id)) return
      walk.unsettled.set(id, position)
      withdraw(walk.segment)
    },
    settled: (topicID, id) => {
      segments.get(topicID)?.unsettled.delete(id)
      // A new saved record also invalidates claims selected before it appeared.
      version++
    },
    forget: (topicID) => {
      if (segments.delete(topicID)) version++
    },
    eligible: (record) => {
      const frame = record.frame
      const own = segments.get(frame.topicID)
      if (own?.position == null || compareLogPositions(own.position, frame.position) < 0)
        return false
      for (const walk of segments.values()) {
        const segment = walk.segment
        if (segment.groupID !== frame.groupID || segment.protocol !== frame.protocol) continue
        if (
          segment.incarnation < frame.incarnation ||
          (segment.incarnation === frame.incarnation && segment.anchorEpoch < frame.segment)
        ) {
          if (!complete(walk)) return false
        } else if (
          segment.topicID === frame.topicID &&
          [...walk.unsettled.values()].some((position) => position < frame.position)
        ) {
          return false
        }
      }
      return true
    },
    version: () => version,
  }
}
