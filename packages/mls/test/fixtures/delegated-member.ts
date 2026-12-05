import type { OwnIdentity } from '@kokuin/token'

import type { ControllerBinding } from '../../src/credential.js'
import { bindingTokens, fixtureToken } from './capability-tokens.js'
import { agent, timedBinding } from './lifecycle-pipeline.js'

export type DelegatedMember = {
  identity: OwnIdentity
  binding: ControllerBinding
  capabilityTokens: Array<string>
}

export async function delegatedMember(seed = 61, iat = 100): Promise<DelegatedMember> {
  const holder = agent(71)
  const identity = agent(seed)
  const parent = fixtureToken(
    (await timedBinding({ identity: holder, iat, exp: iat + 1000 })).capabilityDigest,
  )
  const binding = await timedBinding({ identity, issuer: holder, parent, iat, exp: iat + 500 })
  return { identity, binding, capabilityTokens: bindingTokens(binding) }
}
