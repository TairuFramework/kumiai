import { audienceConfirmation } from '@kokuin/capability'
import {
  createControllerIdentity,
  createInception,
  createReset,
  createRotate,
  didFromInception,
  type SignedEvent,
} from '@kokuin/controller'
import { type MultiKeyIdentity, stringifyToken } from '@kokuin/token'
import {
  type ControllerBinding,
  exportGroupInfo,
  type GroupHandle,
  HISTORY_HORIZON,
  mintTrustedGrant,
} from '@kumiai/mls'
import { independentPeer } from '@kumiai/mls-rpc-testing'

import { fixtureOptions, rememberToken } from './capability-tokens.js'
import { snapshotForChain } from './controller-chain.js'
import { fixtureHead } from './controller-head.js'
import { deviceIdentity } from './device.js'
export const controllerSeed = new Uint8Array(32).fill(31)
export const inception = await createInception({ seed: controllerSeed, profile: 0 })
export const controllerID = didFromInception(inception.event)

export function agent(seed: number): Promise<MultiKeyIdentity> {
  return deviceIdentity({ seed })
}

export type TimedBindingParams = {
  identity: MultiKeyIdentity
  iat: number
  exp: number
  parent?: string
  issuer?: MultiKeyIdentity
  prefix?: Array<SignedEvent>
}

export async function timedBinding(params: TimedBindingParams): Promise<ControllerBinding> {
  const { identity, iat, exp } = params
  const prefix = params.prefix ?? [inception]
  const signer =
    params.issuer ??
    (await createControllerIdentity({
      seed: controllerSeed,
      profile: 0,
      log: { chain: prefix, events: [] },
    }))
  return {
    id: controllerID,
    head: fixtureHead(prefix),
    ...(params.parent == null
      ? {}
      : {
          holderGrantDigest: (await timedBinding({ identity, iat, exp: iat + 1000, prefix }))
            .capabilityDigest,
        }),
    capabilityDigest: rememberToken(
      stringifyToken(
        await ('signAuthorityToken' in signer ? signer.signAuthorityToken : signer.signToken)({
          embedLongForm: true,
          payload: {
            sub: controllerID,
            aud: identity.id,
            act: 'authenticate',
            res: 'kumiai/mls-leaf',
            cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: identity.writeKey.publicKey }),
            iat,
            exp,
            ...(params.parent == null ? {} : { capDigest: rememberToken(params.parent) }),
          },
        }),
      ),
    ),
  }
}

export type OversizedBindingParams = {
  identity: MultiKeyIdentity
  iat: number
  exp: number
}

export async function oversizedBinding({ identity, iat, exp }: OversizedBindingParams) {
  const rotation = await createRotate({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    prior: inception.event,
    snapshot: await snapshotForChain(controllerID, [inception]),
    seal: 's'.repeat(HISTORY_HORIZON),
  })
  return timedBinding({ identity, iat, exp, prefix: [inception, rotation] })
}

export async function resetPrefix(): Promise<Array<SignedEvent>> {
  return [inception, await createReset({ seed: controllerSeed, profile: 0, gen: 1 })]
}

export async function lowLevelExternal(params: {
  group: GroupHandle
  identity: MultiKeyIdentity
  binding?: ControllerBinding
  resync?: boolean
}) {
  const peer = await independentPeer(
    fixtureOptions({
      identity: params.identity,
      controller: params.binding,
      lifetime: {
        notBefore: BigInt(Math.max(0, Math.floor(Date.now() / 1000) - 3600)),
        notAfter: BigInt(Math.floor(Date.now() / 1000) + 86400 * 28),
      },
    }),
  )
  const { groupInfo } = await exportGroupInfo({ group: params.group })
  return peer.external(groupInfo, params.resync ?? true)
}

export async function trustedGrant(
  identity: MultiKeyIdentity,
  prefix: Array<SignedEvent> = [inception],
): Promise<string> {
  const token = await mintTrustedGrant({
    now: Date.now,
    signer: await createControllerIdentity({
      seed: controllerSeed,
      profile: 0,
      log: { chain: prefix, events: [] },
    }),
    controllerID,
    audience: identity.id,
    leafKey: identity.writeKey.publicKey,
    exp: Math.floor(Date.now() / 1000) + 7200,
  })
  rememberToken(token)
  return token
}
