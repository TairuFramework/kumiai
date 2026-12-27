import { normalizeDID } from '@kokuin/token'
import { encodeHubStatement } from '@kumiai/hub-chain'
import { getHubErrorReason } from '@kumiai/hub-protocol'
import type { HubChainCapability, HubChainInfo } from '@kumiai/hub-tunnel'
import { fromB64U } from '@sozai/codec'

import { ControllerMismatchError, RollbackSuspectedError } from './adoption-errors.js'
import type {
  AdoptionRecord,
  AdoptionResult,
  ControllerKey,
  CreateAdoptionCoordinatorParams,
  SecurityNotice,
} from './adoption-types.js'
import { CONTROLLER_KEY_ALGORITHM } from './adoption-types.js'
import {
  canonicalID,
  protocol,
  requestedNodes,
  safeIndex,
  sameKey,
  validateInfo,
  validateLocal,
  validateRecord,
} from './adoption-validation.js'
import type { HubController } from './crypto.js'

export type AdoptionCandidate = {
  record: AdoptionRecord
  chain: HubChainCapability
  controllerKey: ControllerKey | null
  controllerIndex: number
  controllerSeq: number
  childState: string
  statement: Uint8Array
}
export type AdoptionCheckResult = AdoptionResult & {
  owed: Array<AdoptionCandidate>
  records: Array<AdoptionRecord>
  unresolved: boolean
}
export type AdoptionCheckParams = {
  params: CreateAdoptionCoordinatorParams
  genesisKey: ControllerKey
  chainID: string
  signal: AbortSignal
  notices: Array<SecurityNotice>
  observeRecords: (records: Array<AdoptionRecord>) => void
  publishID?: string
  reportOtherHub?: boolean
}
export async function checkAdoption({
  params,
  genesisKey,
  chainID,
  signal,
  notices,
  observeRecords,
  reportOtherHub = false,
  publishID,
}: AdoptionCheckParams): Promise<AdoptionCheckResult> {
  const chain = params.chain()
  if (chain == null) {
    return protocol('Missing adoption chain capability')
  }
  const audience = normalizeDID(chain.audience)
  const context = { groupID: params.groupID, chainID, audience }
  const fresh = () => {
    if (signal.aborted) throw signal.reason
    if (params.chain() !== chain || normalizeDID(chain.audience) !== audience)
      protocol('Adoption audience or capability changed')
  }
  const notice = (value: SecurityNotice) => {
    notices.push(value)
  }
  const rollback = (position: { nodeID: string; epoch: number }): never => {
    notice({ ...context, kind: 'rollbackSuspected', ...position })
    throw new RollbackSuspectedError(position)
  }
  const proof = async () => {
    const proved = structuredClone(await params.readProved())
    fresh()
    if (proved === undefined) protocol('Missing persisted proved position result')
    if (proved != null) {
      if (typeof proved.audience !== 'string' || proved.audience.length === 0)
        protocol('Invalid proved audience')
      canonicalID(proved.chainID)
      canonicalID(proved.nodeID)
      safeIndex(proved.epoch)
    }
    if (proved == null || normalizeDID(proved.audience) !== audience || proved.chainID !== chainID)
      return null
    return proved
  }
  const unknown = async (position: { nodeID: string; epoch: number }) => {
    const proved = await proof()
    if (proved == null) return
    if (proved.nodeID === position.nodeID) rollback(position)
    const info = await lookup([proved.nodeID])
    if (requestedNodes(info, [proved.nodeID]).get(proved.nodeID)?.state === null) rollback(position)
  }
  const lookup = async (nodes?: Array<string>): Promise<HubChainInfo> => {
    fresh()
    const info = structuredClone(await chain.info({ chainID, ...(nodes == null ? {} : { nodes }) }))
    fresh()
    validateInfo(info, genesisKey.bytes)
    return info
  }
  const mismatch = (info: HubChainInfo, local: HubController | null): never => {
    notice({
      ...context,
      kind: 'controllerMismatch',
      hubIndex: info.controllerIndex,
      localIndex: local?.index ?? 0,
      hubKey:
        info.controllerKey == null
          ? null
          : { alg: CONTROLLER_KEY_ALGORITHM, bytes: info.controllerKey.slice() },
      localKey: local == null ? null : { alg: CONTROLLER_KEY_ALGORITHM, bytes: local.key.slice() },
    })
    throw new ControllerMismatchError({
      hubIndex: info.controllerIndex,
      localIndex: local?.index ?? 0,
    })
  }
  const compare = (info: HubChainInfo, local: HubController | null): void => {
    validateLocal(local)
    if (
      local != null &&
      (local.history.length !== local.index + 1 || !sameKey(local.history[local.index], local.key))
    )
      mismatch(info, local)
    if (local == null || info.controllerKey == null) {
      if (local !== null || info.controllerKey !== null) mismatch(info, local)
      return
    }
    if (
      info.controllerIndex > local.index ||
      !sameKey(info.controllerKey, local.history[info.controllerIndex])
    )
      mismatch(info, local)
  }
  const evidence = ({
    record,
    info,
    local,
  }: {
    record: AdoptionRecord
    info: HubChainInfo
    local: HubController | null
  }) => {
    compare(info, local)
    if (record.signerKey === null) {
      if (local !== null) mismatch(info, local)
    } else if (local == null || !sameKey(record.signerKey.bytes, local.history[record.signerIndex]))
      mismatch(info, local)
    if (
      record.handover != null &&
      !sameKey(record.handover.successorKey.bytes, local?.history[record.handover.index])
    )
      mismatch(info, local)
  }
  const initial = structuredClone(await params.obligations.list())
  fresh()
  observeRecords(initial.filter((record) => record.audience === audience))
  if (publishID == null) {
    await params.journal.get()
    fresh()
    await params.replayJournal({ signal })
    fresh()
  }
  let rounds = 0
  const catchUp = async () => {
    const outcome = await params.catchUp({ signal: signal })
    fresh()
    rounds++
    return outcome
  }
  if (publishID == null && (await catchUp()) === 'stranded') {
    return {
      state: 'stranded',
      pending: (await params.obligations.list()).length,
      owed: [],
      records: [],
      unresolved: false,
    }
  }
  const readRecords = async () => {
    const records = structuredClone(await params.obligations.list())
    fresh()
    for (const record of records) {
      if (record.audience === audience) validateRecord(record)
    }
    if (
      new Set(
        records.filter((record) => record.audience === audience).map((record) => record.publishID),
      ).size !== records.filter((record) => record.audience === audience).length
    )
      protocol('Duplicate adoption publish ID')
    const refused = new Set((await params.journal.listRefused()).map((entry) => entry.publishID))
    fresh()
    const settled = records.filter((record) => !refused.has(record.publishID))
    observeRecords(settled.filter((record) => record.audience === audience))
    return settled
  }
  let records = await readRecords()
  if (reportOtherHub) {
    for (const record of records.filter((value) => value.audience !== audience)) {
      notice({
        ...context,
        kind: 'controllerAdoptionPending',
        publishID: record.publishID,
        parentNodeID: record.parentNodeID,
        childNodeID: record.childNodeID,
        controllerKey: null,
        reason: 'otherHub',
      })
    }
  }
  records = records.filter((record) => record.audience === audience)
  let group: HubChainInfo
  try {
    group = await lookup()
  } catch (error) {
    if (getHubErrorReason(error) !== 'NODE_UNKNOWN') throw error
    const proved = await proof()
    if (proved != null) rollback(proved)
    for (const record of records) {
      notice({
        ...context,
        kind: 'controllerAdoptionPending',
        publishID: record.publishID,
        parentNodeID: record.parentNodeID,
        childNodeID: record.childNodeID,
        controllerKey: null,
        reason: 'failed',
      })
    }
    return { state: 'blocked', pending: records.length, owed: [], records, unresolved: true }
  }
  let local = structuredClone(await params.mls.hubController())
  fresh()
  const align = async (info: HubChainInfo): Promise<'complete' | 'stranded'> => {
    group = info
    while (
      local != null &&
      group.controllerKey != null &&
      group.controllerIndex > local.index &&
      rounds < 3
    ) {
      if ((await catchUp()) === 'stranded') return 'stranded'
      records = (await readRecords()).filter((record) => record.audience === audience)
      group = await lookup()
      local = structuredClone(await params.mls.hubController())
      fresh()
    }
    compare(group, local)
    return 'complete'
  }
  if ((await align(group)) === 'stranded') {
    return { state: 'stranded', pending: records.length, owed: [], records, unresolved: false }
  }
  const clears: Array<string> = []
  const cleared = new Set<string>()
  const clear = async (record: AdoptionRecord) => {
    fresh()
    await params.obligations.clear(record.publishID)
    fresh()
    cleared.add(record.publishID)
    observeRecords(records.filter((value) => !cleared.has(value.publishID)))
  }
  const owed: Array<AdoptionCandidate> = []
  let unresolved = false
  const defer = (record: AdoptionRecord) => {
    unresolved = true
    notice({
      ...context,
      kind: 'controllerAdoptionPending',
      publishID: record.publishID,
      parentNodeID: record.parentNodeID,
      childNodeID: record.childNodeID,
      controllerKey: null,
      reason: 'failed',
    })
  }
  for (let index = 0; index < records.length; index++) {
    const record = records[index]
    if (record == null) protocol('Missing adoption record')
    if (publishID != null && record.publishID !== publishID) continue
    const ids = [record.parentNodeID, record.childNodeID]
    let info: HubChainInfo
    try {
      info = await lookup(ids)
    } catch (error) {
      if (getHubErrorReason(error) !== 'NODE_UNKNOWN') throw error
      await unknown({ nodeID: record.parentNodeID, epoch: record.parentEpoch })
      await unknown({ nodeID: record.childNodeID, epoch: record.parentEpoch + 1 })
      defer(record)
      continue
    }
    local = structuredClone(await params.mls.hubController())
    fresh()
    if (
      info.controllerIndex > group.controllerIndex ||
      (local != null && info.controllerIndex > local.index && rounds < 3)
    ) {
      if ((await align(info)) === 'stranded') {
        return { state: 'stranded', pending: records.length, owed: [], records, unresolved: false }
      }
      clears.length = 0
      owed.length = 0
      unresolved = false
      index = -1
      continue
    }
    compare(info, local)
    const nodes = requestedNodes(info, ids)
    const parent = nodes.get(record.parentNodeID)
    const child = nodes.get(record.childNodeID)
    if (parent == null || child == null) protocol('Missing adoption node status')
    if (
      parent.state === 'dead' ||
      (parent.state === 'superseded' && parent.adoptedChild !== record.childNodeID)
    ) {
      await clear(record)
      if (parent.state === 'superseded')
        notice({
          ...context,
          kind: 'forkDetected',
          parentNodeID: record.parentNodeID,
          childNodeID: record.childNodeID,
          adoptedChildNodeID: parent.adoptedChild,
        })
      notice({ ...context, kind: 'superseded', nodeID: record.parentNodeID })
      continue
    }
    if (parent.state === null) {
      await unknown({ nodeID: record.parentNodeID, epoch: record.parentEpoch })
      if (child.state === null)
        await unknown({ nodeID: record.childNodeID, epoch: record.parentEpoch + 1 })
      defer(record)
      continue
    }
    if (parent.state === 'superseded') {
      evidence({ record, info, local })
      clears.push(record.publishID)
      continue
    }
    if (child.state === null) {
      const journal = structuredClone(await params.journal.get())
      fresh()
      if (journal?.publishID === record.publishID) {
        await unknown({ nodeID: record.childNodeID, epoch: record.parentEpoch + 1 })
        defer(record)
        continue
      }
      const proved = await proof()
      if (proved != null && proved.epoch >= record.parentEpoch + 1) {
        const provedInfo = await lookup([proved.nodeID])
        if (requestedNodes(provedInfo, [proved.nodeID]).get(proved.nodeID)?.state === null)
          rollback(proved)
        info = await lookup(ids)
        local = structuredClone(await params.mls.hubController())
        fresh()
        if (
          info.controllerIndex > group.controllerIndex ||
          (local != null && info.controllerIndex > local.index && rounds < 3)
        ) {
          if ((await align(info)) === 'stranded')
            return {
              state: 'stranded',
              pending: records.length,
              owed: [],
              records,
              unresolved: false,
            }
          clears.length = 0
          owed.length = 0
          unresolved = false
          index = -1
          continue
        }
        compare(info, local)
        const latestNodes = requestedNodes(info, ids)
        if (
          proved.nodeID === record.childNodeID ||
          latestNodes.get(record.childNodeID)?.state !== null ||
          latestNodes.get(record.parentNodeID)?.state !== 'live'
        ) {
          defer(record)
          continue
        }
      }
      evidence({ record, info, local })
      clears.push(record.publishID)
      continue
    }
    evidence({ record, info, local })
    safeIndex(info.controllerSeq + 1)
    owed.push({
      record: structuredClone(record),
      chain,
      controllerKey:
        info.controllerKey == null
          ? null
          : { alg: CONTROLLER_KEY_ALGORITHM, bytes: info.controllerKey.slice() },
      controllerIndex: info.controllerIndex,
      controllerSeq: info.controllerSeq,
      childState: child.state,
      statement: encodeHubStatement({
        kind: 'controllerAdoption',
        chainID: fromB64U(chainID),
        parent: fromB64U(record.parentNodeID),
        child: fromB64U(record.childNodeID),
        seq: info.controllerSeq + 1,
      }),
    })
  }
  for (const publishID of clears) {
    const record = records.find((value) => value.publishID === publishID)
    if (record == null) protocol('Missing adoption record')
    await clear(record)
  }
  return {
    state: 'ready',
    pending: records.filter((record) => !cleared.has(record.publishID)).length,
    owed,
    records: records.filter((record) => !cleared.has(record.publishID)),
    unresolved,
  }
}
