import type { MultiKeyIdentity } from '@kokuin/token'
import { defaultCredentialTypes, generateKeyPackageWithKey } from 'ts-mls'

import { controlCapabilities } from '../../src/anchor.js'
import { nativeContext } from '../../src/engine/native-state.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  type GroupHandle,
  processWelcome,
} from '../../src/group.js'
import { resolveMLSContext } from '../../src/group-context.js'
import { defaultKeyPackageLifetime } from '../../src/group-credential.js'
import { addDevice } from '../../src/group-device.js'
import { ledgerEntryDigest } from '../../src/ledger.js'
import type { GroupOptions, KeyPackageBundle } from '../../src/types.js'
import { type BoundLeaf, buildBoundLeaf } from './bound-leaf.js'
import {
  fixtureCarriedTokens,
  fixtureLookup,
  fixtureOptions,
  fixtureTokenExtensions,
} from './capability-tokens.js'
import { fixtureResolveControllerChain } from './controller-head.js'
import { createFullIdentity, identityForGroup, randomIdentity } from './device.js'
import { bundleBytes } from './engine.js'
import { buildManagementCapability } from './management-capability.js'

const GROUP = 'device-write-group'

export function mapResolver(tokens: Map<string, string>): GroupOptions['resolveLedgerEntries'] {
  return async (ids) => ids.map((id) => tokens.get(id)).filter((t): t is string => t != null)
}

export function publishTokens(tokens: Map<string, string>, group: GroupHandle): void {
  for (const token of group.ledgerTokens) {
    tokens.set(ledgerEntryDigest(token), token)
  }
}

export async function buildBoundKeyPackageBundle(
  leaf: BoundLeaf,
  deviceSeed: Uint8Array,
): Promise<KeyPackageBundle> {
  const context = nativeContext(
    nativeContext(
      await resolveMLSContext({
        resolveControllerChain: fixtureResolveControllerChain,
        capabilityTokens: [...fixtureLookup().held.values()],
      }),
    ),
  )
  const keyPackage = await generateKeyPackageWithKey({
    extensions: fixtureTokenExtensions({
      credentialType: defaultCredentialTypes.basic,
      identity: leaf.identity,
    }),
    lifetime: defaultKeyPackageLifetime(),
    credential: { credentialType: defaultCredentialTypes.basic, identity: leaf.identity },
    signatureKeyPair: { signKey: deviceSeed, publicKey: leaf.deviceKey },
    cipherSuite: nativeContext(context).cipherSuite,
    capabilities: controlCapabilities(),
  })
  return bundleBytes({ ...keyPackage, ownerDID: leaf.deviceID })
}

export async function joinBoundDevice(): Promise<{
  deviceGroup: GroupHandle
  deviceIdentity: MultiKeyIdentity
  deviceID: string
  controllerID: string
  leaf: BoundLeaf
  creatorIdentity: MultiKeyIdentity
  creatorGroup: GroupHandle
  tokens: Map<string, string>
}> {
  const tokens = new Map<string, string>()
  const creator = await randomIdentity()
  const { group: creatorGroup } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: creator,
      groupID: GROUP,
      resolveLedgerEntries: mapResolver(tokens),
    }),
  )

  const deviceSeed = new Uint8Array(32).fill(41)
  const leaf = await buildBoundLeaf({ deviceSeed })
  const deviceIdentity: MultiKeyIdentity = {
    ...(await createFullIdentity({ privateKey: deviceSeed })),
  }

  const { invite } = await createInvite({
    group: creatorGroup,
    identity: creator,
    recipientDID: leaf.deviceID,
    permission: 'member',
  })

  const keyPackageBundle = await buildBoundKeyPackageBundle(leaf, deviceSeed)

  const { welcomeMessage, newGroup: updatedCreatorGroup } = await commitInvite({
    identity: identityForGroup(creatorGroup),
    now: Date.now,
    group: creatorGroup,
    keyPackage: keyPackageBundle.publicPackage,
    invite,
  })

  const { group: deviceGroup } = await processWelcome({
    identity: deviceIdentity,
    invite,
    welcome: welcomeMessage,
    keyPackageBundle,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      resolveLedgerEntries: mapResolver(tokens),
    },
  })
  updatedCreatorGroup.confirmAdopted()

  return {
    deviceGroup,
    deviceIdentity,
    deviceID: leaf.deviceID,
    controllerID: leaf.controllerID,
    leaf,
    creatorIdentity: creator,
    creatorGroup: updatedCreatorGroup,
    tokens,
  }
}

export async function twoDeviceProfileGroup(): Promise<{
  managerGroup: GroupHandle
  managerIdentity: MultiKeyIdentity
  controllerID: string
  targetDeviceID: string
  capability: string
  creatorIdentity: MultiKeyIdentity
  creatorGroup: GroupHandle
  addCommitMessage: Uint8Array
  tokens: Map<string, string>
}> {
  const {
    deviceGroup,
    deviceIdentity,
    deviceID,
    controllerID,
    creatorIdentity,
    creatorGroup,
    tokens,
  } = await joinBoundDevice()
  const { capability } = await buildManagementCapability({
    managerDID: deviceID,
    managerKey: deviceIdentity.writeKey.publicKey,
  })

  const targetSeed = new Uint8Array(32).fill(43)
  const targetIdentity: MultiKeyIdentity = {
    ...(await createFullIdentity({ privateKey: targetSeed })),
  }
  const targetLeaf = await buildBoundLeaf({ deviceSeed: targetSeed })
  const targetKeyPackageBundle = await buildBoundKeyPackageBundle(targetLeaf, targetSeed)

  const { newGroup: managerGroup, commitMessage: addCommitMessage } = await addDevice({
    now: Date.now,
    group: deviceGroup,
    identity: deviceIdentity,
    keyPackage: targetKeyPackageBundle.publicPackage,
    device: targetIdentity.id,
    controller: controllerID,
    capability,
  })

  publishTokens(tokens, managerGroup)
  await creatorGroup.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(addCommitMessage),
    message: addCommitMessage,
  })
  managerGroup.confirmAdopted()

  return {
    managerGroup,
    managerIdentity: deviceIdentity,
    controllerID,
    targetDeviceID: targetIdentity.id,
    capability,
    creatorIdentity,
    creatorGroup,
    addCommitMessage,
    tokens,
  }
}
