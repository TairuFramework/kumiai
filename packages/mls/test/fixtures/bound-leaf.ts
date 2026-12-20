import { audienceConfirmation, createCapability, now } from '@kokuin/capability'
import { createControllerIdentity, createInception, didFromInception } from '@kokuin/controller'
import { createSigningIdentity as createWriteIdentity, stringifyToken } from '@kokuin/token'

import { asControllerLog } from '../../src/controller-log.js'
import type { ControllerBinding, MLSCredentialIdentity } from '../../src/credential.js'
import { rememberToken } from './capability-tokens.js'
import { fixtureHead } from './controller-head.js'
import { createFixtureIdentity } from './device.js'

export type BoundLeaf = {
  identity: Uint8Array
  deviceKey: Uint8Array
  deviceID: string
  controllerID: string
}

export type BuildBoundLeafOptions = {
  controllerSeed?: Uint8Array
  deviceSeed?: Uint8Array
  deviceMethod?: 'key' | 'peer:4'
  profile?: number
  mutate?: (identity: MLSCredentialIdentity, binding: ControllerBinding) => MLSCredentialIdentity
  capabilityOverrides?: Record<string, unknown>
}

type DeviceIdentity = { id: string; longForm?: string; publicKey: Uint8Array }

async function buildDevice(
  deviceSeed: Uint8Array,
  method: 'key' | 'peer:4',
): Promise<DeviceIdentity> {
  if (method === 'key') {
    const signing = createWriteIdentity({ privateKey: deviceSeed })
    return { id: signing.id, publicKey: signing.publicKey }
  }
  const identity = await createFixtureIdentity({ writeSeed: deviceSeed })
  return { id: identity.id, longForm: identity.longForm, publicKey: identity.writeKey.publicKey }
}

export async function buildBoundLeaf(options: BuildBoundLeafOptions = {}): Promise<BoundLeaf> {
  const controllerSeed = options.controllerSeed ?? new Uint8Array(32).fill(31)
  const deviceSeed = options.deviceSeed ?? new Uint8Array(32).fill(41)
  const profile = options.profile ?? 0

  const inception = await createInception({ seed: controllerSeed, profile: profile })
  const controllerID = didFromInception(inception.event)
  const controller = await createControllerIdentity({
    seed: controllerSeed,
    profile,
    log: asControllerLog([inception]),
  })
  const device = await buildDevice(deviceSeed, options.deviceMethod ?? 'peer:4')

  const capabilityToken = await createCapability({
    signer: controller,
    payload: {
      sub: controllerID,
      aud: device.id,
      act: 'authenticate',
      res: 'kumiai/mls-leaf',
      iat: now(),
      exp: now() + 3600,
      cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: device.publicKey }),
      ...options.capabilityOverrides,
    },
  })

  const binding: ControllerBinding = {
    id: controllerID,
    head: fixtureHead([inception]),
    capabilityDigest: rememberToken(stringifyToken(capabilityToken)),
  }
  let identity: MLSCredentialIdentity = {
    id: device.id,
    ...(device.longForm != null ? { longForm: device.longForm } : {}),
    controller: binding,
  }
  if (options.mutate) identity = options.mutate(identity, binding)

  return {
    identity: new TextEncoder().encode(JSON.stringify(identity)),
    deviceKey: device.publicKey,
    deviceID: device.id,
    controllerID,
  }
}
