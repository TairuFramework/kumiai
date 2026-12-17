import { normalizeDID } from '@kokuin/token'
import type { Now } from '@sozai/runtime'

import { parseMLSCredentialIdentity } from './credential.js'
import { createControllerHeadCache } from './embedded-resolver.js'
import {
  type EngineProposal,
  addProposal as engineAddProposal,
  removeProposal,
} from './engine/commit.js'
import { devicePackageIdentity } from './engine/device.js'
import { assertKeyPackageCiphersuite, type KeyPackageBytes } from './engine/key-package-codec.js'
import { commitWithEntries } from './group-commit.js'
import { deriveGroup, type GroupHandle, mutexFor } from './group-handle.js'
import { type AuthorityIdentity, assertGroupAuthority } from './identity.js'
import { signLedgerEntry } from './ledger.js'
import { DEVICE_ENTRY_TYPE } from './registry.js'
import type { YieldOptions } from './types.js'

export type DeviceWriteResult = {
  carriedTokens: Array<string>
  commitMessage: Uint8Array
  newGroup: GroupHandle
  epoch: bigint
}

type GroupSigner = YieldOptions & {
  group: GroupHandle
  identity: AuthorityIdentity
}

export type RegisterDeviceParams = GroupSigner & {
  device: string
  controller: string
  capability?: string
}

export async function registerDevice({
  group,
  identity,
  ...params
}: RegisterDeviceParams): Promise<DeviceWriteResult> {
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  const operationOptions = { ...params, controllerHeadCache: createControllerHeadCache() }
  return mutexFor(group).run(async () => {
    const token = await signLedgerEntry({
      yield: params.yield,
      identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: params.device,
        value: {
          op: 'register',
          controller: params.controller,
          ...(params.capability != null ? { capability: params.capability } : {}),
        },
      },
    })
    const result = await commitWithEntries({
      identity,
      controllerHeadCache: operationOptions.controllerHeadCache,
      yield: params.yield,
      group,
      proposals: [],
      enacted: [token],
      requireAdmin: false,
    })
    const newGroup = await deriveGroup({
      group,
      state: result.state,
      options: operationOptions,
      capabilityTokens: result.capabilityTokens,
    })
    await newGroup.applyLedgerEntries(result.enacted, operationOptions)
    return {
      carriedTokens: result.carriedTokens,
      commitMessage: result.commit,
      newGroup,
      epoch: newGroup.epoch,
    }
  })
}

export type LabelDeviceParams = GroupSigner & {
  device: string
  label: string
  capability: string
}

export async function labelDevice({
  group,
  identity,
  ...params
}: LabelDeviceParams): Promise<DeviceWriteResult> {
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  const operationOptions = { ...params, controllerHeadCache: createControllerHeadCache() }
  return mutexFor(group).run(async () => {
    const token = await signLedgerEntry({
      yield: params.yield,
      identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: params.device,
        value: { op: 'label', label: params.label, capability: params.capability },
      },
    })
    const result = await commitWithEntries({
      identity,
      controllerHeadCache: operationOptions.controllerHeadCache,
      yield: params.yield,
      group,
      proposals: [],
      enacted: [token],
      requireAdmin: false,
    })
    const newGroup = await deriveGroup({
      group,
      state: result.state,
      options: operationOptions,
      capabilityTokens: result.capabilityTokens,
    })
    await newGroup.applyLedgerEntries(result.enacted, operationOptions)
    return {
      carriedTokens: result.carriedTokens,
      commitMessage: result.commit,
      newGroup,
      epoch: newGroup.epoch,
    }
  })
}

export type AddDeviceParams = GroupSigner & {
  now: Now
  keyPackage: KeyPackageBytes
  device: string
  controller: string
  capability: string
}

export async function addDevice({
  now,
  group,
  identity,
  ...params
}: AddDeviceParams): Promise<DeviceWriteResult & { welcomeMessage: Uint8Array }> {
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  const operationOptions = { ...params, controllerHeadCache: createControllerHeadCache() }
  return mutexFor(group).run(async () => {
    assertKeyPackageCiphersuite(params.keyPackage)
    const credential = devicePackageIdentity(params.keyPackage)
    if (credential == null) {
      throw new Error(
        'addDevice: the key package carries a non-basic credential, which names no device DID',
      )
    }
    const presentedDID = normalizeDID(parseMLSCredentialIdentity(credential).id)
    if (presentedDID !== normalizeDID(params.device)) {
      throw new Error(
        `addDevice: the key package presents ${presentedDID}, not the device ${normalizeDID(params.device)}`,
      )
    }

    const token = await signLedgerEntry({
      yield: params.yield,
      identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: params.device,
        value: { op: 'add', controller: params.controller, capability: params.capability },
      },
    })
    const addProposal = engineAddProposal(params.keyPackage)
    const result = await commitWithEntries({
      identity,
      controllerHeadCache: operationOptions.controllerHeadCache,
      yield: params.yield,
      group,
      now,
      proposals: [addProposal],
      enacted: [token],
      ratchetTreeExtension: true,
      requireAdmin: false,
    })
    if (result.welcome == null) {
      throw new Error('addDevice: expected a Welcome message for the add proposal')
    }
    const newGroup = await deriveGroup({
      group,
      state: result.state,
      options: operationOptions,
      capabilityTokens: result.capabilityTokens,
    })
    await newGroup.applyLedgerEntries(result.enacted, operationOptions)
    return {
      carriedTokens: result.carriedTokens,
      commitMessage: result.commit,
      welcomeMessage: result.welcome,
      newGroup,
      epoch: newGroup.epoch,
    }
  })
}

export type RevokeDeviceParams = GroupSigner & {
  device: string
  capability: string
}

export async function revokeDevice({
  group,
  identity,
  ...params
}: RevokeDeviceParams): Promise<DeviceWriteResult> {
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  const operationOptions = { ...params, controllerHeadCache: createControllerHeadCache() }
  return mutexFor(group).run(async () => {
    const token = await signLedgerEntry({
      yield: params.yield,
      identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: params.device,
        value: { op: 'revoke', capability: params.capability },
      },
    })
    const leafIndex = group.findMemberLeafIndex(params.device)
    const proposals: Array<EngineProposal> =
      leafIndex === undefined ? [] : [removeProposal(leafIndex)]
    const result = await commitWithEntries({
      identity,
      controllerHeadCache: operationOptions.controllerHeadCache,
      yield: params.yield,
      group,
      proposals: proposals,
      enacted: [token],
      requireAdmin: false,
    })
    const newGroup = await deriveGroup({
      group,
      state: result.state,
      options: operationOptions,
      capabilityTokens: result.capabilityTokens,
    })
    await newGroup.applyLedgerEntries(result.enacted, operationOptions)
    return {
      carriedTokens: result.carriedTokens,
      commitMessage: result.commit,
      newGroup,
      epoch: newGroup.epoch,
    }
  })
}

export type AnnounceControllerBeaconParams = GroupSigner & {
  controller: string
  logLength: number
  headDigest: string
}

export async function announceControllerBeacon({
  group,
  identity,
  ...params
}: AnnounceControllerBeaconParams): Promise<DeviceWriteResult> {
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  const operationOptions = { ...params, controllerHeadCache: createControllerHeadCache() }
  return mutexFor(group).run(async () => {
    const token = await signLedgerEntry({
      yield: params.yield,
      identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: params.controller,
        value: { op: 'beacon', logLength: params.logLength, headDigest: params.headDigest },
      },
    })
    const result = await commitWithEntries({
      identity,
      controllerHeadCache: operationOptions.controllerHeadCache,
      yield: params.yield,
      group,
      proposals: [],
      enacted: [token],
      requireAdmin: false,
    })
    const newGroup = await deriveGroup({
      group,
      state: result.state,
      options: operationOptions,
      capabilityTokens: result.capabilityTokens,
    })
    await newGroup.applyLedgerEntries(result.enacted, operationOptions)
    return {
      carriedTokens: result.carriedTokens,
      commitMessage: result.commit,
      newGroup,
      epoch: newGroup.epoch,
    }
  })
}
