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
  /** Null preserves an in-doubt segment without inventing an anchor epoch. */
  segmentAnchorEpoch: number | null
  topicID: string
  evicted: Array<number>
  occurrences: Map<string, Occurrence>
}

export type ObligationSegment = {
  anchorEpoch: number | null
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
  heldFrames?: Array<HeldAppFrame>
}): Array<Obligation> {
  const { report, relevantProtocols } = params
  if (report.evicted.length === 0) return []
  const segments: Array<ObligationSegment> = [...params.segments]
  for (const frame of params.heldFrames ?? []) {
    if (frame.segment !== null) continue
    segments.push({
      anchorEpoch: null,
      departedAt: null,
      topics: new Map([[frame.protocol, frame.topicID]]),
      inDoubt: true,
    })
  }
  const obligations: Array<Obligation> = []
  for (const segment of segments) {
    const { anchorEpoch, departedAt } = segment
    const inDoubt =
      anchorEpoch === null ||
      segment.inDoubt === true ||
      !Number.isSafeInteger(anchorEpoch) ||
      (departedAt !== null && (!Number.isSafeInteger(departedAt) || departedAt <= anchorEpoch))
    if (
      !inDoubt &&
      anchorEpoch !== null &&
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

export function obligationKey(obligation: Obligation): string {
  const { key, lifecycleGeneration, transition, protocol, segmentAnchorEpoch, topicID } = obligation
  return JSON.stringify([
    key.groupID,
    key.incarnation,
    lifecycleGeneration,
    transition,
    protocol,
    segmentAnchorEpoch,
    topicID,
  ])
}

export function createObligationSet(identifyFrame: typeof frameID = frameID): ObligationSet {
  const obligations = new Map<string, Obligation>()
  let version = 0
  const add = (occurrence: Occurrence): void => {
    let id: string | undefined
    let added = false
    for (const obligation of obligations.values()) {
      if (
        obligation.topicID !== occurrence.topicID ||
        (occurrence.epoch !== null && !obligation.evicted.includes(occurrence.epoch))
      )
        continue
      // Position alone cannot identify conflicting ciphertext returned by an untrusted hub.
      id ??= JSON.stringify([
        occurrence.position,
        identifyFrame(occurrence.topicID, occurrence.bytes),
      ])
      if (obligation.occurrences.has(id)) continue
      obligation.occurrences.set(id, occurrence)
      added = true
    }
    if (added) version++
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
        const id = obligationKey(obligation)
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
