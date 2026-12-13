import { audienceConfirmation, createCapability, now } from '@kokuin/capability'
import {
  createControllerIdentity,
  createInception,
  didFromInception,
  type SignedEvent,
} from '@kokuin/controller'
import { stringifyToken } from '@kokuin/token'

import { asControllerLog } from '../../src/controller-log.js'
import type { ControllerHeadRef } from '../../src/credential.js'
import { fixtureHead } from './controller-head.js'

export type ManagementCapability = {
  capability: string
  controllerID: string
  prefix: Array<SignedEvent>
  head: ControllerHeadRef
}

export type BuildManagementCapabilityOptions = {
  controllerSeed?: Uint8Array
  profile?: number
  managerDID: string
  managerKey: Uint8Array
  capabilityOverrides?: Record<string, unknown>
}

export async function buildManagementCapability(
  options: BuildManagementCapabilityOptions,
): Promise<ManagementCapability> {
  const controllerSeed = options.controllerSeed ?? new Uint8Array(32).fill(31)
  const profile = options.profile ?? 0
  const inception = await createInception({ seed: controllerSeed, profile: profile })
  const controllerID = didFromInception(inception.event)
  const controller = await createControllerIdentity({
    seed: controllerSeed,
    profile,
    log: asControllerLog([inception]),
  })

  const token = await createCapability({
    signer: controller,
    payload: {
      sub: controllerID,
      aud: options.managerDID,
      act: 'manage',
      res: 'kumiai/devices',
      iat: now(),
      exp: now() + 3600,
      cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: options.managerKey }),
      ...options.capabilityOverrides,
    },
  })

  return {
    capability: stringifyToken(token),
    controllerID,
    prefix: [inception],
    head: fixtureHead([inception]),
  }
}
