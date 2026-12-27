import type { ControllerLog } from '@kokuin/controller'
import { normalizeDID } from '@kokuin/token'
import type { SignedHubStatement } from '@kumiai/hub-chain'
import type { Now } from '@sozai/runtime'

import { CAPABILITY_TOKENS_EXTENSION_TYPE, LEDGER_HEAD_EXTENSION_TYPE } from './anchor.js'
import {
  advanceTokenSet,
  citedTokenDigests,
  encodeCapabilityTokens,
  tokenSetOf,
} from './capability-tokens.js'
import { isGroupCreator } from './creator-rule.js'
import { parseMLSCredentialIdentity } from './credential.js'
import { verifyDeviceEntry } from './device-proof.js'
import {
  type ControllerHeadResolutionOptions,
  createControllerHeadCache,
  prefixRelation,
  resolveControllerHead,
} from './embedded-resolver.js'
import { credentialContext } from './engine/authentication.js'
import {
  commitFacts,
  commitPreview,
  createEngineCommit,
  type EngineCommit,
  type EngineProposal,
  addProposal as engineAddProposal,
  isAddProposal,
  removeProposal,
} from './engine/commit.js'
import { toIncomingChange } from './engine/incoming.js'
import { assertKeyPackageCiphersuite, type KeyPackageBytes } from './engine/key-package-codec.js'
import { assertStateHasNoPendingLeafProposals } from './engine/pending-proposals.js'
import type { EngineState } from './engine/state.js'
import {
  packageLeaf,
  packageTokens,
  stateLeafTree,
  stateWithPending,
} from './engine/state-access.js'
import { treeView } from './engine/tree.js'
import { encodeControlEnvelope } from './envelope.js'
import { foldEnvelope } from './envelope-fold.js'
import { LeafBindingError, RemovedMemberError } from './errors.js'
import type { FoldInput } from './fold.js'
import { withJudging } from './group-context.js'
import { assertBindingAuthorTime } from './group-credential.js'
import {
  assertCreatorManagedChange,
  buildCommitPolicyContext,
  CommitRejectedError,
  deriveGroup,
  engineContextFor,
  engineStateFor,
  type GroupHandle,
  mutexFor,
} from './group-handle.js'
import { controllerLogDelta, preservationClock } from './group-lifecycle.js'
import { treeBindings } from './group-tokens.js'
import { buildLedgerHeadExtension, extendHead, readLedgerHead } from './head.js'
import {
  decodeHubControllerChain,
  encodeHubControllerChain,
  HUB_CONTROLLER_EXTENSION_TYPE,
} from './hub-controller.js'
import { type AuthorityIdentity, assertGroupAuthority } from './identity.js'
import { closingLeaveEntries } from './leaving.js'
import {
  ledgerEntryDigest,
  signLedgerEntry,
  type VerifiedLedgerEntry,
  verifyLedgerEntry,
} from './ledger.js'
import {
  isUnchangedCredential,
  prepareLifecycleGate,
  rejectionReason,
  validateEntry,
} from './lifecycle.js'
import { authority, controllerOf, DEVICE_ENTRY_TYPE, type DeviceValue } from './registry.js'
import { enactedRemovalsIn } from './removal-entry.js'
import { type GroupPermission, ROLE_ENTRY_TYPE } from './roster.js'
import { staleLeafIndex } from './stale-leaf.js'
import type { GroupExtension, Invite, YieldOptions } from './types.js'

export type InviteRecipientMismatchErrorParams = {
  groupID: string
  expectedDID: string
  actualDID: string
}

export class InviteRecipientMismatchError extends Error {
  #groupID: string
  #expectedDID: string
  #actualDID: string

  constructor(params: InviteRecipientMismatchErrorParams) {
    super(
      `commitInvite: the key package presents ${params.actualDID}, but the invite names recipient ${params.expectedDID}`,
    )
    this.name = 'InviteRecipientMismatchError'
    this.#groupID = params.groupID
    this.#expectedDID = params.expectedDID
    this.#actualDID = params.actualDID
  }

  get groupID(): string {
    return this.#groupID
  }

  get expectedDID(): string {
    return this.#expectedDID
  }

  get actualDID(): string {
    return this.#actualDID
  }
}

export type CreateInviteParams = YieldOptions & {
  group: GroupHandle
  identity: AuthorityIdentity
  recipientDID: string
  controllerLog?: ControllerLog
} & (
    | { permission: GroupPermission; entries?: never }
    | { permission?: never; entries?: Array<string> }
  )

export type CreateInviteResult = {
  invite: Invite
}

const INVITE_ENTRIES = new WeakMap<Invite, ReadonlyArray<string>>()

export async function createInvite(params: CreateInviteParams): Promise<CreateInviteResult> {
  const { group, identity, recipientDID } = params
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  let appended: Array<string>
  if (group.anchor.controller != null) {
    if (params.permission != null)
      throw new Error('createInvite: lifecycle invites have no permission')
    if (group.findMemberLeafIndex(identity.id) == null) {
      throw new Error('createInvite: the inviter must hold a leaf')
    }
    appended = [...(params.entries ?? [])]
    for (const token of appended) {
      const verified = await verifyLedgerEntry({ token, crypto: group.crypto, yield: params.yield })
      if (
        verified == null ||
        verified.entry.groupID !== group.groupID ||
        verified.entry.type.startsWith('kumiai.') ||
        normalizeDID(verified.issuer) !== normalizeDID(identity.id)
      )
        throw new Error('createInvite: entries must be consumer entries signed by the inviter')
    }
    if (params.controllerLog != null) {
      const delta = await controllerLogDelta({
        group,
        log: params.controllerLog,
        yield: params.yield,
      })
      if (delta != null)
        appended.unshift(
          await signLedgerEntry({
            yield: params.yield,
            identity,
            entry: {
              type: DEVICE_ENTRY_TYPE,
              groupID: group.groupID,
              subject: group.anchor.controller,
              value: { op: 'log', proof: delta },
            },
          }),
        )
    }
  } else {
    if (params.permission == null)
      throw new Error('createInvite: standard invites require permission')
    if (
      group.roster.roles.get(authority({ registry: group.registry, issuer: identity.id })) !==
      'admin'
    ) {
      throw new Error('createInvite: the inviter must be an admin in the group roster')
    }
    if (group.anchor.creatorManaged === true) {
      if (!isGroupCreator(group.anchor, identity.id))
        throw new Error('createInvite: only the creator can invite to this group')
      const memberDID = normalizeDID(recipientDID)
      if (group.removedDIDs.has(memberDID))
        throw new RemovedMemberError({ groupID: group.groupID, memberDID })
    }
    appended = [
      await signLedgerEntry({
        yield: params.yield,
        identity,
        entry: {
          type: ROLE_ENTRY_TYPE,
          groupID: group.groupID,
          subject: recipientDID,
          value: params.permission,
        },
      }),
    ]
  }
  const invite: Invite = {
    groupID: group.groupID,
    inviterID: identity.id,
    recipientDID,
    ledgerEntries: [...group.ledgerTokens, ...appended],
  }
  INVITE_ENTRIES.set(invite, [...invite.ledgerEntries])
  return { invite }
}

function extensionsWithHead(group: GroupHandle, entryIDs: Array<string>): Array<GroupExtension> {
  const current = readLedgerHead(group)
  if (current == null) {
    throw new Error('group has no ledger head extension; it cannot enact ledger entries')
  }
  const next = buildLedgerHeadExtension(extendHead({ head: current.head, entryIDs }))
  return group.extensions().map((ext) => (ext.type === LEDGER_HEAD_EXTENSION_TYPE ? next : ext))
}

export { proposedTree } from './engine/incoming.js'

export type CommitWithEntriesParams = YieldOptions &
  ControllerHeadResolutionOptions & {
    group: GroupHandle
    identity: AuthorityIdentity
    proposals: Array<EngineProposal>
    pendingState?: EngineState
    enacted: Array<string>
    hubHandover?: SignedHubStatement
    capabilityTokens?: Array<string>
    ratchetTreeExtension?: boolean
    requireAdmin?: boolean
    commitState?: EngineState
    now?: Now
  }

export async function commitWithEntries(params: CommitWithEntriesParams): Promise<
  EngineCommit & {
    enacted: Array<string>
    carriedTokens: Array<string>
    capabilityTokens: Array<string>
  }
> {
  const controllerHeadCache = params.controllerHeadCache ?? createControllerHeadCache()
  const { group, identity, proposals: extraProposals } = params
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  for (const proposal of extraProposals) {
    if (isAddProposal(proposal)) assertKeyPackageCiphersuite(proposal.keyPackage)
  }
  if (extraProposals.some(isAddProposal) && !params.ratchetTreeExtension) {
    throw new Error('commitWithEntries: ratchet-tree extension is required for an Add')
  }
  assertStateHasNoPendingLeafProposals(engineStateFor(group))
  assertStateHasNoPendingLeafProposals(params.commitState)
  assertStateHasNoPendingLeafProposals(params.pendingState)
  const enacted = [...params.enacted]
  const addTokens = extraProposals.flatMap((proposal) =>
    isAddProposal(proposal) ? packageTokens(proposal.keyPackage) : [],
  )
  const supplied = tokenSetOf(params.capabilityTokens ?? [])
  const tokens = {
    held: group.capabilityTokens,
    carried: tokenSetOf([...supplied.values(), ...addTokens]),
  }
  if (group.anchor.controller != null && group.findMemberLeafIndex(group.credential.id) == null) {
    throw new Error('the committer must hold a leaf')
  }
  const ratchetTreeExtension = params.ratchetTreeExtension ?? false
  const requireAdmin = params.requireAdmin ?? params.hubHandover == null
  if (
    requireAdmin &&
    group.anchor.controller == null &&
    group.roster.roles.get(authority({ registry: group.registry, issuer: group.credential.id })) !==
      'admin'
  ) {
    throw new Error('the committer must be an admin in the group roster')
  }

  const inputs: Array<FoldInput> = []
  for (const token of enacted) {
    const verified = await verifyLedgerEntry({ token, crypto: group.crypto, yield: params.yield })
    if (verified == null) {
      throw new Error('cannot enact a ledger entry whose signature does not verify')
    }
    inputs.push({ verified, entryID: ledgerEntryDigest(token) })
  }
  const membershipChange = commitFacts({
    state: stateWithPending(params.commitState ?? engineStateFor(group), params.pendingState),
    proposals: extraProposals,
  })
  if (membershipChange.kind !== 'commit') throw new Error('Expected commit facts')
  for (const token of await closingLeaveEntries({
    group,
    identity,
    entries: inputs,
    change: membershipChange,
    yield: params.yield,
  })) {
    const verified = await verifyLedgerEntry({ token, crypto: group.crypto, yield: params.yield })
    if (verified == null) throw new Error('Invalid authored leave closure')
    enacted.push(token)
    inputs.push({ verified, entryID: ledgerEntryDigest(token) })
  }
  const foldEntries = async () =>
    await foldEnvelope({
      controllerHeadCache,
      tokens,
      crypto: group.crypto,
      yield: params.yield,
      anchor: group.anchor,
      baseRoster: group.roster,
      baseRegistry: group.registry,
      baseHub: group.hub,
      baseRemoved: group.removedDIDs,
      baseEntryIDs: new Set(group.ledger.map(({ entryID }) => entryID)),
      entries: inputs,
      groupID: group.groupID,
      context:
        group.anchor.controller == null
          ? undefined
          : {
              controllerID: group.anchor.controller,
              memberController: (did) => group.bindingOfDID(did)?.controller,
            },
    })
  let fold = await foldEntries()
  if (!fold.ok) {
    if (fold.error != null) throw fold.error
    throw new Error(`cannot enact ledger entry ${fold.entryID}: ${fold.reason}`)
  }

  const sourceState = params.commitState ?? engineStateFor(group)
  const candidateTree = commitPreview(
    stateWithPending(sourceState, params.pendingState),
    extraProposals,
  )
  const clocks = await preservationClock({
    identity,
    controllerHeadCache,
    tokens,
    yield: params.yield,
    group,
    candidateTree,
    candidateRegistry: fold.registry,
  })
  for (const clock of clocks) {
    const verified = await verifyLedgerEntry({
      token: clock,
      crypto: group.crypto,
      yield: params.yield,
    })
    if (verified == null) throw new Error('Invalid preservation clock')
    enacted.push(clock)
    inputs.push({ verified, entryID: ledgerEntryDigest(clock) })
    fold = await foldEntries()
    if (!fold.ok) throw fold.error ?? new Error(fold.reason)
  }

  const proofCtx = {
    bindingOfDID: (d: string) => group.bindingOfDID(d),
    controllerOf: (d: string) => controllerOf({ registry: group.registry, deviceDID: d }),
  }
  for (const input of inputs) {
    if (input.verified.entry.type !== DEVICE_ENTRY_TYPE) continue
    if (
      group.anchor.controller != null &&
      (input.verified.entry.value as DeviceValue).op !== 'beacon'
    ) {
      continue
    }
    const ok = await verifyDeviceEntry({
      verified: input.verified as VerifiedLedgerEntry<DeviceValue>,
      ctx: proofCtx,
      options: {
        controllerHeadCache,
        registry: group.registry,
        resolveControllerChain: group.resolveControllerChain,
        crypto: group.crypto,
        yield: params.yield,
      },
    })
    if (!ok) {
      throw new Error(`cannot enact device entry ${input.entryID}: proof verification failed`)
    }
  }

  const entryIDs = enacted.map(ledgerEntryDigest)

  const enactedDeviceEntries = inputs
    .filter((i) => i.verified.entry.type === DEVICE_ENTRY_TYPE)
    .map((i) => ({
      subject: normalizeDID(i.verified.entry.subject),
      op: (i.verified.entry.value as DeviceValue).op,
    }))
  const gateContext = buildCommitPolicyContext(group, {
    baseRoster: group.roster,
    candidateRoster: fold.roster,
    entryIDs,
    enactedDeviceEntries,
    enactedRemovals: enactedRemovalsIn(inputs.map(({ verified }) => verified)),
  })
  const commitState = stateWithPending(
    params.commitState ?? engineStateFor(group),
    params.pendingState,
  )

  const proposals = [...extraProposals]
  let extensions = entryIDs.length > 0 ? extensionsWithHead(group, entryIDs) : undefined
  if (params.hubHandover != null) {
    extensions ??= group.extensions()
    const previous = extensions.find((ext) => ext.type === HUB_CONTROLLER_EXTENSION_TYPE)
    const entries = previous == null ? [] : decodeHubControllerChain(previous.data)
    const extension = {
      type: HUB_CONTROLLER_EXTENSION_TYPE,
      data: encodeHubControllerChain([...entries, params.hubHandover]),
    }
    extensions =
      previous == null
        ? [...extensions, extension]
        : extensions.map((ext) => (ext.type === HUB_CONTROLLER_EXTENSION_TYPE ? extension : ext))
  }

  const gate = await prepareLifecycleGate({
    controllerHeadCache,
    tokens,
    yield: params.yield,
    group,
    entries: inputs.map(({ verified }) => verified),
    entryIDs: inputs.map(({ entryID }) => entryID),
    candidateRegistry: fold.registry,
    context: gateContext,
  })
  const incoming = commitFacts({ state: commitState, proposals, extensions })
  try {
    await gate.check(incoming)
  } catch (cause) {
    if (params.pendingState == null) throw cause
    const error = new CommitRejectedError({
      proposals: (() => {
        const change = toIncomingChange(incoming)
        return change.kind === 'commit' ? change.proposals : []
      })(),
      senderLeafIndex: group.ownLeafIndex,
      reason: rejectionReason(cause),
    })
    error.cause = cause
    throw error
  }
  assertCreatorManagedChange(incoming, gateContext)
  for (const proposal of proposals) {
    if (isAddProposal(proposal)) {
      const leaf = packageLeaf(proposal.keyPackage)
      if (leaf.identity != null) {
        const binding = parseMLSCredentialIdentity(leaf.identity).controller
        advanceTokenSet({
          held: new Map(),
          carried: tokenSetOf(packageTokens(proposal.keyPackage)),
          cited: citedTokenDigests({
            leaves: [{ ...binding, leafKey: leaf.signaturePublicKey }],
            ledger: [],
          }),
        })
      }
      const identity = leaf.identity
      if (identity != null) {
        if (params.now == null) throw new Error('commitWithEntries: an Add needs a clock')
        assertBindingAuthorTime({
          tokens,
          controller: parseMLSCredentialIdentity(identity).controller,
          nowSeconds: Math.floor(params.now() / 1000),
        })
      }
      await validateEntry({
        group,
        leaf,
        judging: {
          controllerHeadCache,
          tokens,
          registry: fold.registry,
          stage: 'full',
          mode: 'admit',
          yield: params.yield,
        },
      })
    }
  }
  const candidateRegistry = fold.registry
  if (group.anchor.controller != null) {
    for (const proposal of proposals) {
      if (!isAddProposal(proposal)) continue
      const leaf = packageLeaf(proposal.keyPackage)
      if (leaf.identity == null) throw new LeafBindingError('controller-mismatch')
      const binding = parseMLSCredentialIdentity(leaf.identity).controller
      if (binding == null) throw new LeafBindingError('floating-refused')
      const prefix = await resolveControllerHead({
        controllerID: binding.id,
        head: binding.head,
        controllerHeadCache,
        registry: candidateRegistry,
        resolveControllerChain: group.resolveControllerChain,
        crypto: group.crypto,
        yield: params.yield,
      })
      const recorded = candidateRegistry.controllers.get(normalizeDID(binding.id))?.recordedLog
      if (prefixRelation({ recorded, prefix }) !== 'contained')
        throw new LeafBindingError('controller-mismatch')
    }
  }
  const result = await withJudging({
    tokens,
    context: engineContextFor(group),
    judging: {
      controllerHeadCache,
      registry: group.anchor.controller == null ? undefined : candidateRegistry,
      stage: 'full',
      mode: 'admit',
      yield: params.yield,
    },
    fn: (context) =>
      createEngineCommit({
        context: credentialContext(context, async (item) => {
          const retained = item.previous != null && isUnchangedCredential(item.previous, item.leaf)
          return withJudging({
            tokens,
            context: engineContextFor(group),
            judging: {
              controllerHeadCache,
              registry: group.anchor.controller == null ? undefined : candidateRegistry,
              stage: 'full',
              mode: retained ? 'retain' : 'admit',
              yield: params.yield,
            },
            fn: item.validate,
          })
        }),
        state: commitState,
        proposals,
        extensions,
        ratchetTreeExtension,
        groupInfoExtensions: ratchetTreeExtension
          ? [
              {
                type: CAPABILITY_TOKENS_EXTENSION_TYPE,
                data: encodeCapabilityTokens([
                  ...advanceTokenSet({
                    ...tokens,
                    cited: citedTokenDigests({
                      leaves: treeBindings(candidateTree),
                      ledger: [
                        ...group.ledger,
                        ...inputs.map(({ verified, entryID }) => ({
                          verified,
                          entryID,
                          token: '',
                        })),
                      ],
                    }),
                  }).values(),
                ]),
              },
            ]
          : undefined,
        authenticatedData:
          entryIDs.length > 0
            ? encodeControlEnvelope({ v: 1, entries: entryIDs })
            : new Uint8Array(),
      }),
  })
  await gate.postApply(result.state)
  const next = advanceTokenSet({
    ...tokens,
    cited: citedTokenDigests({
      leaves: treeBindings(treeView(result.state)),
      ledger: [
        ...group.ledger,
        ...inputs.map(({ verified, entryID }) => ({ verified, entryID, token: '' })),
      ],
    }),
  })
  const added = tokenSetOf(addTokens)
  const carriedTokens = [...next]
    .filter(([digest]) => !group.capabilityTokens.has(digest) && !added.has(digest))
    .map(([, token]) => token)
  return { ...result, enacted, carriedTokens, capabilityTokens: [...next.values()] }
}

function entriesAddedByInvite(group: GroupHandle, invite: Invite): Array<string> {
  const entries = INVITE_ENTRIES.get(invite) ?? [...invite.ledgerEntries]
  INVITE_ENTRIES.set(invite, entries)
  const held = group.ledgerTokens
  if (entries.length < held.length || held.some((token, index) => entries[index] !== token)) {
    throw new Error("commitInvite: the invite's ledger does not extend this group's own")
  }
  return entries.slice(held.length)
}

export type CommitLedgerEntriesResult = {
  commitMessage: Uint8Array
  newGroup: GroupHandle
  epoch: bigint
  carriedTokens: Array<string>
}

export type CommitLedgerEntriesParams = YieldOptions & {
  group: GroupHandle
  identity: AuthorityIdentity
  tokens: Array<string>
}

export async function commitLedgerEntries({
  group,
  identity: signer,
  tokens,
  ...options
}: CommitLedgerEntriesParams): Promise<CommitLedgerEntriesResult> {
  const controllerHeadCache = createControllerHeadCache()
  const operationOptions = { ...options, controllerHeadCache }
  return mutexFor(group).run(async () => {
    if (tokens.length === 0) {
      throw new Error('commitLedgerEntries: no ledger entries to commit')
    }
    const result = await commitWithEntries({
      identity: signer,
      controllerHeadCache,
      yield: options.yield,
      group,
      proposals: [],
      enacted: tokens,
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

export type CommitInviteResult = {
  invite: Invite
  commitMessage: Uint8Array
  welcomeMessage: Uint8Array
  newGroup: GroupHandle
  epoch: bigint
  carriedTokens: Array<string>
}

export type CommitInviteParams = YieldOptions & {
  now: Now
  group: GroupHandle
  identity: AuthorityIdentity
  keyPackage: KeyPackageBytes
  invite: Invite
}

export async function commitInvite({
  now,
  group,
  identity: signer,
  keyPackage: keyPackageInput,
  invite,
  ...options
}: CommitInviteParams): Promise<CommitInviteResult> {
  const controllerHeadCache = createControllerHeadCache()
  const operationOptions = { ...options, controllerHeadCache }
  assertKeyPackageCiphersuite(keyPackageInput)
  const keyPackage = packageLeaf(keyPackageInput)
  return mutexFor(group).run(async () => {
    if (invite.groupID !== group.groupID) {
      throw new Error(`commitInvite: invite is for group ${invite.groupID}, not ${group.groupID}`)
    }

    const enacted = entriesAddedByInvite(group, invite)

    const expectedDID = normalizeDID(invite.recipientDID)
    if (group.anchor.controller == null) {
      let grantedTo: string | null = null
      for (const token of enacted) {
        const verified = await verifyLedgerEntry({
          token,
          crypto: group.crypto,
          yield: options.yield,
        })
        if (verified?.entry.type === ROLE_ENTRY_TYPE && verified.entry.groupID === group.groupID) {
          grantedTo = verified.entry.subject
        }
      }
      if (grantedTo == null) {
        throw new Error(
          `commitInvite: the invite enacts no ${ROLE_ENTRY_TYPE} entry for this group`,
        )
      }
      if (normalizeDID(grantedTo) !== expectedDID) {
        throw new InviteRecipientMismatchError({
          groupID: group.groupID,
          expectedDID,
          actualDID: normalizeDID(grantedTo),
        })
      }
    }

    const identity = keyPackage.identity
    if (identity == null) {
      throw new Error(
        'commitInvite: the key package carries a non-basic credential, which names no DID to bind',
      )
    }
    const recipientID = parseMLSCredentialIdentity(identity).id
    if (recipientID === '') throw new Error('commitInvite: the recipient credential names no DID')
    const actualDID = normalizeDID(recipientID)
    if (actualDID !== expectedDID) {
      throw new InviteRecipientMismatchError({
        groupID: group.groupID,
        expectedDID,
        actualDID,
      })
    }

    const addProposal = engineAddProposal(keyPackageInput)
    const stale =
      group.anchor.controller == null
        ? undefined
        : staleLeafIndex(stateLeafTree(engineStateFor(group)), keyPackage)
    const result = await commitWithEntries({
      identity: signer,
      controllerHeadCache,
      yield: options.yield,
      now,
      group,
      proposals: stale == null ? [addProposal] : [removeProposal(stale), addProposal],
      enacted,
      ratchetTreeExtension: true,
    })

    const newGroup = await deriveGroup({
      group,
      state: result.state,
      options: operationOptions,
      capabilityTokens: result.capabilityTokens,
    })

    if (result.welcome == null) {
      throw new Error('commitInvite: expected a Welcome message for the add proposal')
    }
    await newGroup.applyLedgerEntries(result.enacted, operationOptions)
    const commitMessage = result.commit
    const welcomeMessage = result.welcome
    invite.ledgerEntries = newGroup.ledgerTokens
    return {
      carriedTokens: result.carriedTokens,
      invite,
      commitMessage,
      welcomeMessage,
      newGroup,
      epoch: newGroup.epoch,
    }
  })
}

export type CommitHubHandoverParams = YieldOptions & {
  group: GroupHandle
  identity: AuthorityIdentity
  handover: SignedHubStatement
}

export async function commitHubHandover({
  group,
  identity: signer,
  handover,
  ...options
}: CommitHubHandoverParams): Promise<CommitLedgerEntriesResult> {
  const operationOptions = { ...options, controllerHeadCache: createControllerHeadCache() }
  return mutexFor(group).run(async () => {
    const result = await commitWithEntries({
      identity: signer,
      ...operationOptions,
      group,
      proposals: [],
      enacted: [],
      hubHandover: handover,
    })
    const newGroup = await deriveGroup({
      group,
      state: result.state,
      capabilityTokens: result.capabilityTokens,
      options: operationOptions,
    })
    await newGroup.applyLedgerEntries(result.enacted, operationOptions)
    return {
      commitMessage: result.commit,
      newGroup,
      epoch: newGroup.epoch,
      carriedTokens: result.carriedTokens,
    }
  })
}
