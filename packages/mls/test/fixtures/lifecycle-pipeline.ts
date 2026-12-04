import { audienceConfirmation } from '@kokuin/capability'
import {
  type ControllerLog,
  createControllerIdentity,
  createRemove,
  createReset,
  createRevoke,
  createRotate,
  epochHeads,
  type SignedEvent,
} from '@kokuin/controller'
import { createIdentity, type OwnIdentity, stringifyToken } from '@kokuin/token'
import {
  createApplicationMessage,
  createCommit,
  createGroupInfoWithExternalPubAndRatchetTree,
  createUpdateProposal,
  type DefaultProposal,
  decode,
  defaultProposalTypes,
  encode,
  generateKeyPackageWithKey,
  joinGroup,
  joinGroupExternal,
  mlsMessageDecoder,
  mlsMessageEncoder,
  nodeTypes,
  processMessage,
  unsafeTestingAuthenticationService,
  wireformats,
} from 'ts-mls'

import { asControllerLog, foldControllerLog } from '../../src/controller-log.js'
import { type ControllerBinding, parseMLSCredentialIdentity } from '../../src/credential.js'
import { makeEngineCredential as makeMLSCredential } from '../../src/engine/credential.js'
import { toEngineExtensions } from '../../src/engine/extensions.js'
import { type NativeState as EngineState, nativeContext } from '../../src/engine/native-state.js'
import { encodeControlEnvelope } from '../../src/envelope.js'
import { resolveMlsContext } from '../../src/group-context.js'
import { createGroup } from '../../src/group-create.js'
import { defaultKeyPackageLifetime } from '../../src/group-credential.js'
import { deriveGroup, type GroupHandle } from '../../src/group-handle.js'
import { processWelcome } from '../../src/group-welcome.js'
import { buildLedgerHeadExtension, extendHead, readLedgerHead } from '../../src/head.js'
import { ledgerEntryDigest } from '../../src/ledger.js'
import { snapshotForChain } from './controller-chain.js'
import { buildEpoch } from './controller-epoch.js'
import {
  bundleBytes,
  constructFromEngine,
  engineContext,
  engineState,
  welcomeBytes,
} from './engine.js'
import { agent, controllerID, controllerSeed, inception } from './lifecycle-ledger.js'

export { agent, controllerID, inception }

export async function managementFixture(kind: 'root' | 'mbr' | 'membership') {
  const now = Math.floor(Date.now() / 1000)
  const epoch = await buildEpoch({ members: 2, renewEvery: now + 10_000 })
  const [member, unknown] = epoch.members
  if (member == null || unknown == null) throw new Error('Missing members')
  let log: ControllerLog = { chain: epoch.log.chain, events: [member.event] }
  const newcomer = await createIdentity({
    keys: [{ purpose: 'sig', alg: 'EdDSA', privateKey: new Uint8Array(32).fill(63) }],
    didMethod: 'peer:4',
  })
  const newcomerLongForm = newcomer.longForm
  if (newcomerLongForm == null) throw new Error('Missing admission long form')
  const alice = agent(41)
  const bob = kind === 'membership' ? member.identity : agent(61)
  const binding = async (iat: number, pin = member): Promise<ControllerBinding> => {
    if (kind === 'membership')
      return { id: epoch.did, prefix: log.chain, member: { add: pin.add, g: 0 }, iat }
    if (kind === 'root') return timedBinding({ identity: bob, iat, exp: now + 1000 })
    return grant(bob, pin, iat)
  }
  const grant = async (identity: OwnIdentity, pin = member, iat = now - 20) => ({
    id: epoch.did,
    prefix: log.chain,
    capability: stringifyToken(
      await pin.identity.signToken({
        payload: {
          sub: epoch.did,
          aud: identity.id,
          act: 'authenticate',
          res: 'kumiai/mls-leaf',
          cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: identity.publicKey }),
          iat,
          exp: now + 1000,
          mbr: { add: pin.add, g: 0 },
        },
        embedLongForm: true,
      }),
    ),
  })
  return {
    alice,
    bob,
    log,
    creatorBinding: await timedBinding({ identity: alice, iat: now - 20, exp: now + 1000 }),
    binding,
    member: { did: member.identity.id, add: member.add },
    newcomer,
    deniedDID: newcomer.id,
    denialAliases: { long: newcomerLongForm, short: newcomer.id },
    nextLog: async (op: 'log' | 'deny' | 'deny-alias' | 'remove') => {
      const folded = await foldControllerLog(epoch.did, log)
      if (!folded.ok) throw new Error(folded.reason)
      const params = {
        did: epoch.did,
        head: folded.head,
        parents: await epochHeads({ did: epoch.did, log: log }),
        signer: epoch.root,
      }
      const event =
        op === 'log'
          ? unknown.event
          : op === 'deny'
            ? await createRevoke({ ...params, target: newcomer.id })
            : op === 'deny-alias'
              ? await createRevoke({ ...params, target: newcomerLongForm })
              : await createRemove({ ...params, add: member.add })
      log = { chain: log.chain, events: [...log.events, event] }
      return log
    },
    admissionBinding: (authority: 'effective' | 'removed' | 'unavailable' | 'foreign') =>
      authority === 'foreign'
        ? binding(now - 20)
        : grant(newcomer, authority === 'unavailable' ? unknown : member),
  }
}

export type TimedBindingParams = {
  identity: OwnIdentity
  iat: number
  exp: number
  parent?: string
  issuer?: OwnIdentity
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
      log: asControllerLog(prefix),
    }))
  return {
    id: controllerID,
    prefix,
    ...(params.parent == null
      ? {}
      : {
          holderGrant: (await timedBinding({ identity, iat, exp: iat + 1000, prefix })).capability,
        }),
    capability: stringifyToken(
      await signer.signToken({
        payload: {
          sub: controllerID,
          aud: identity.id,
          act: 'authenticate',
          res: 'kumiai/mls-leaf',
          cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: identity.publicKey }),
          iat,
          exp,
          ...(params.parent == null ? {} : { cap: params.parent }),
        },
      }),
    ),
  }
}

export type PipelineGroupOptions = {
  controllerLog?: ControllerLog
  leafLifetime?: number
  trustedGrantLifetime?: number
  /** Create a group with no lifecycle controller. */
  standard?: boolean
}

export async function pipelineGroup(options: PipelineGroupOptions = {}) {
  const identity = agent(41)
  const tokens = new Map<string, string>()
  const { group } = await createGroup({
    now: Date.now,
    identity,
    groupID: 'lifecycle-pipeline',
    ...(options.standard
      ? {}
      : {
          controller: await timedBinding({
            identity,
            iat: 100,
            exp: 200,
            prefix: options.controllerLog?.chain,
          }),
          controllerLog: options.controllerLog ?? asControllerLog([inception]),
        }),
    leafLifetime: options.leafLifetime,
    trustedGrantLifetime: options.trustedGrantLifetime,
    commitPolicy: () => 'accept',
    resolveLedgerEntries: async (ids) =>
      ids.map((id) => {
        const token = tokens.get(id)
        if (token == null) throw new Error('Missing test token')
        return token
      }),
  })
  return { group, identity, tokens }
}

export async function rawBundle(
  group: GroupHandle,
  identity: OwnIdentity,
  binding?: ControllerBinding,
) {
  const own = engineState(group).ratchetTree[0]
  return generateKeyPackageWithKey({
    lifetime: defaultKeyPackageLifetime(),
    credential: makeMLSCredential({ identity, controller: binding }),
    signatureKeyPair: { signKey: identity.privateKey, publicKey: identity.publicKey },
    cipherSuite: engineContext(group).cipherSuite,
    capabilities: own?.nodeType === nodeTypes.leaf ? own.leaf.capabilities : undefined,
  })
}

export type RawCommitParams = {
  group: GroupHandle
  proposals?: Array<DefaultProposal>
  /** Rebinds the committer's own leaf in the committed state. */
  binding?: ControllerBinding
  /** Ledger entries enacted through the control envelope and head move. */
  tokens?: Array<string>
}

export async function rawCommit(params: RawCommitParams) {
  const { group, proposals = [], binding, tokens = [] } = params
  const state = structuredClone(engineState(group))
  const extraProposals = [...proposals]
  if (binding != null) {
    const node =
      state.ratchetTree[
        state.groupActiveState.kind === 'active' ? state.privatePath.leafIndex * 2 : 0
      ]
    if (node?.nodeType !== nodeTypes.leaf) throw new Error('Missing own leaf')
    const credential = node.leaf.credential as { credentialType: number; identity: Uint8Array }
    node.leaf.credential = {
      credentialType: 1,
      identity: new TextEncoder().encode(
        JSON.stringify({ ...parseMLSCredentialIdentity(credential.identity), controller: binding }),
      ),
    }
  }
  let authenticatedData: Uint8Array | undefined
  if (tokens.length > 0) {
    const head = readLedgerHead(group)
    if (head == null) throw new Error('Missing ledger head')
    const ids = tokens.map(ledgerEntryDigest)
    const extension = buildLedgerHeadExtension(extendHead({ head: head.head, entryIDs: ids }))
    extraProposals.push({
      proposalType: defaultProposalTypes.group_context_extensions,
      groupContextExtensions: {
        extensions: toEngineExtensions(
          group.extensions().map((held) => (held.type === extension.type ? extension : held)),
        ),
      },
    })
    authenticatedData = encodeControlEnvelope({ v: 1, entries: ids })
  }
  return createCommit({
    authenticatedData,
    context: { ...engineContext(group), authService: unsafeTestingAuthenticationService },
    state,
    extraProposals,
    ratchetTreeExtension: true,
  })
}

export async function rawAdd(
  group: GroupHandle,
  identity: OwnIdentity,
  binding?: ControllerBinding,
) {
  const bundle = await rawBundle(group, identity, binding)
  const result = await rawCommit({
    group,
    proposals: [
      { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
    ],
  })
  return { bundle, result, message: encode(mlsMessageEncoder, result.commit) }
}

/** Real Welcome crypto bypassing only the public invite's role-entry requirement. */
export async function lowLevelWelcome(
  group: GroupHandle,
  identity: OwnIdentity,
  binding: ControllerBinding,
) {
  const added = await rawAdd(group, identity, binding)
  if (added.result.welcome == null) throw new Error('Missing Welcome')
  const context = nativeContext(nativeContext(await resolveMlsContext()))
  const state = await joinGroup({
    context,
    welcome: added.result.welcome.welcome,
    keyPackage: added.bundle.publicPackage,
    privateKeys: added.bundle.privatePackage,
  })
  const joined = await constructFromEngine({
    state,
    context,
    credential: { id: identity.id, groupID: group.groupID },
    commitPolicy: () => 'accept',
    resolveLedgerEntries: group.resolveLedgerEntries,
  })
  await joined.bootstrapLedger({ tokens: group.ledgerTokens })
  return {
    ...added,
    joined,
    author: await deriveGroup(group, added.result.newState as EngineState),
  }
}

/**
 * Real Welcome crypto for a leaf the acceptance gate would refuse, such as a chained leaf without
 * its holder's evidence: neither the author nor the joiner authenticates the tree.
 */
export async function belowGateWelcome(
  group: GroupHandle,
  identity: OwnIdentity,
  binding: ControllerBinding,
) {
  const added = await rawAdd(group, identity, binding)
  if (added.result.welcome == null) throw new Error('Missing Welcome')
  const context = nativeContext(nativeContext(await resolveMlsContext()))
  const state = await joinGroup({
    context: { ...nativeContext(context), authService: unsafeTestingAuthenticationService },
    welcome: added.result.welcome.welcome,
    keyPackage: added.bundle.publicPackage,
    privateKeys: added.bundle.privatePackage,
  })
  const joined = await constructFromEngine({
    state,
    context,
    credential: { id: identity.id, groupID: group.groupID },
    commitPolicy: () => 'accept',
    resolveLedgerEntries: group.resolveLedgerEntries,
  })
  await joined.bootstrapLedger({ tokens: group.ledgerTokens })
  return {
    ...added,
    joined,
    author: await deriveGroup(group, added.result.newState as EngineState),
  }
}

/** A chained binding stripped of its holder's evidence. */
export function withoutHolderEvidence(binding: ControllerBinding): ControllerBinding {
  const { holderGrant: _, ...rest } = binding
  return rest
}

/** Real external resync carrying a caller-selected bound replacement. */
export type LowLevelExternalParams = {
  group: GroupHandle
  identity: OwnIdentity
  binding?: ControllerBinding
  /** Defaults to true. */
  resync?: boolean
}

export async function lowLevelExternal(params: LowLevelExternalParams) {
  const { group, identity, binding, resync = true } = params
  const context = nativeContext(nativeContext(await resolveMlsContext()))
  const bundle = await rawBundle(group, identity, binding)
  const groupInfo = await createGroupInfoWithExternalPubAndRatchetTree(
    engineState(group),
    [],
    nativeContext(context).cipherSuite,
  )
  const result = await joinGroupExternal({
    context,
    groupInfo,
    keyPackage: bundle.publicPackage,
    privateKeys: bundle.privatePackage,
    resync,
  })
  return encode(mlsMessageEncoder, result.commit)
}

export async function rawUpdate(
  group: GroupHandle,
  identity: OwnIdentity,
  binding?: ControllerBinding,
) {
  const state = structuredClone(engineState(group))
  const node = state.ratchetTree[state.privatePath.leafIndex * 2]
  if (node?.nodeType !== nodeTypes.leaf) throw new Error('Missing own leaf')
  node.leaf.credential = makeMLSCredential({ identity, controller: binding })
  state.signaturePrivateKey = identity.privateKey
  node.leaf.signaturePublicKey = identity.publicKey
  const result = await createUpdateProposal({ context: engineContext(group), state })
  return encode(mlsMessageEncoder, result.message)
}

export async function rawApplication(group: GroupHandle) {
  const result = await createApplicationMessage({
    context: engineContext(group),
    state: structuredClone(engineState(group)),
    message: new TextEncoder().encode('delayed'),
  })
  return encode(mlsMessageEncoder, result.message)
}

/** Build a real Welcome while bypassing admission gates to exercise revalidation. */
export async function welcomeBoundary(
  group: GroupHandle,
  identity: OwnIdentity,
  binding: ControllerBinding,
) {
  const bundle = await rawBundle(group, identity, binding)
  const result = await rawCommit({
    group,
    proposals: [
      { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
    ],
  })
  if (result.welcome == null) throw new Error('Missing Welcome')
  const welcome = result.welcome.welcome
  return {
    process: () =>
      processWelcome({
        identity,
        invite: {
          groupID: group.groupID,
          inviterID: agent(41).id,
          recipientDID: identity.id,
          ledgerEntries: group.ledgerTokens,
        },
        welcome: welcomeBytes(welcome),
        keyPackageBundle: bundleBytes({ ...bundle, ownerDID: identity.id }),
      }),
  }
}

/** Apply a fixture's intentionally over-horizon epoch without the kumiai consensus gate. */
export async function lowLevelApply(group: GroupHandle, message: Uint8Array) {
  const decoded = decode(mlsMessageDecoder, message)
  if (
    decoded == null ||
    (decoded.wireformat !== wireformats.mls_private_message &&
      decoded.wireformat !== wireformats.mls_public_message)
  )
    throw new Error('Invalid fixture message')
  const result = await processMessage({
    context: engineContext(group),
    state: engineState(group),
    message: decoded,
  })
  return deriveGroup(group, result.newState as EngineState)
}

export async function oversizedBinding(identity: OwnIdentity, iat: number, exp: number) {
  const rotation = await createRotate({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    prior: inception.event,
    snapshot: await snapshotForChain(controllerID, [inception]),
    seal: 's'.repeat(393216),
  })
  return timedBinding({ identity, iat, exp, prefix: [inception, rotation] })
}

export async function resetPrefix(): Promise<Array<SignedEvent>> {
  return [inception, await createReset({ seed: controllerSeed, profile: 0, gen: 1 })]
}
