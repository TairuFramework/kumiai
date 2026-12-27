import { capabilityDigest } from '@kokuin/capability'
import {
  createControllerIdentity,
  createInception,
  didFromInception,
  digestOf,
} from '@kokuin/controller'
import { createGroup, type GroupHandle, mintLeafCapability } from '@kumiai/mls'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'

export async function createControlledGroup(groupID: string) {
  const seed = new Uint8Array(32).fill(31)
  const inception = await createInception({ seed, profile: 0 })
  const controllerLog = { chain: [inception], events: [] }
  const controllerID = didFromInception(inception.event)
  const identity = await randomDeviceIdentity()
  const capability = await mintLeafCapability({
    now: Date.now,
    signer: await createControllerIdentity({ seed, profile: 0, log: controllerLog }),
    controllerID,
    audience: identity.id,
    leafKey: identity.writeKey.publicKey,
    exp: Math.floor(Date.now() / 1000) + 3600,
  })
  const { group } = await createGroup({
    identity,
    groupID,
    now: Date.now,
    controller: {
      id: controllerID,
      head: { sequence: inception.event.s, digest: digestOf(inception.event) },
      capabilityDigest: capabilityDigest(capability),
    },
    capabilityTokens: [capability],
    controllerLog,
  })
  return { group, identity, controllerID }
}

export function recordedChainOf(registry: GroupHandle['registry'], controllerID: string) {
  const chain = registry.controllers.get(controllerID)?.recordedLog?.chain
  if (chain == null) throw new Error('Missing recorded chain')
  return chain
}

export function clearControllers({ controllers }: GroupHandle['registry']): void {
  if (!(controllers instanceof Map)) throw new Error('Expected a map')
  controllers.clear()
}
