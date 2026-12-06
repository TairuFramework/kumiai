import type { SignedEvent } from '@kokuin/controller'
import { type CryptoOptions, normalizeDID } from '@kokuin/token'

import { verifyManagementCapability } from './engine/authentication.js'
import type { VerifiedLedgerEntry } from './ledger.js'
import type { DeviceValue } from './registry.js'
import type { YieldOptions } from './types.js'

export type LeafBinding = {
  controller?: string
  prefix?: Array<SignedEvent>
  capabilityDigest?: string
  holderGrantDigest?: string
  member?: { add: string; g: number }
  iat?: number
  leafKey: Uint8Array
}

export type DeviceProofContext = {
  bindingOfDID: (did: string) => LeafBinding | undefined
  controllerOf: (deviceDID: string) => string | undefined
}

export type VerifyDeviceEntryParams = {
  verified: VerifiedLedgerEntry<DeviceValue>
  ctx: DeviceProofContext
  options?: CryptoOptions & YieldOptions
}

export async function verifyDeviceEntry({
  verified,
  ctx,
  options,
}: VerifyDeviceEntryParams): Promise<boolean> {
  const issuer = normalizeDID(verified.issuer)
  const subject = normalizeDID(verified.entry.subject)
  const value = verified.entry.value

  if (value.op === 'beacon') {
    const binding = ctx.bindingOfDID(issuer)
    if (binding?.controller == null) return false
    return normalizeDID(binding.controller) === subject
  }

  if (value.op === 'reset' || value.op === 'clock' || value.proof !== undefined) return false

  const recordedController = ctx.controllerOf(subject)
  const subjectBinding = ctx.bindingOfDID(subject)
  const subjectController =
    value.op === 'register' || value.op === 'add' ? value.controller : recordedController
  if (subjectController == null) return false
  if (
    recordedController != null &&
    normalizeDID(recordedController) !== normalizeDID(subjectController)
  )
    return false
  if (
    subjectBinding != null &&
    (subjectBinding.controller == null ||
      normalizeDID(subjectBinding.controller) !== normalizeDID(subjectController))
  )
    return false

  if (value.op === 'register' && subject === issuer) {
    const binding = ctx.bindingOfDID(issuer)
    if (binding?.controller == null || value.controller == null) return false
    return normalizeDID(binding.controller) === normalizeDID(value.controller)
  }

  const authorizedProfile = normalizeDID(subjectController)

  const binding = ctx.bindingOfDID(issuer)
  if (binding?.controller == null || binding.prefix == null) return false
  if (normalizeDID(binding.controller) !== authorizedProfile) return false

  return await verifyManagementCapability({
    ...options,
    capability: value.capability,
    prefix: binding.prefix,
    controllerID: authorizedProfile,
    audience: issuer,
    leafKey: binding.leafKey,
  })
}
