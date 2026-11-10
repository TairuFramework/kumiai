import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import {
  commitInvite,
  commitKeyRotation,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  createLastResortKeyPackageBundle,
  decodeClientState,
  encodeClientState,
  type GroupHandle,
  type GroupOptions,
  type KeyPackageBundle,
  keyPackageRef,
  processWelcome,
  restoreGroup,
} from '@kumiai/mls'
import { toB64U } from '@sozai/codec'
import {
  createCommit,
  decode,
  defaultProposalTypes,
  encode,
  mlsMessageDecoder,
  mlsMessageEncoder,
  wireformats,
} from 'ts-mls'

import type { PackageUse } from '../../src/persistence-types.js'
import { restoreMemoryControlHandle, seedMemoryControlState } from './sealed-memory-mls.js'

export async function registryHandle(params: {
  mode: 'real-mls' | 'double'
  handle: GroupHandle
  options: GroupOptions
}): Promise<GroupHandle> {
  if (params.mode === 'real-mls') return params.handle
  const { handle, options } = params
  const state = seedMemoryControlState(
    { ...handle.state, historicalReceiverData: new Map() },
    handle.credential,
    handle.ledgerTokens,
  )
  const model = JSON.parse(new TextDecoder().decode(state.confirmationTag))
  // A Welcome's admission identity remains the authenticated wire identity in both modes.
  model.epochIdentity = toB64U(handle.state.keySchedule.epochAuthenticator)
  state.confirmationTag = new TextEncoder().encode(JSON.stringify(model))
  state.keySchedule.epochAuthenticator = handle.state.keySchedule.epochAuthenticator.slice()
  state.keySchedule.resumptionPsk = state.keySchedule.epochAuthenticator.slice()
  return restoreMemoryControlHandle({
    state,
    credential: handle.credential,
    ledgerEntries: handle.ledgerTokens,
    options,
  })
}

async function createRegistryWelcomeSetup(params: {
  groupID: string
  identity: OwnIdentity
  options: GroupOptions
  kind: PackageUse['kind']
  permission?: 'member' | 'admin'
}) {
  const author = randomIdentity()
  const base = (await createGroup({ identity: author, groupID: params.groupID, ...params.options }))
    .group
  const bundle = await (params.kind === 'last-resort'
    ? createLastResortKeyPackageBundle
    : createKeyPackageBundle)({ identity: params.identity, ...params.options })
  const { invite } = await createInvite({
    group: base,
    identity: author,
    recipientDID: params.identity.id,
    permission: params.permission ?? 'member',
  })
  return { author, base, bundle, invite }
}

export async function alternateWireWelcome(): Promise<{
  original: Uint8Array
  alternate: Uint8Array
  exact: GroupHandle
  alternateHandle: GroupHandle
  identity: OwnIdentity
  invite: Awaited<ReturnType<typeof createInvite>>['invite']
}> {
  const identity = randomIdentity()
  const options: GroupOptions = {
    keyRetention: { retainKeysForGenerations: 1000, maximumForwardRatchetSteps: 1000 },
  }
  const { author, base, bundle, invite } = await createRegistryWelcomeSetup({
    groupID: 'registry-welcome-wire',
    identity,
    options,
    kind: 'ordinary',
  })
  const otherIdentity = randomIdentity()
  const otherBundle = await createKeyPackageBundle({ identity: otherIdentity, ...options })
  const { invite: otherInvite } = await createInvite({
    group: base,
    identity: author,
    recipientDID: otherIdentity.id,
    permission: 'member',
  })
  const { newGroup: enacted } = await commitLedgerEntries({
    group: base,
    tokens: [
      ...invite.ledgerEntries.slice(base.ledgerTokens.length),
      ...otherInvite.ledgerEntries.slice(base.ledgerTokens.length),
    ],
  })
  invite.ledgerEntries = enacted.ledgerTokens
  otherInvite.ledgerEntries = enacted.ledgerTokens
  const result = await createCommit({
    context: enacted.context,
    state: enacted.state,
    extraProposals: [
      { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
      { proposalType: defaultProposalTypes.add, add: { keyPackage: otherBundle.publicPackage } },
    ],
    ratchetTreeExtension: true,
  })
  if (result.welcome == null) throw new Error('expected a Welcome for both recipients')
  const original = encode(mlsMessageEncoder, result.welcome)
  const decoded = decode(mlsMessageDecoder, original)
  if (decoded?.wireformat !== wireformats.mls_welcome) {
    throw new Error('expected a framed MLSMessage(Welcome)')
  }
  const alternate = encode(mlsMessageEncoder, {
    ...decoded,
    welcome: { ...decoded.welcome, secrets: [...decoded.welcome.secrets].reverse() },
  })
  const join = async (welcome: Uint8Array) => {
    return (await processWelcome({ identity, invite, welcome, keyPackageBundle: bundle, options }))
      .group
  }
  const exact = await join(original)
  const alternateHandle = await join(alternate)
  return { original, alternate, exact, alternateHandle, identity, invite }
}

export async function createRegistryWelcomeHistory(params: {
  mode: 'real-mls' | 'double'
  groupID: string
  identity: OwnIdentity
  options: GroupOptions
  kind: PackageUse['kind']
}) {
  const {
    base,
    bundle: reusableBundle,
    invite,
  } = await createRegistryWelcomeSetup({
    ...params,
    permission: 'admin',
  })
  const retained: Array<{ handle: GroupHandle; join(): Promise<GroupHandle> }> = []
  const bundles: Array<KeyPackageBundle> = []
  async function at(epoch: number) {
    const bundle =
      params.kind === 'ordinary'
        ? await createKeyPackageBundle({ identity: params.identity, ...params.options })
        : reusableBundle
    bundles.push(bundle)
    const packageUse: PackageUse = {
      sourceID: params.kind === 'ordinary' ? 'registry-welcome' : 'registry-welcome-last-resort',
      ref: await keyPackageRef({
        keyPackage: bundle.publicPackage,
        cryptoProvider: params.options.cryptoProvider,
      }),
      kind: params.kind,
    }
    let source = base
    while (Number(source.epoch) < epoch) source = (await commitKeyRotation(source)).newGroup
    const added = await commitInvite({ group: source, keyPackage: bundle.publicPackage, invite })
    const join = async () => {
      const { group } = await processWelcome({
        identity: params.identity,
        invite,
        welcome: added.welcomeMessage,
        keyPackageBundle: bundle,
        ratchetTree: added.newGroup.state.ratchetTree,
        options: params.options,
      })
      return registryHandle({ mode: params.mode, handle: group, options: params.options })
    }
    const handle = await join()
    retained.push({ handle, join })
    return { handle, packageUse }
  }
  const unusedOlder = await at(0)
  const exact = await at(1)
  const alternate = await at(1)
  const state = decodeClientState(encodeClientState(exact.handle.state))
  if (state === undefined) throw new Error('Invalid retained Welcome')
  const restored = await (params.mode === 'double' ? restoreMemoryControlHandle : restoreGroup)({
    state,
    credential: exact.handle.credential,
    ledgerEntries: exact.handle.ledgerTokens,
    options: params.options,
  })
  const newer = await at(2)
  return {
    bundles,
    history: {
      exact: exact.handle,
      alternate: alternate.handle,
      restored,
      newer: newer.handle,
      unusedOlder: unusedOlder.handle,
      packageUses: {
        exact: exact.packageUse,
        alternate: alternate.packageUse,
        restored: exact.packageUse,
        newer: newer.packageUse,
        unusedOlder: unusedOlder.packageUse,
      },
    },
    retained,
  }
}
