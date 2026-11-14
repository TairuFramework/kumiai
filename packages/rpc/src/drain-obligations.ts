import type { StoredMessage } from '@kumiai/hub-protocol'

import type { EvictionReport } from './admission.js'
import { frameID, type HeldAppFrame } from './app-lane.js'
import type { GroupKey } from './control/types.js'
import type { OpenOnceEntry } from './open-once.js'

export type Occurrence = {
  topicID: string
  position: string
  bytes: Uint8Array
  epoch: number | null
}

export type Obligation = {
  key: GroupKey
  lifecycleGeneration: number
  transition: string
  protocol: string
  segmentAnchorEpoch: number
  topicID: string
  evicted: Array<number>
  occurrences: Map<string, Occurrence>
}

export type ObligationSegment = {
  anchorEpoch: number
  departedAt: number | null
  topics: Map<string, string>
  inDoubt?: boolean
}

export type ObligationInventory = {
  obligations: Array<Obligation>
  heldFrames: Array<HeldAppFrame>
  openOnce: Array<OpenOnceEntry>
  unmatchedPending: Array<StoredMessage>
  frameEpoch(bytes: Uint8Array): number | null
}

export type ObligationSet = {
  version(): number
  add(occurrence: Occurrence): void
  observe(message: StoredMessage, epoch: number | null): void
  seed(inventory: ObligationInventory): void
  open(): Array<Obligation>
}

export function enumerateObligations(params: {
  report: EvictionReport
  relevantProtocols: Set<string>
  segments: Array<ObligationSegment>
}): Array<Obligation> {
  const { report, relevantProtocols, segments } = params
  if (report.evicted.length === 0) return []
  const obligations: Array<Obligation> = []
  for (const segment of segments) {
    const { anchorEpoch, departedAt } = segment
    const inDoubt =
      segment.inDoubt === true ||
      !Number.isSafeInteger(anchorEpoch) ||
      (departedAt !== null && (!Number.isSafeInteger(departedAt) || departedAt <= anchorEpoch))
    if (
      !inDoubt &&
      !report.evicted.some(
        (epoch) => epoch >= anchorEpoch && (departedAt === null || epoch < departedAt),
      )
    )
      continue
    for (const [protocol, topicID] of segment.topics) {
      if (!relevantProtocols.has(protocol)) continue
      obligations.push({
        key: { ...report.key },
        lifecycleGeneration: report.lifecycleGeneration,
        transition: report.transition,
        protocol,
        segmentAnchorEpoch: anchorEpoch,
        topicID,
        evicted: [...report.evicted],
        occurrences: new Map(),
      })
    }
  }
  return obligations
}

export function createObligationSet(): ObligationSet {
  const obligations = new Map<string, Obligation>()
  let version = 0
  const add = (occurrence: Occurrence): void => {
    let id: string | undefined
    for (const obligation of obligations.values()) {
      if (
        obligation.topicID !== occurrence.topicID ||
        (occurrence.epoch !== null && !obligation.evicted.includes(occurrence.epoch))
      )
        continue
      // Position alone cannot identify conflicting ciphertext returned by an untrusted hub.
      id ??= JSON.stringify([occurrence.position, frameID(occurrence.topicID, occurrence.bytes)])
      obligation.occurrences.set(id, occurrence)
    }
    // Even a repeated relevant observation invalidates a previously issued coverage token.
    if (id !== undefined) version++
  }
  const observe = (message: StoredMessage, epoch: number | null): void => {
    if (message.logPosition == null) return
    add({ topicID: message.topicID, position: message.logPosition, bytes: message.payload, epoch })
  }
  return {
    version: () => version,
    add,
    observe,
    seed: (inventory) => {
      for (const obligation of inventory.obligations) {
        const { key, lifecycleGeneration, transition, protocol, segmentAnchorEpoch, topicID } =
          obligation
        const id = JSON.stringify([
          key.groupID,
          key.incarnation,
          lifecycleGeneration,
          transition,
          protocol,
          segmentAnchorEpoch,
          topicID,
        ])
        if (!obligations.has(id)) {
          obligations.set(id, obligation)
          version++
        }
      }
      const seed = (topicID: string, position: string, bytes: Uint8Array): void => {
        if (![...obligations.values()].some((obligation) => obligation.topicID === topicID)) return
        add({ topicID, position, bytes, epoch: inventory.frameEpoch(bytes) })
      }
      for (const frame of inventory.heldFrames) seed(frame.topicID, frame.position, frame.bytes)
      for (const entry of inventory.openOnce) seed(entry.topicID, entry.logPosition, entry.bytes)
      for (const message of inventory.unmatchedPending) {
        if (message.logPosition != null) seed(message.topicID, message.logPosition, message.payload)
      }
    },
    open: () => [...obligations.values()],
  }
}
