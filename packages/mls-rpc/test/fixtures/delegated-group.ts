import { capabilityDigest } from '@kokuin/capability'
import type { ControllerLog } from '@kokuin/controller'
import type { MultiKeyIdentity } from '@kokuin/token'
import type { ControllerBinding, GroupHandle } from '@kumiai/mls'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  mintLeafCapability,
  processWelcome,
} from '@kumiai/mls'

import { agent, buildEpoch, trustedGrant } from './controller.js'
import { fixtureHead, fixtureResolveControllerChain } from './controller-head.js'

export type BoundIdentity = {
  binding: ControllerBinding
  capabilityTokens: Array<string>
}

export type DelegatedGroup = {
  source: GroupHandle
  member: GroupHandle
  creator: MultiKeyIdentity
  identity: MultiKeyIdentity
  bound: BoundIdentity
  replacement: () => Promise<BoundIdentity>
}

export async function createDelegatedGroup(controllerLog?: ControllerLog): Promise<DelegatedGroup> {
  const creator = await agent(41)
  const identity = await agent(61)
  const epoch = await buildEpoch({ members: 0 })
  const log = controllerLog ?? epoch.log
  const parent = await trustedGrant(creator, log.chain)
  const root = {
    id: epoch.did,
    head: fixtureHead(log.chain),
    capabilityDigest: capabilityDigest(parent),
  }
  const replacement = async (): Promise<BoundIdentity> => {
    const holder = await trustedGrant(identity, log.chain)
    const capability = await mintLeafCapability({
      now: Date.now,
      signer: creator,
      controllerID: epoch.did,
      audience: identity.id,
      leafKey: identity.writeKey.publicKey,
      exp: Math.floor(Date.now() / 1000) + 1000,
      parent,
    })
    return {
      binding: {
        id: epoch.did,
        head: fixtureHead(log.chain),
        capabilityDigest: capabilityDigest(capability),
        holderGrantDigest: capabilityDigest(holder),
      },
      capabilityTokens: [capability, holder, parent],
    }
  }
  const bound = await replacement()
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: creator,
    groupID: 'delegated-transport',
    controller: root,
    capabilityTokens: [parent],
    controllerLog: log,
  })
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity,
    controller: bound.binding,
    capabilityTokens: bound.capabilityTokens,
  })
  const { invite } = await createInvite({ group, identity: creator, recipientDID: identity.id })
  const added = await commitInvite({
    identity: creator,
    now: Date.now,
    group,
    invite,
    keyPackage: bundle.publicPackage,
  })
  const joined = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity,
    invite: added.invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
  })
  return { source: added.newGroup, member: joined.group, creator, identity, bound, replacement }
}
