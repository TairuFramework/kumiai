import { cloneValue } from './memory-control-store.js'
import type {
  ConformanceAppDrainExemption,
  ConformanceAppDrainNotice,
  ConformancePendingDrain,
} from './pending-group-crypto.js'

/** In-memory atomic pending-store participant for portable consumer fixtures. */
export function createPendingDrainDouble(
  params: {
    key?: { groupID: string; incarnation: number }
    records?: Map<string, { frame: { topicID: string; position: string } }>
    committed?(): void
    /** Retained applied commits from the fixture control store, not decision tombstones. */
    appliedTransitions?(): Iterable<string> | Promise<Iterable<string>>
  } = {},
) {
  let exemptions = new Map<string, ConformanceAppDrainExemption>()
  const adopted = new Map<string, Array<ConformanceAppDrainExemption>>()
  const notices = new Map<string, ConformanceAppDrainNotice>()
  const done = new Map<
    string,
    { frameID: string; topicID: string; position: string; notice?: ConformanceAppDrainNotice }
  >()
  const cursors = new Map<string, string>()
  let fail = false
  const port: ConformancePendingDrain = {
    async abandon(input) {
      const owned = cloneValue(input)
      const { drop } = owned
      const exemption = owned.exemption ?? owned.notice.exemption
      const rowFree = owned.exemption === undefined
      const payload: ConformanceAppDrainNotice = owned.notice ?? { id: exemption.id, exemption }
      if (
        params.key === undefined ||
        exemption.key.groupID !== params.key.groupID ||
        exemption.key.incarnation !== params.key.incarnation
      )
        throw new Error('Exemption source key mismatch')
      if (
        (rowFree && (drop === undefined || exemption.cause !== 'drop-frame')) ||
        (drop !== undefined) !== (exemption.cause === 'drop-frame') ||
        (drop !== undefined &&
          (exemption.scope.kind !== 'occurrence' ||
            exemption.scope.frameID !== drop.frameID ||
            exemption.scope.topicID !== drop.topicID ||
            exemption.scope.position !== drop.position))
      )
        throw new Error('Drop must match its drop-frame exemption')
      if (
        exemption.scope.kind === 'source' &&
        JSON.stringify(exemption.scope.key) !== JSON.stringify(exemption.key)
      )
        throw new Error('Exemption source key mismatch')
      const previous = exemptions.get(exemption.id)
      const notice = notices.get(exemption.id)
      if (
        (previous !== undefined && JSON.stringify(previous) !== JSON.stringify(exemption)) ||
        (notice !== undefined && JSON.stringify(notice.exemption) !== JSON.stringify(exemption))
      )
        throw new Error('Conflicting app drain exemption')
      if (rowFree && (payload.id !== exemption.id || exemption.transition !== null))
        throw new Error('Invalid drop notice')
      const receipt = [...done.values()].find((row) => row.notice?.id === exemption.id)?.notice
      if (receipt !== undefined) {
        if (JSON.stringify(receipt) !== JSON.stringify(payload))
          throw new Error('Conflicting app drain exemption')
        return
      }
      const consumed = exemption.transition === null ? undefined : adopted.get(exemption.transition)
      if (consumed !== undefined) {
        if (!consumed.some((row) => JSON.stringify(row) === JSON.stringify(exemption)))
          throw new Error('Conflicting app drain exemption')
        return
      }
      if (previous !== undefined || notice !== undefined) return
      if ([...adopted.values()].some((rows) => rows.some((row) => row.id === exemption.id)))
        throw new Error('Conflicting app drain exemption')
      if (
        exemption.transition !== null &&
        [...((await params.appliedTransitions?.()) ?? [])].includes(exemption.transition)
      )
        throw new Error('App drain transition already adopted')
      if (drop !== undefined && params.records === undefined)
        throw new Error('Drop requires atomic pending-record participant')
      if (drop !== undefined && (drop.position.length === 0 || drop.position.length > 64))
        throw new Error('Invalid drop position')
      if (
        drop !== undefined &&
        [...(params.records?.values() ?? [])].some(
          (row) => row.frame.topicID === drop.topicID && row.frame.position < drop.position,
        )
      )
        throw new Error('Drop would skip earlier application records')
      const staged = new Map(exemptions)
      if (owned.exemption !== undefined) staged.set(exemption.id, owned.exemption)
      if (fail) {
        fail = false
        throw new Error('Fault after first row write')
      }
      exemptions = staged
      if (previous === undefined) notices.set(exemption.id, payload)
      if (drop !== undefined) {
        done.set(JSON.stringify([drop.topicID, drop.position, drop.frameID]), {
          ...drop,
          ...(rowFree ? { notice: payload } : {}),
        })
        const record = params.records?.get(drop.frameID)
        if (record?.frame.topicID === drop.topicID && record.frame.position === drop.position)
          params.records?.delete(drop.frameID)
        const cursor = cursors.get(drop.topicID)
        if (cursor === undefined || cursor < drop.position) cursors.set(drop.topicID, drop.position)
      }
      params.committed?.()
    },
    async exemptions(key) {
      if (
        params.key === undefined ||
        key.groupID !== params.key.groupID ||
        key.incarnation !== params.key.incarnation
      )
        throw new Error('Exemption source key mismatch')
      return cloneValue(
        [...exemptions.values()].filter(
          (row) => row.key.groupID === key.groupID && row.key.incarnation === key.incarnation,
        ),
      )
    },
    async listAppDrainNotices() {
      return cloneValue([...notices.values()])
    },
    async ackAppDrainNotice(id) {
      if (notices.delete(id)) params.committed?.()
    },
  }
  return {
    ...port,
    adoptedTransitionCount: () => adopted.size,
    done: (frame: { id: string; topicID: string; position: string }) =>
      done.has(JSON.stringify([frame.topicID, frame.position, frame.id])),
    cursor: async (topicID: string) => cursors.get(topicID) ?? null,
    failAfterFirstWrite: () => {
      fail = true
    },
    /** Called in the fixture's adopting write, before publication of its new state. */
    adoptTransition(transition: string) {
      const removed = [...exemptions.values()].filter((row) => row.transition === transition)
      if (removed.length === 0) {
        if (params.appliedTransitions === undefined)
          throw new Error('Adoption requires fixture applied-transition inventory')
        return
      }
      for (const row of removed) exemptions.delete(row.id)
      adopted.set(transition, removed)
    },
  }
}
