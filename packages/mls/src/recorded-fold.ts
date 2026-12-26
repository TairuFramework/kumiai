import { digestOf, type FoldResult, isCanonicalizable } from '@kokuin/controller'
import { type CryptoProvider, nobleCrypto } from '@kokuin/crypto'
import type { CryptoOptions } from '@kokuin/token'

import { foldControllerLog } from './controller-log.js'
import type { ControllerHeadResolutionOptions } from './embedded-resolver.js'
import type { ControllerProjection } from './registry.js'
import type { YieldOptions } from './types.js'

type RecordedFold = {
  controller: string
  crypto: CryptoProvider | undefined
  digest: string
  result: Promise<FoldResult>
}

const recordedFolds = new WeakMap<ControllerProjection, RecordedFold>()

export type RecordedProjectionFoldParams = {
  controller: string
  projection: ControllerProjection | undefined
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
  copy?: boolean
}

export async function recordedProjectionFold({
  controller,
  projection,
  options,
  copy = true,
}: RecordedProjectionFoldParams): Promise<FoldResult | undefined> {
  const log = projection?.recordedLog
  if (projection == null || log == null) return undefined
  if (!isCanonicalizable({ value: log }))
    return foldControllerLog({ did: controller, log, options })
  const snapshot = structuredClone(log)
  const digest = digestOf(snapshot)
  const crypto = options?.crypto ?? nobleCrypto
  let cached = recordedFolds.get(projection)
  if (cached?.controller !== controller || cached.crypto !== crypto || cached.digest !== digest) {
    const result = foldControllerLog({ did: controller, log: snapshot, options })
    cached = { controller, crypto, digest, result }
    recordedFolds.set(projection, cached)
    const entry = cached
    result.catch(() => {
      if (recordedFolds.get(projection) === entry) recordedFolds.delete(projection)
    })
  }
  const result = await cached.result
  options?.controllerHeadCache?.rememberRecordedFold({
    did: controller,
    digest,
    log: snapshot,
    crypto,
    result,
  })
  return copy ? structuredClone(result) : result
}
