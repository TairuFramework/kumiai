import { normalizeDID } from '@kokuin/token'
import { encodeSignedHubStatement, verifyHubStatement } from '@kumiai/hub-chain'

import type { AdoptionCandidate, AdoptionCheckResult } from './adoption-check.js'
import { AdoptionProtocolError } from './adoption-errors.js'
import type {
  ControllerKey,
  CreateAdoptionCoordinatorParams,
  SecurityNotice,
} from './adoption-types.js'
import { protocol, sameKey, sameRecord } from './adoption-validation.js'

export type AdoptionSigningParams = {
  params: CreateAdoptionCoordinatorParams
  genesisKey: ControllerKey
  chainID: string
  candidate: AdoptionCandidate
  signal: AbortSignal
  check: () => Promise<AdoptionCheckResult>
  pending: (notice: SecurityNotice) => void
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

export async function signAdoption({
  params,
  genesisKey,
  chainID,
  candidate,
  signal,
  check,
  pending,
}: AdoptionSigningParams): Promise<void> {
  if (signal.aborted) return
  if (
    params.chain() !== candidate.chain ||
    normalizeDID(candidate.chain.audience) !== candidate.record.audience
  ) {
    await params.runInLane(check)
    return
  }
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
  let removeAbort = () => {}
  const disposed = new Promise<null>((resolve) => {
    const onAbort = () => resolve(null)
    signal.addEventListener('abort', onAbort, { once: true })
    removeAbort = () => signal.removeEventListener('abort', onAbort)
  })
  try {
    const signature = await Promise.race([
      signer.signController({
        groupID: params.groupID,
        publishID: candidate.record.publishID,
        genesisKey: structuredClone(genesisKey),
        controllerKey: structuredClone(controllerKey),
        statement: candidate.statement.slice(),
        signal,
      }),
      disposed,
    ])
    if (signal.aborted) return
    if (signature == null) {
      notice('deferred')
      return
    }
    const savedSignature = structuredClone(signature)
    await params.runInLane(async () => {
      if (signal.aborted) return
      const result = await check()
      const current = result.owed.find(
        (value) => value.record.publishID === candidate.record.publishID,
      )
      if (signal.aborted || result.state !== 'ready' || current == null) return
      if (
        params.chain() !== candidate.chain ||
        normalizeDID(candidate.chain.audience) !== candidate.record.audience ||
        current.chain !== candidate.chain ||
        !sameRecord(current.record, candidate.record) ||
        !sameKey(current.controllerKey?.bytes, controllerKey.bytes) ||
        current.controllerIndex !== candidate.controllerIndex ||
        current.controllerSeq !== candidate.controllerSeq ||
        current.childState !== candidate.childState
      )
        return
      if (savedSignature.alg !== 'Ed25519') protocol('Unsupported adoption signature algorithm')
      const signed = { statement: candidate.statement, signature: savedSignature.bytes }
      try {
        verifyHubStatement({ signed, publicKey: controllerKey.bytes, kind: 'controllerAdoption' })
      } catch (cause) {
        const error = new AdoptionProtocolError({ message: 'Invalid adoption signature', cause })
        throw error
      }
      if (signal.aborted) return
      try {
        const reply = await candidate.chain.control({ statement: encodeSignedHubStatement(signed) })
        if (signal.aborted) return
        if (reply?.adopted !== true) protocol('Malformed adoption control reply')
      } catch (error) {
        if (!signal.aborted) await check()
        throw error
      }
      if (!signal.aborted) await check()
    })
  } catch (error) {
    if (!signal.aborted) notice('failed')
    throw error
  } finally {
    removeAbort()
  }
}
