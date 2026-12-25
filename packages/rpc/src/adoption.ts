import { normalizeDID } from '@kokuin/token'
import { deriveChainID } from '@kumiai/hub-chain'
import { getHubErrorReason, NodeUnknownError } from '@kumiai/hub-protocol'
import { toB64U } from '@sozai/codec'

import {
  type AdoptionCandidate,
  type AdoptionCheckResult,
  checkAdoption,
} from './adoption-check.js'
import {
  AdoptionProtocolError,
  AdoptionSignerError,
  ControllerMismatchError,
  RollbackSuspectedError,
} from './adoption-errors.js'
import { createAdoptionSchedule } from './adoption-schedule.js'
import { pendingAdoption, sameCandidate, signAdoption } from './adoption-signing.js'
import type {
  AdoptionCoordinator,
  AdoptionRecord,
  AdoptionResult,
  AdoptionState,
  AdoptionTrigger,
  CreateAdoptionCoordinatorParams,
  SecurityNotice,
} from './adoption-types.js'
import { sameKey, sameRecord, validateKey } from './adoption-validation.js'
import { notifyHost } from './host-notice.js'

type AdoptionPass = {
  trigger: AdoptionTrigger
  owed: Array<AdoptionCandidate>
  attempted: Set<string>
  pending: Set<string>
}
type AdoptionRequest = { candidate: AdoptionCandidate; abort: AbortController }

export function createAdoptionCoordinator(
  params: CreateAdoptionCoordinatorParams,
): AdoptionCoordinator {
  validateKey(params.genesisKey)
  const genesisKey = structuredClone(params.genesisKey)
  const chainID = toB64U(deriveChainID(genesisKey.bytes))
  const abort = new AbortController()
  const active = new Set<Promise<unknown>>()
  const emitted = new Map<string | null, Map<SecurityNotice['kind'], string>>()
  const faults = new Map<string, AdoptionCandidate>()
  let observedRecords: Array<AdoptionRecord> = []
  let state: AdoptionState = 'reconciling'
  let latest: AdoptionCheckResult | undefined
  let securityBlock = false
  let recoveryPending = false
  let retry = false
  let pass: AdoptionPass | undefined
  let open: AdoptionRequest | undefined
  let working = false
  let hostRequested = false
  let checking = false
  const disposed: AdoptionCheckResult = {
    state: 'disposed',
    pending: 0,
    records: [],
    owed: [],
    unresolved: false,
  }
  const schedule = createAdoptionSchedule({
    run: async () => {
      try {
        await reconcile({ trigger: 'timer' })
      } catch (error) {
        report(error, 'timer')
      }
    },
  })
  const dispose = () => {
    state = 'disposed'
    abort.abort()
    open?.abort.abort()
    schedule.cancel()
    params.signal?.removeEventListener('abort', dispose)
  }
  if (params.signal?.aborted) dispose()
  else params.signal?.addEventListener('abort', dispose, { once: true })

  function track<T>(promise: Promise<T>): Promise<T> {
    active.add(promise)
    void promise.then(
      () => active.delete(promise),
      () => active.delete(promise),
    )
    return promise
  }

  function report(error: unknown, trigger: AdoptionTrigger): void {
    if (!abort.signal.aborted) notifyHost(params.onError, { error, trigger })
  }

  function enterLane<T>(work: () => Promise<T>): Promise<T> {
    try {
      return params.runInLane(work)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  function deliver(notices: Array<SecurityNotice>): void {
    if (abort.signal.aborted) return
    for (const value of notices) {
      if (
        value.kind === 'controllerAdoptionPending' ||
        value.kind === 'superseded' ||
        value.kind === 'forkDetected'
      ) {
        notifyHost(params.onSecurityNotice, structuredClone(value))
        continue
      }
      const fingerprint = JSON.stringify(value)
      const record = observedRecords.find(
        (record) =>
          ('parentNodeID' in value && record.parentNodeID === value.parentNodeID) ||
          ('nodeID' in value &&
            [record.parentNodeID, record.childNodeID].includes(value.nodeID ?? '')),
      )
      const key = record?.publishID ?? null
      let conditions = emitted.get(key)
      if (conditions == null) {
        conditions = new Map()
        emitted.set(key, conditions)
      }
      if (conditions.get(value.kind) !== fingerprint) {
        conditions.set(value.kind, fingerprint)
        notifyHost(params.onSecurityNotice, structuredClone(value))
      }
    }
  }

  function observeRecords(records: Array<AdoptionRecord>): void {
    observedRecords = records
    const ids = new Set(records.map((record) => record.publishID))
    if (open != null && !ids.has(open.candidate.record.publishID)) open.abort.abort()
    for (const key of faults.keys()) {
      if (!ids.has(key)) faults.delete(key)
    }
    for (const key of emitted.keys()) {
      if (key !== null && !ids.has(key)) emitted.delete(key)
    }
  }

  function pending(value: SecurityNotice, current: AdoptionPass): void {
    if (value.kind === 'controllerAdoptionPending') {
      if (current.pending.has(value.publishID)) return
      current.pending.add(value.publishID)
    }
    deliver([value])
  }

  function arm(): void {
    if (state === 'reconciling') return
    schedule.update({
      records: observedRecords,
      unresolved: latest?.unresolved ?? false,
      retry,
      enabled: !abort.signal.aborted && (!securityBlock || recoveryPending) && state !== 'stranded',
    })
  }

  function block(error: unknown, candidate?: AdoptionCandidate): boolean {
    const blocking =
      error instanceof AdoptionProtocolError ||
      error instanceof ControllerMismatchError ||
      error instanceof RollbackSuspectedError ||
      getHubErrorReason(error) === 'EPOCH_KEY_MISMATCH'
    if (blocking) {
      securityBlock = true
      recoveryPending = false
      state = 'blocked'
      open?.abort.abort()
      if (candidate != null && getHubErrorReason(error) === 'EPOCH_KEY_MISMATCH') {
        deliver([
          {
            groupID: params.groupID,
            chainID,
            audience: candidate.record.audience,
            kind: 'epochKeyMismatch',
            nodeID: candidate.record.childNodeID,
          },
        ])
      }
    }
    return blocking
  }

  async function check(current: AdoptionPass, publishID?: string): Promise<AdoptionCheckResult> {
    if (abort.signal.aborted) return disposed
    const before = state
    const lifecycle = current.trigger !== 'timer' && current.trigger !== 'hostRequest'
    state = 'reconciling'
    checking = true
    const notices: Array<SecurityNotice> = []
    try {
      const result = await checkAdoption({
        params,
        genesisKey,
        chainID,
        signal: abort.signal,
        notices,
        observeRecords,
        publishID,
        reportOtherHub: publishID == null && current.trigger !== 'timer',
      })
      if (abort.signal.aborted) return disposed
      if (
        publishID == null &&
        result.state === 'ready' &&
        (lifecycle || (current.trigger === 'timer' && recoveryPending))
      ) {
        securityBlock = false
        recoveryPending = false
      } else if (publishID == null && lifecycle && securityBlock && result.unresolved) {
        recoveryPending = true
      }
      latest = result
      retry = recoveryPending
      state = securityBlock ? 'blocked' : result.state
      observeRecords(result.records)
      if (state === 'ready') emitted.delete(null)
      if (
        result.state === 'blocked' &&
        result.records.length === 0 &&
        current.trigger === 'timer'
      ) {
        report(new NodeUnknownError('Adoption chain is unknown'), current.trigger)
      }
      return { ...result, state }
    } catch (error) {
      if (abort.signal.aborted) return disposed
      if (!block(error)) {
        state = (publishID != null || !lifecycle) && before !== 'reconciling' ? before : 'blocked'
        retry = true
        if (publishID == null && lifecycle) recoveryPending = true
      }
      throw error
    } finally {
      checking = false
      if (notices.length !== 0) {
        void track(
          enterLane(async () => {})
            .then(() => {
              for (const notice of notices) {
                if (publishID == null || notice.kind !== 'controllerAdoptionPending')
                  pending(notice, current)
              }
            })
            .catch((error: unknown) => report(error, current.trigger)),
        )
      }
      arm()
    }
  }

  async function work(): Promise<void> {
    while (!abort.signal.aborted && !securityBlock) {
      const current = pass
      const candidate = current?.owed.shift()
      if (current == null || candidate == null) return
      const id = candidate.record.publishID
      if (current.attempted.has(id)) continue
      current.attempted.add(id)
      let fresh: AdoptionCandidate | undefined
      try {
        fresh = await enterLane(async () => {
          if (abort.signal.aborted || securityBlock || current !== pass) return
          const records = await params.obligations.list()
          if (
            abort.signal.aborted ||
            !records.some((record) => sameRecord(record, candidate.record)) ||
            params.chain() !== candidate.chain ||
            normalizeDID(candidate.chain.audience) !== candidate.record.audience
          )
            return
          const result = await check(current, id)
          return result.owed.find((value) => value.record.publishID === id)
        })
        if (fresh == null || abort.signal.aborted || securityBlock) continue
        const fault = faults.get(id)
        if (
          fault != null &&
          sameRecord(fault.record, fresh.record) &&
          sameKey(fault.statement, fresh.statement) &&
          sameKey(fault.controllerKey?.bytes, fresh.controllerKey?.bytes)
        )
          continue
        const request = { candidate: fresh, abort: new AbortController() }
        open = request
        await signAdoption({
          params,
          genesisKey,
          chainID,
          candidate: fresh,
          signal: request.abort.signal,
          track,
          check: () => check(current, id),
          pending: (notice) => pending(notice, current),
        })
      } catch (error) {
        if (abort.signal.aborted) return
        if (error instanceof AdoptionSignerError && fresh != null) faults.set(id, fresh)
        block(error, fresh)
        report(error, current.trigger)
      } finally {
        open = undefined
        arm()
      }
    }
  }

  function start(): void {
    const current = pass
    if (current == null || working || abort.signal.aborted || securityBlock) return
    working = true
    void track(
      enterLane(async () => {})
        .then(() => work())
        .catch((error: unknown) => {
          current.owed = []
          retry = true
          arm()
          report(error, current.trigger)
        })
        .finally(() => {
          working = false
          if (hostRequested && !abort.signal.aborted) {
            hostRequested = false
            void track(
              enterLane(() => foreground({ trigger: 'hostRequest' })).catch((error: unknown) => {
                report(error, 'hostRequest')
              }),
            )
          } else if (pass?.owed.length) start()
        }),
    )
  }

  async function foreground(request: { trigger: AdoptionTrigger }): Promise<AdoptionResult> {
    const current: AdoptionPass = { ...request, owed: [], attempted: new Set(), pending: new Set() }
    if (request.trigger !== 'timer') faults.clear()
    const result = await check(current)
    if (open != null) {
      const candidate = result.owed.find(
        (value) => value.record.publishID === open?.candidate.record.publishID,
      )
      if (candidate == null || !sameCandidate(candidate, open.candidate)) open.abort.abort()
      else {
        current.attempted.add(open.candidate.record.publishID)
        void track(
          enterLane(async () => {})
            .then(() => {
              pending(pendingAdoption({ candidate, params, chainID, reason: 'deferred' }), current)
            })
            .catch((error: unknown) => report(error, current.trigger)),
        )
      }
    }
    if (result.state === 'ready' && (request.trigger !== 'hostRequest' || !working)) {
      current.owed = result.owed.sort(
        (a, b) =>
          a.record.parentEpoch - b.record.parentEpoch ||
          (a.record.publishID < b.record.publishID
            ? -1
            : a.record.publishID > b.record.publishID
              ? 1
              : 0),
      )
      pass = current
      start()
    }
    return { state: result.state, pending: result.pending }
  }

  function reconcile(request: { trigger: AdoptionTrigger }): Promise<AdoptionResult> {
    if (request.trigger === 'hostRequest' && working) hostRequested = true
    return track(enterLane(() => foreground(request)))
  }

  return {
    reconcile,
    checkInLane: (request) => {
      if (checking) return Promise.resolve({ state, pending: observedRecords.length })
      if (request.trigger === 'hostRequest' && working) hostRequested = true
      return track(foreground(request))
    },
    state: () => state,
    dispose,
    async drained() {
      while (active.size !== 0) await Promise.allSettled([...active])
    },
  }
}
