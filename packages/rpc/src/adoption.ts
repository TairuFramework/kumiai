import { deriveChainID } from '@kumiai/hub-chain'
import { HUB_ERROR_CODES, hubErrorCodeOf, hubRetryKind } from '@kumiai/hub-protocol'
import { toB64U } from '@sozai/codec'

import { type AdoptionCheckResult, checkAdoption } from './adoption-check.js'
import { AdoptionProtocolError } from './adoption-errors.js'
import { createAdoptionSchedule } from './adoption-schedule.js'
import { pendingAdoption, signAdoption } from './adoption-signing.js'
import type {
  AdoptionCoordinator,
  AdoptionRecord,
  AdoptionResult,
  AdoptionState,
  AdoptionTrigger,
  CreateAdoptionCoordinatorParams,
  SecurityNotice,
} from './adoption-types.js'
import { validateKey } from './adoption-validation.js'
import { notifyHost } from './host-notice.js'

export function createAdoptionCoordinator(
  params: CreateAdoptionCoordinatorParams,
): AdoptionCoordinator {
  validateKey(params.genesisKey)
  const genesisKey = structuredClone(params.genesisKey)
  const chainID = toB64U(deriveChainID(genesisKey.bytes))
  const abort = new AbortController()
  const active = new Set<Promise<unknown>>()
  const reserved = new Set<string>()
  const emitted = new Map<string | null, Map<SecurityNotice['kind'], string>>()
  let observedRecords: Array<AdoptionRecord> = []
  let state: AdoptionState = 'reconciling'
  let latest: AdoptionCheckResult | undefined
  let securityBlock = false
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
    if (abort.signal.aborted) return
    notifyHost(params.onError, { error, trigger })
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
    for (const key of emitted.keys()) {
      if (key !== null && !ids.has(key)) emitted.delete(key)
    }
  }

  function arm(): void {
    if (latest == null) return
    schedule.update({
      records: latest.records,
      unresolved: latest.unresolved,
      enabled: !abort.signal.aborted && !securityBlock && state === 'ready',
    })
  }

  async function check(request: { trigger: AdoptionTrigger }): Promise<AdoptionCheckResult> {
    if (abort.signal.aborted)
      return { state: 'disposed', pending: 0, records: [], owed: [], unresolved: false }
    state = 'reconciling'
    const notices: Array<SecurityNotice> = []
    try {
      latest = await checkAdoption({
        params,
        genesisKey,
        chainID,
        signal: abort.signal,
        notices,
        observeRecords,
        reportOtherHub: request.trigger !== 'timer',
      })
      if (abort.signal.aborted) return { ...latest, state: 'disposed' }
      state = latest.state
      observeRecords(latest.records)
      return latest
    } catch (error) {
      state = abort.signal.aborted ? 'disposed' : 'blocked'
      schedule.cancel()
      throw error
    } finally {
      if (notices.length !== 0) {
        track(params.runInLane(async () => {}).then(() => deliver(notices)))
      }
      arm()
    }
  }

  async function foreground(request: { trigger: AdoptionTrigger }): Promise<AdoptionResult> {
    securityBlock = false
    const result = await check(request)
    if (result.state === 'ready') {
      const notices: Array<SecurityNotice> = []
      for (const candidate of result.owed) {
        const publishID = candidate.record.publishID
        if (reserved.has(publishID)) {
          notices.push(pendingAdoption({ candidate, params, chainID, reason: 'deferred' }))
          continue
        }
        reserved.add(publishID)
        track(
          params
            .runInLane(async () => {})
            .then(async () => {
              if (abort.signal.aborted) return
              await signAdoption({
                params,
                genesisKey,
                chainID,
                candidate,
                signal: abort.signal,
                check: () => check({ trigger: 'timer' }),
                pending: (notice) => deliver([notice]),
              })
            })
            .catch((error: unknown) => {
              if (abort.signal.aborted) return
              const code = hubErrorCodeOf(error)
              if (error instanceof AdoptionProtocolError) {
                state = 'blocked'
                securityBlock = true
              } else if (code === HUB_ERROR_CODES.epochKeyMismatch) {
                state = 'blocked'
                securityBlock = true
                deliver([
                  {
                    groupID: params.groupID,
                    chainID,
                    audience: candidate.record.audience,
                    kind: 'epochKeyMismatch',
                    nodeID: candidate.record.childNodeID,
                  },
                ])
              } else if (
                code != null &&
                hubRetryKind(code) == null &&
                code !== HUB_ERROR_CODES.superseded
              ) {
                securityBlock = true
              }
              report(error, request.trigger)
            })
            .finally(() => {
              reserved.delete(publishID)
              arm()
            }),
        )
      }
      if (notices.length !== 0) track(params.runInLane(async () => {}).then(() => deliver(notices)))
    }
    return { state: result.state, pending: result.pending }
  }

  function reconcile(request: { trigger: AdoptionTrigger }): Promise<AdoptionResult> {
    return track(params.runInLane(() => foreground(request)))
  }

  return {
    reconcile,
    checkInLane: (request) => track(foreground(request)),
    state: () => state,
    dispose,
    async drained() {
      while (active.size !== 0) await Promise.allSettled([...active])
    },
  }
}
