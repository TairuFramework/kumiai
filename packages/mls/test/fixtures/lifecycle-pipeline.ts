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
import type { CryptoProvider } from '@kokuin/crypto'
import {
  type FullIdentity,
  isControllerDID,
  type MultiKeyIdentity,
  stringifyToken,
} from '@kokuin/token'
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
  makeCustomExtension,
  mlsMessageDecoder,
  mlsMessageEncoder,
  nodeTypes,
  processMessage,
  unsafeTestingAuthenticationService,
  wireformats,
} from 'ts-mls'

import { CAPABILITY_TOKENS_EXTENSION_TYPE } from '../../src/anchor.js'
import {
  advanceTokenSet,
  citedTokenDigests,
  encodeCapabilityTokens,
  tokenSetOf,
} from '../../src/capability-tokens.js'
import { asControllerLog, foldControllerLog } from '../../src/controller-log.js'
import { type ControllerBinding, parseMLSCredentialIdentity } from '../../src/credential.js'
import { makeEngineCredential as makeMLSCredential } from '../../src/engine/credential.js'
import { toEngineExtensions } from '../../src/engine/extensions.js'
import { proposedTree } from '../../src/engine/incoming.js'
import { type NativeState as EngineState, nativeContext } from '../../src/engine/native-state.js'
import { treeView } from '../../src/engine/tree.js'
import { encodeControlEnvelope } from '../../src/envelope.js'
import { resolveMLSContext } from '../../src/group-context.js'
import { createGroup } from '../../src/group-create.js'
import { defaultKeyPackageLifetime } from '../../src/group-credential.js'
import { deriveGroup, type GroupHandle } from '../../src/group-handle.js'
import { treeBindings } from '../../src/group-tokens.js'
import { processWelcome } from '../../src/group-welcome.js'
import { buildLedgerHeadExtension, extendHead, readLedgerHead } from '../../src/head.js'
import { HISTORY_HORIZON } from '../../src/history.js'
import { authorityIdentity } from '../../src/identity.js'
import { ledgerEntryDigest } from '../../src/ledger.js'
import {
  bindingTokens,
  fixtureLookup,
  fixtureOptions,
  rememberCommitTokens,
  rememberToken,
} from './capability-tokens.js'
import { snapshotForChain } from './controller-chain.js'
import { buildEpoch } from './controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './controller-head.js'
import { createFixtureIdentity } from './device.js'
import {
  bundleBytes,
  constructFromEngine,
  engineContext,
  engineState,
  fixtureStateTokens,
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
  const newcomer = await createFixtureIdentity({ writeSeed: new Uint8Array(32).fill(63) })
  const newcomerLongForm = newcomer.longForm
  if (newcomerLongForm == null) throw new Error('Missing admission long form')
  const alice = await agent(41)
  const bob = kind === 'membership' ? member.identity : await agent(61)
  const binding = async (iat: number, pin = member): Promise<ControllerBinding> => {
    if (kind === 'membership')
      return { id: epoch.did, head: fixtureHead(log.chain), member: { add: pin.add, g: 0 }, iat }
    if (kind === 'root') return timedBinding({ identity: bob, iat, exp: now + 1000 })
    return grant({ identity: bob, pin, iat })
  }
  type GrantParams = {
    identity: MultiKeyIdentity
    pin?: typeof member
    iat?: number
  }

  const grant = async ({ identity, pin = member, iat = now - 20 }: GrantParams) => ({
    id: epoch.did,
    head: fixtureHead(log.chain),
    capabilityDigest: rememberToken(
      stringifyToken(
        await pin.identity.signAuthorityToken({
          payload: {
            sub: epoch.did,
            aud: identity.id,
            act: 'authenticate',
            res: 'kumiai/mls-leaf',
            cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: identity.writeKey.publicKey }),
            iat,
            exp: now + 1000,
            mbr: { add: pin.add, g: 0 },
          },
          embedLongForm: true,
        }),
      ),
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
      const folded = await foldControllerLog({ did: epoch.did, log })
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
        : grant({ identity: newcomer, pin: authority === 'unavailable' ? unknown : member }),
  }
}

export type TimedBindingParams = {
  identity: MultiKeyIdentity
  iat: number
  exp: number
  parent?: string
  issuer?: FullIdentity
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
  const sign = isControllerDID(signer.id)
    ? signer.signToken
    : authorityIdentity(signer).signAuthorityToken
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
        await sign({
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

export type PipelineGroupOptions = {
  crypto?: CryptoProvider
  controllerLog?: ControllerLog
  leafLifetime?: number
  trustedGrantLifetime?: number
  directGrantsOnly?: true
  standard?: boolean
}

export async function pipelineGroup(options: PipelineGroupOptions = {}) {
  const identity = await agent(41)
  const tokens = new Map<string, string>()
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'lifecycle-pipeline',
      crypto: options.crypto,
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
      directGrantsOnly: options.directGrantsOnly,
      commitPolicy: () => 'accept',
      resolveLedgerEntries: async (ids) =>
        ids.map((id) => {
          const token = tokens.get(id)
          if (token == null) throw new Error('Missing test token')
          return token
        }),
    }),
  )
  return { group, identity, tokens }
}

export type RawBundleParams = {
  group: GroupHandle
  identity: MultiKeyIdentity
  binding?: ControllerBinding
  extensions?: Array<ReturnType<typeof makeCustomExtension>>
}

export async function rawBundle({ group, identity, binding, extensions }: RawBundleParams) {
  const own = engineState(group).ratchetTree[0]
  return generateKeyPackageWithKey({
    extensions: extensions ?? [
      makeCustomExtension({
        extensionType: CAPABILITY_TOKENS_EXTENSION_TYPE,
        extensionData: encodeCapabilityTokens(bindingTokens(binding)),
      }),
    ],
    lifetime: defaultKeyPackageLifetime(),
    credential: makeMLSCredential({ identity, controller: binding }),
    signatureKeyPair: {
      signKey: identity.writeKey.privateKey,
      publicKey: identity.writeKey.publicKey,
    },
    cipherSuite: engineContext(group).cipherSuite,
    capabilities: own?.nodeType === nodeTypes.leaf ? own.leaf.capabilities : undefined,
  })
}

export type RawCommitParams = {
  group: GroupHandle
  proposals?: Array<DefaultProposal>
  binding?: ControllerBinding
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
  const result = await createCommit({
    authenticatedData,
    context: { ...engineContext(group), authService: unsafeTestingAuthenticationService },
    state,
    extraProposals,
    ratchetTreeExtension: true,
    groupInfoExtensions: [
      makeCustomExtension({
        extensionType: CAPABILITY_TOKENS_EXTENSION_TYPE,
        extensionData: encodeCapabilityTokens([
          ...advanceTokenSet({
            held: new Map([...fixtureLookup().held, ...group.capabilityTokens]),
            carried: new Map(),
            cited: citedTokenDigests({
              leaves: treeBindings(
                treeView({
                  ...state,
                  ratchetTree: proposedTree({
                    state: state as EngineState,
                    entries: extraProposals.map((proposal) => ({
                      proposal,
                      senderLeafIndex: state.privatePath.leafIndex,
                    })),
                  }),
                } as EngineState),
              ),
              ledger: [...group.ledger],
            }),
          }).values(),
        ]),
      }),
    ],
  })
  const nextTokens = advanceTokenSet({
    held: new Map([...fixtureLookup().held, ...group.capabilityTokens]),
    carried: new Map(),
    cited: citedTokenDigests({
      leaves: treeBindings(treeView(result.newState as EngineState)),
      ledger: [...group.ledger],
    }),
  })
  const added = tokenSetOf(
    extraProposals.flatMap((proposal) =>
      proposal.proposalType === 1 && 'add' in proposal
        ? proposal.add.keyPackage.extensions.flatMap((extension) =>
            extension.extensionType === CAPABILITY_TOKENS_EXTENSION_TYPE &&
            extension.extensionData instanceof Uint8Array
              ? (JSON.parse(new TextDecoder().decode(extension.extensionData)) as Array<string>)
              : [],
          )
        : [],
    ),
  )
  const carriedTokens = [...nextTokens]
    .filter(([digest]) => !group.capabilityTokens.has(digest) && !added.has(digest))
    .map(([, token]) => token)
  rememberCommitTokens(encode(mlsMessageEncoder, result.commit), carriedTokens)
  return { ...result, carriedTokens }
}

export type RawAddParams = {
  group: GroupHandle
  identity: MultiKeyIdentity
  binding?: ControllerBinding
}

export async function rawAdd({ group, identity, binding }: RawAddParams) {
  const bundle = await rawBundle({ group, identity, binding })
  const result = await rawCommit({
    group,
    proposals: [
      { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
    ],
  })
  return { bundle, result, message: encode(mlsMessageEncoder, result.commit) }
}

export type LowLevelWelcomeParams = {
  group: GroupHandle
  identity: MultiKeyIdentity
  binding: ControllerBinding
}

export async function lowLevelWelcome({ group, identity, binding }: LowLevelWelcomeParams) {
  const added = await rawAdd({ group, identity, binding })
  if (added.result.welcome == null) throw new Error('Missing Welcome')
  const context = nativeContext(
    nativeContext(
      await resolveMLSContext({
        resolveControllerChain: fixtureResolveControllerChain,
        capabilityTokens: [...fixtureLookup().held.values()],
      }),
    ),
  )
  const state = await joinGroup({
    context,
    welcome: added.result.welcome.welcome,
    keyPackage: added.bundle.publicPackage,
    privateKeys: added.bundle.privatePackage,
  })
  const joined = await constructFromEngine({
    state,
    context,
    capabilityTokens: new Map([...fixtureLookup().held, ...group.capabilityTokens]),
    credential: { id: identity.id, groupID: group.groupID },
    commitPolicy: () => 'accept',
    resolveLedgerEntries: group.resolveLedgerEntries,
  })
  await joined.bootstrapLedger({ tokens: group.ledgerTokens })
  return {
    ...added,
    joined,
    author: await deriveGroup({
      group,
      state: added.result.newState as EngineState,
      capabilityTokens: [
        ...fixtureStateTokens({
          state: added.result.newState,
          ledger: group.ledger,
          available: new Map([...fixtureLookup().held, ...group.capabilityTokens]),
        }).values(),
      ],
    }),
  }
}

export type BelowGateWelcomeParams = {
  group: GroupHandle
  identity: MultiKeyIdentity
  binding: ControllerBinding
}

export async function belowGateWelcome({ group, identity, binding }: BelowGateWelcomeParams) {
  const added = await rawAdd({ group, identity, binding })
  if (added.result.welcome == null) throw new Error('Missing Welcome')
  const context = nativeContext(
    nativeContext(
      await resolveMLSContext({
        resolveControllerChain: fixtureResolveControllerChain,
        capabilityTokens: [...fixtureLookup().held.values()],
      }),
    ),
  )
  const state = await joinGroup({
    context: { ...nativeContext(context), authService: unsafeTestingAuthenticationService },
    welcome: added.result.welcome.welcome,
    keyPackage: added.bundle.publicPackage,
    privateKeys: added.bundle.privatePackage,
  })
  const joined = await constructFromEngine({
    state,
    context,
    capabilityTokens: new Map([...fixtureLookup().held, ...group.capabilityTokens]),
    credential: { id: identity.id, groupID: group.groupID },
    commitPolicy: () => 'accept',
    resolveLedgerEntries: group.resolveLedgerEntries,
  })
  await joined.bootstrapLedger({ tokens: group.ledgerTokens })
  return {
    ...added,
    joined,
    author: await deriveGroup({
      group,
      state: added.result.newState as EngineState,
      capabilityTokens: [
        ...fixtureStateTokens({
          state: added.result.newState,
          ledger: group.ledger,
          available: new Map([...fixtureLookup().held, ...group.capabilityTokens]),
        }).values(),
      ],
    }),
  }
}

export function withoutHolderEvidence(binding: ControllerBinding): ControllerBinding {
  const { holderGrantDigest: _, ...rest } = binding
  return rest
}

export type LowLevelExternalParams = {
  group: GroupHandle
  identity: MultiKeyIdentity
  binding?: ControllerBinding
  resync?: boolean
}

export async function lowLevelExternal(params: LowLevelExternalParams) {
  const { group, identity, binding, resync = true } = params
  const context = nativeContext(
    nativeContext(
      await resolveMLSContext({
        resolveControllerChain: fixtureResolveControllerChain,
        capabilityTokens: [...fixtureLookup().held.values()],
      }),
    ),
  )
  const bundle = await rawBundle({ group, identity, binding })
  const groupInfo = await createGroupInfoWithExternalPubAndRatchetTree(
    engineState(group),
    [],
    nativeContext(context).cipherSuite,
  )
  const result = await joinGroupExternal({
    context,
    groupInfo,
    authenticatedData: encodeControlEnvelope({ v: 1, tokens: bindingTokens(binding) }),
    keyPackage: bundle.publicPackage,
    privateKeys: bundle.privatePackage,
    resync,
  })
  return encode(mlsMessageEncoder, result.commit)
}

export type RawUpdateParams = {
  group: GroupHandle
  identity: MultiKeyIdentity
  binding?: ControllerBinding
}

export async function rawUpdate({ group, identity, binding }: RawUpdateParams) {
  const state = structuredClone(engineState(group))
  const node = state.ratchetTree[state.privatePath.leafIndex * 2]
  if (node?.nodeType !== nodeTypes.leaf) throw new Error('Missing own leaf')
  node.leaf.credential = makeMLSCredential({ identity, controller: binding })
  state.signaturePrivateKey = identity.writeKey.privateKey
  node.leaf.signaturePublicKey = identity.writeKey.publicKey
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

export type WelcomeBoundaryParams = {
  group: GroupHandle
  identity: MultiKeyIdentity
  binding: ControllerBinding
}

export async function welcomeBoundary({ group, identity, binding }: WelcomeBoundaryParams) {
  const bundle = await rawBundle({ group, identity, binding })
  const result = await rawCommit({
    group,
    proposals: [
      { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
    ],
  })
  if (result.welcome == null) throw new Error('Missing Welcome')
  const welcome = result.welcome.welcome
  return {
    process: async () =>
      processWelcome({
        options: { resolveControllerChain: fixtureResolveControllerChain },
        identity,
        invite: {
          groupID: group.groupID,
          inviterID: (await agent(41)).id,
          recipientDID: identity.id,
          ledgerEntries: group.ledgerTokens,
        },
        welcome: welcomeBytes(welcome),
        keyPackageBundle: bundleBytes({ ...bundle, ownerDID: identity.id }),
      }),
  }
}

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
  return deriveGroup({
    capabilityTokens: [
      ...fixtureStateTokens({
        state: result.newState,
        ledger: group.ledger,
        available: new Map([...fixtureLookup().held, ...group.capabilityTokens]),
      }).values(),
    ],
    group,
    state: result.newState as EngineState,
  })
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
