import { normalizeDID } from '@kokuin/token'
import { encodeSignedHubStatement, verifyHubStatement } from '@kumiai/hub-chain'

import type { AdoptionCandidate, AdoptionCheckResult } from './adoption-check.js'
import { AdoptionProtocolError, AdoptionSignerError } from './adoption-errors.js'
import type {
  ControllerKey,
  ControllerSignRequest,
  CreateAdoptionCoordinatorParams,
  SecurityNotice,
} from './adoption-types.js'
import { CONTROLLER_KEY_ALGORITHM } from './adoption-types.js'
import { protocol, sameKey, sameRecord } from './adoption-validation.js'

export type AdoptionSigningParams = {
  params: CreateAdoptionCoordinatorParams
  genesisKey: ControllerKey
  chainID: string
  candidate: AdoptionCandidate
  signal: AbortSignal
  check: () => Promise<AdoptionCheckResult>
  pending: (notice: SecurityNotice) => void
  track: <TResult>(promise: Promise<TResult>) => Promise<TResult>
}
export function pendingAdoption({
  candidate,
  params,
  chainID,
  reason,
}: {
  candidate: AdoptionCandidate
  params: CreateAdoptionCoordinatorParams
  chainID: string
  reason: 'noSigner' | 'noController' | 'deferred' | 'failed'
}): SecurityNotice {
  return {
    groupID: params.groupID,
    chainID,
    audience: candidate.record.audience,
    kind: 'controllerAdoptionPending',
    publishID: candidate.record.publishID,
    parentNodeID: candidate.record.parentNodeID,
    childNodeID: candidate.record.childNodeID,
    controllerKey: structuredClone(candidate.controllerKey),
    reason,
  }
}

export function sameCandidate(a: AdoptionCandidate, b: AdoptionCandidate): boolean {
  return (
    a.chain === b.chain &&
    sameRecord(a.record, b.record) &&
    sameKey(a.controllerKey?.bytes, b.controllerKey?.bytes) &&
    a.controllerIndex === b.controllerIndex &&
    a.controllerSeq === b.controllerSeq &&
    a.childState === b.childState &&
    sameKey(a.statement, b.statement)
  )
}

export async function signAdoption({
  params,
  genesisKey,
  chainID,
  candidate,
  signal,
  check,
  pending,
  track,
}: AdoptionSigningParams): Promise<void> {
  if (
    signal.aborted ||
    params.chain() !== candidate.chain ||
    normalizeDID(candidate.chain.audience) !== candidate.record.audience
  )
    return
  const signer = params.signer
  const controllerKey = candidate.controllerKey
  const notice = (reason: 'noSigner' | 'noController' | 'deferred' | 'failed') => {
    pending(pendingAdoption({ candidate, params, chainID, reason }))
  }
  if (controllerKey == null) {
    notice('noController')
    return
  }
  if (signer == null) {
    notice('noSigner')
    return
  }
  const sign = async (request: ControllerSignRequest) => {
    try {
      return await signer.signController(request)
    } catch (cause) {
      const error = new AdoptionSignerError({ cause })
      throw error
    }
  }
  let removeAbort = () => {}
  const cancelled = new Promise<null>((resolve) => {
    const onAbort = () => resolve(null)
    signal.addEventListener('abort', onAbort, { once: true })
    removeAbort = () => signal.removeEventListener('abort', onAbort)
  })
  let present = true
  const recheck = async () => {
    const result = await check()
    present = result.records.some((record) => record.publishID === candidate.record.publishID)
    return result
  }
  try {
    const signature = await Promise.race([
      track(
        sign({
          groupID: params.groupID,
          publishID: candidate.record.publishID,
          genesisKey: structuredClone(genesisKey),
          controllerKey: structuredClone(controllerKey),
          statement: candidate.statement.slice(),
          signal,
        }),
      ),
      cancelled,
    ])
    if (signal.aborted) return
    if (signature == null) {
      notice('deferred')
      return
    }
    let savedSignature: typeof signature
    try {
      savedSignature = structuredClone(signature)
    } catch (cause) {
      const error = new AdoptionSignerError({ cause })
      throw error
    }
    return await params.runInLane(async () => {
      if (signal.aborted) return
      const result = await recheck()
      const current = result.owed.find(
        (value) => value.record.publishID === candidate.record.publishID,
      )
      if (
        signal.aborted ||
        result.state !== 'ready' ||
        current == null ||
        !sameCandidate(current, candidate)
      )
        return
      const signed = { statement: candidate.statement, signature: savedSignature.bytes }
      try {
        if (savedSignature.alg !== CONTROLLER_KEY_ALGORITHM)
          throw new Error('Unsupported adoption signature algorithm')
        verifyHubStatement({ signed, publicKey: controllerKey.bytes, kind: 'controllerAdoption' })
      } catch (cause) {
        const error = new AdoptionSignerError({ cause })
        throw error
      }
      if (signal.aborted) return
      try {
        const reply = await candidate.chain.control({ statement: encodeSignedHubStatement(signed) })
        if (signal.aborted) return
        if (reply?.adopted !== true) protocol('Malformed adoption control reply')
      } catch (error) {
        if (!signal.aborted) {
          try {
            await recheck()
          } catch (cause) {
            if (error instanceof AdoptionProtocolError) {
              error.cause = cause
              throw error
            }
            throw cause
          }
        }
        throw error
      }
      if (!signal.aborted) await recheck()
      return
    })
  } catch (error) {
    if (!signal.aborted && present) notice('failed')
    throw error
  } finally {
    removeAbort()
  }
}
