import { type MultiKeyIdentity, normalizeDID } from '@kokuin/token'
import {
  advanceTokenSet,
  assertRecoveryBinding,
  assertRetainsKnownEffects,
  type ControllerBinding,
  ControllerHeadUnavailableError,
  confirmationKey,
  confirmationTag,
  type DeviceRegistry,
  type GroupHandle,
  isGroupCreator,
  joinGroupExternal,
  LeafBindingError,
  LeafLapsedError,
  parseMLSCredentialIdentity,
  RemovedMemberError,
  RevokeProofError,
  recoverySignerEligible,
  type TreeView,
  tokenSetOf,
} from '@kumiai/mls'
import type {
  OpenedRecoveryVerdict,
  PendingRecovery,
  PendingRecoveryConfirmationKeyParams,
} from '@kumiai/rpc'
import type { Now } from '@sozai/runtime'

export type RecoveryBindingRequest = {
  groupID: string
  controllerID: string
  current: ControllerBinding
}

export type RecoveryBindingResult = { binding: ControllerBinding; capabilityTokens: Array<string> }

export type RecoveryBinding = (
  request: RecoveryBindingRequest,
) => Promise<RecoveryBindingResult | null>

export type RecoveryReply = { groupInfo: Uint8Array; ledger: Array<string>; signer: string }

export type VerdictJudgeParams = {
  now: Now
  group: GroupHandle
  sourceTree: TreeView
  known: DeviceRegistry
  requestID: string
  trustedResponders: Array<string> | null
}

export async function readTrustedResponders(group: GroupHandle): Promise<Array<string> | null> {
  const { anchor, roster } = group
  if (anchor.creatorManaged !== true) return null
  const members = group.listMembers().map(({ id }) => normalizeDID(id))
  const admins = members.filter((did) => roster.roles.get(did) === 'admin')
  const hasManager = admins.some((did) => !isGroupCreator(anchor, did))
  return hasManager || !(await group.isLedgerComplete()) ? admins : members
}

type BoundRecoveryCommit = { position: string; commitDigest: string; tag?: string }

export type RecoveryCandidate = PendingRecovery & {
  group: GroupHandle
  sourceTree: TreeView
  groupInfo: Uint8Array
  knownRegistry: DeviceRegistry
  replyLedger: Array<string>
  signer: string
}

export type CreateRecoveryBindingStateParams = {
  identity: MultiKeyIdentity
  host: RecoveryBinding | undefined
  now: Now
}

export function createRecoveryBindingState({
  identity,
  host,
  now,
}: CreateRecoveryBindingStateParams) {
  let binding: RecoveryBindingResult | undefined
  let asked = false
  let prepared = false
  const unusable = new Set<string>()
  const bindingID = (value: ControllerBinding): string =>
    JSON.stringify([
      value.id,
      value.head,
      value.capabilityDigest,
      value.holderGrantDigest,
      value.member,
      value.iat,
    ])
  function markBindingUnusable(id?: string): void {
    if (id == null) return
    unusable.delete(id)
    unusable.add(id)
    while (unusable.size > 16) {
      const oldest = unusable.values().next().value
      if (oldest != null) unusable.delete(oldest)
    }
  }

  function citations(value: ControllerBinding): Set<string> {
    return new Set(
      [value.capabilityDigest, value.holderGrantDigest].filter(
        (digest): digest is string => digest != null,
      ),
    )
  }
  async function usable(group: GroupHandle, candidate: RecoveryBindingResult): Promise<boolean> {
    if (unusable.has(bindingID(candidate.binding))) return false
    try {
      advanceTokenSet({
        held: new Map(),
        carried: tokenSetOf(candidate.capabilityTokens),
        cited: citations(candidate.binding),
      })
      await assertRecoveryBinding({
        now,
        group,
        identity,
        controller: candidate.binding,
        capabilityTokens: candidate.capabilityTokens,
      })
      return true
    } catch (error) {
      if (error instanceof ControllerHeadUnavailableError) throw error
      return false
    }
  }
  function current(group: GroupHandle): ControllerBinding | undefined {
    const leaf = group.bindingOfDID(identity.id)
    return leaf?.controller == null || leaf.head == null
      ? undefined
      : {
          id: leaf.controller,
          head: leaf.head,
          ...(leaf.member == null
            ? { capabilityDigest: leaf.capabilityDigest }
            : { member: leaf.member, iat: leaf.iat }),
          ...(leaf.holderGrantDigest == null ? {} : { holderGrantDigest: leaf.holderGrantDigest }),
        }
  }
  function held(group: GroupHandle): RecoveryBindingResult | undefined {
    const binding = current(group)
    if (binding == null) return undefined
    const tokens = advanceTokenSet({
      held: group.capabilityTokens,
      carried: new Map(),
      cited: citations(binding),
    })
    return { binding, capabilityTokens: [...tokens.values()] }
  }
  async function request(group: GroupHandle): Promise<RecoveryBindingResult | undefined> {
    if (asked) return undefined
    asked = true
    const held = current(group)
    if (host == null || held == null || group.anchor.controller == null) return undefined
    return (
      (await host({
        groupID: group.groupID,
        controllerID: group.anchor.controller,
        current: held,
      })) ?? undefined
    )
  }
  return {
    async prepare(group: GroupHandle): Promise<'ready' | 'renewal-required'> {
      asked = false
      prepared = true
      binding = held(group)
      if (group.anchor.controller == null) return 'ready'
      if (binding != null && (await usable(group, binding))) return 'ready'
      binding = await request(group)
      return binding != null && (await usable(group, binding)) ? 'ready' : 'renewal-required'
    },
    async join(group: GroupHandle, reply: RecoveryReply) {
      const trustedResponders = await readTrustedResponders(group)
      if (trustedResponders?.includes(normalizeDID(reply.signer)) === false) return null
      if (!prepared) {
        prepared = true
        binding = held(group)
      }
      let signerEligible = group.anchor.controller == null
      let candidateSource: GroupHandle | undefined
      const build = (candidate?: RecoveryBindingResult) => {
        const controller = candidate?.binding
        signerEligible = group.anchor.controller == null
        return joinGroupExternal({
          now,
          identity,
          groupInfo: reply.groupInfo,
          credential: group.credential,
          resync: true,
          controller,
          beforeBinding: async ({ pending, source }) => {
            for (const did of group.removedDIDs) {
              if (!source.removedDIDs.has(did))
                throw new Error('The recovery reply lacks a known removal')
            }
            if (group.anchor.controller == null) return
            await assertRetainsKnownEffects({
              controller: group.anchor.controller,
              known: group.registry,
              candidate: source.registry,
              resolveControllerChain: group.resolveControllerChain,
              crypto: group.crypto,
            })
            if (
              !(await recoverySignerEligible({
                group: pending,
                registry: source.registry,
                signer: reply.signer,
                now,
              }))
            )
              throw new Error('Ineligible recovery attestation signer')
            signerEligible = true
            candidateSource = source
            if (candidate == null || !(await usable(source, candidate)))
              throw new LeafBindingError('floating-refused')
          },
          options: {
            capabilityTokens: candidate?.capabilityTokens ?? [],
            resolveControllerChain: group.resolveControllerChain,
            crypto: group.crypto,
            commitPolicy: group.commitPolicy,
            resolveLedgerEntries: group.resolveLedgerEntries,
            onLedgerEntries: group.onLedgerEntries,
          },
          ...(group.anchor.controller == null && group.anchor.creatorManaged !== true
            ? {}
            : { ledgerEntries: reply.ledger }),
        })
      }
      const candidate = async (binding?: RecoveryBindingResult) => {
        const result = await build(binding)
        const carried = current(result.group)
        const id = carried == null ? undefined : bindingID(carried)
        return { ...result, trustedResponders, markBindingUnusable: () => markBindingUnusable(id) }
      }
      try {
        return await candidate(binding)
      } catch (error) {
        if (error instanceof ControllerHeadUnavailableError || error instanceof RemovedMemberError)
          throw error
        if (
          !signerEligible ||
          group.anchor.controller == null ||
          !(
            error instanceof LeafBindingError ||
            error instanceof LeafLapsedError ||
            error instanceof RevokeProofError
          )
        )
          return null
        binding = await request(group)
        if (binding == null || candidateSource == null || !(await usable(candidateSource, binding)))
          return { renewalRequired: true } as const
        try {
          return await candidate(binding)
        } catch (replacementError) {
          if (replacementError instanceof ControllerHeadUnavailableError) throw replacementError
          if (!signerEligible) return null
          return replacementError instanceof LeafBindingError ||
            replacementError instanceof LeafLapsedError ||
            replacementError instanceof RevokeProofError
            ? ({ renewalRequired: true } as const)
            : null
        }
      }
    },
  }
}

export function createVerdictJudge(params: VerdictJudgeParams) {
  const { group, sourceTree, known, requestID, now, trustedResponders } = params
  let tuple: BoundRecoveryCommit | undefined
  return {
    async confirmationKey({ position, commitDigest }: PendingRecoveryConfirmationKeyParams) {
      if (tuple != null && (tuple.position !== position || tuple.commitDigest !== commitDigest))
        throw new Error('Pending recovery already bound to another commit')
      tuple ??= { position, commitDigest }
      const key = await confirmationKey({ group, position, commitDigest })
      tuple.tag = confirmationTag({ key, requestID })
      return key
    },
    async judgeVerdict(opened: OpenedRecoveryVerdict): Promise<'authoritative' | 'advisory'> {
      const { signer, verdict } = opened
      if (
        normalizeDID(signer) === normalizeDID(group.credential.id) ||
        tuple == null ||
        verdict.groupID !== group.groupID ||
        verdict.requestID !== requestID ||
        verdict.position !== tuple.position ||
        verdict.commitDigest !== tuple.commitDigest
      )
        return 'advisory'
      if (
        verdict.verdict === 'confirmed' &&
        (verdict.epoch !== Number(group.epoch) || verdict.tag !== tuple.tag)
      )
        return 'advisory'
      if (group.anchor.controller != null)
        return (await recoverySignerEligible({
          group,
          registry: known,
          signer,
          now,
        }))
          ? 'authoritative'
          : 'advisory'
      if (verdict.verdict === 'confirmed')
        return trustedResponders?.includes(normalizeDID(signer)) === false
          ? 'advisory'
          : 'authoritative'
      for (const leaf of sourceTree.leaves()) {
        try {
          if (normalizeDID(parseMLSCredentialIdentity(leaf.identity).id) === normalizeDID(signer))
            return 'authoritative'
        } catch {}
      }
      return 'advisory'
    },
  }
}
