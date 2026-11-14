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
  /** Retained sealed IDs cannot be settled by a missing hub position. */
  traversed(topicID: string, position: string, retained?: ReadonlySet<string>): void
  /** Fix the head of a validated delivery fetch. Observations withdraw it. */
  fetched(topicID: string, head: string | null): void
  frontier(segment: DeliverySegment): { head: string | null; complete: boolean } | null
  withdraw(segment: DeliverySegment): void
  observe(topicID: string, position: string, id: string): void
  settled(topicID: string, id: string): void
  forget(topicID: string): void
  topics(): Array<string>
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
    if (walk === undefined || walk.head === undefined) return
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
        if (walk.position === null || compareLogPositions(position, walk.position) > 0) {
          walk.position = position
          version++
        }
        // Ingress may run before the durable cursor's asynchronous load returns.
        for (const [id, observed] of walk.unsettled) {
          if (compareLogPositions(observed, position) <= 0) {
            walk.unsettled.delete(id)
            version++
          }
        }
      }
    },
    traversed: (topicID, position, retained) => {
      const walk = segments.get(topicID)
      if (
        walk !== undefined &&
        (walk.position === null || compareLogPositions(position, walk.position) > 0)
      ) {
        walk.position = position
        version++
      }
      if (walk === undefined) return
      for (const [id, observed] of walk.unsettled) {
        if (compareLogPositions(observed, position) <= 0 && !retained?.has(id)) {
          walk.unsettled.delete(id)
          version++
        }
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
      return walk?.head === undefined ? null : { head: walk.head, complete: complete(walk) }
    },
    withdraw,
    observe: (topicID, position, id) => {
      const walk = segments.get(topicID)
      if (walk === undefined || walk.unsettled.has(id)) return
      walk.unsettled.set(id, position)
      walk.head = undefined
      version++
    },
    settled: (topicID, id) => {
      if (segments.get(topicID)?.unsettled.delete(id)) version++
    },
    forget: (topicID) => {
      if (segments.delete(topicID)) version++
    },
    topics: () => [...segments.keys()],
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
          [...walk.unsettled.values()].some(
            (position) => compareLogPositions(position, frame.position) < 0,
          )
        ) {
          return false
        }
      }
      return true
    },
    version: () => version,
  }
}
