import { RequestError } from '@enkaku/client'
import { normalizeDID } from '@kokuin/token'
import {
  decodeHubStatement,
  deriveNodeID,
  digestSignedHubStatement,
  encodeSignedHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import {
  type ChainNodeStatus,
  getHubErrorReason,
  HeadMismatchError,
  hubRetryKind,
} from '@kumiai/hub-protocol'
import type { LogHub } from '@kumiai/hub-tunnel'
import { fromB64U, toB64U } from '@sozai/codec'
import { getErrorDetails } from '@sozai/error'

import type {
  AdoptionObligations,
  AdoptionRecord,
  AdoptionResult,
  AdoptionTrigger,
} from './adoption-types.js'
import { CONTROLLER_KEY_ALGORITHM } from './adoption-types.js'
import {
  protocol,
  requestedNodes,
  sameKey,
  validateInfo,
  validateLocal,
  validateRecord,
} from './adoption-validation.js'
import type { CommitJournal, CommitJournalOutcome, JournalEntry, PendingCommit } from './commit.js'
import type { GroupMLS } from './crypto.js'
import { HubActivationError } from './errors.js'
import type { HubGroupIdentity } from './hub-activation.js'
import type { HubProofManager } from './hub-proof.js'
import {
  isInvalidHubReply,
  isPlainError,
  isReplyAuthenticationFailure,
} from './unanswered-lookup.js'

export type LostOutcome = Extract<CommitJournalOutcome, 'lost' | 'refused'>

const unsettledStatus = (cause: string) =>
  new HubActivationError({ phase: 'proof', cause, isTemporary: true })

export type AnchoredCommitLane = {
  prepare(params: {
    pending: PendingCommit
    publishID: string
    builtEpoch: number
  }): Promise<Pick<JournalEntry, 'expectedHead' | 'transition'>>
  adopted(): Promise<void>
  rejectHead(params: {
    entry: JournalEntry
    pending?: PendingCommit
    outcome?: LostOutcome
  }): Promise<void>
  replayState(entry: JournalEntry): Promise<'open' | 'settled'>
  replayRefusal(params: {
    entry: JournalEntry
    error: unknown
  }): Promise<'same' | 'refresh' | 'lost' | 'blocked'>
}
export type AnchoredCommitLaneParams = {
  identity: HubGroupIdentity
  localDID: string
  hub: LogHub
  mls: GroupMLS
  journal: CommitJournal
  obligations: AdoptionObligations
  proofs: HubProofManager
  checkInLane: (params: { trigger: AdoptionTrigger }) => Promise<AdoptionResult>
  installedStatus: () => Promise<ChainNodeStatus>
  prepareAfterAdvance: () => Promise<void>
  signal: AbortSignal
  onLost?: (entry: JournalEntry, outcome: LostOutcome) => void
}
export function createAnchoredCommitLane(params: AnchoredCommitLaneParams): AnchoredCommitLane {
  const identity = structuredClone(params.identity)
  const localDID = normalizeDID(params.localDID)
  const context = async () => {
    params.signal.throwIfAborted()
    const chain = params.hub.chain
    if (chain == null || !chain.audience) protocol('Missing authenticated chain capability')
    const audience = normalizeDID(chain.audience)
    const check = () => {
      params.signal.throwIfAborted()
      if (params.hub.chain !== chain || normalizeDID(chain.audience) !== audience)
        protocol('Commit chain context changed')
    }
    await params.hub.connectionGate?.ready()
    check()
    return { chain, audience, check }
  }
  const rejectHead: AnchoredCommitLane['rejectHead'] = async ({
    entry,
    pending,
    outcome = 'lost',
  }) => {
    const { check } = await context()
    await params.journal.clear({ publishID: entry.publishID, outcome })
    params.onLost?.(entry, outcome)
    check()
    pending?.onDiscarded()
    check()
    await params.checkInLane({ trigger: 'hostRequest' })
    check()
  }
  return {
    async prepare({ pending, publishID, builtEpoch }) {
      const { chain, audience, check } = await context()
      if (
        pending.signRotation == null ||
        pending.hubWitness == null ||
        typeof pending.hubWitness.needsController !== 'boolean'
      )
        protocol('Missing anchored signer or witness metadata')
      const result = await params.checkInLane({ trigger: 'hostRequest' })
      check()
      if (result.state !== 'ready') protocol('Adoption is not ready for publication')
      const epoch = await params.mls.readEpoch()
      check()
      if (epoch !== builtEpoch)
        throw new HeadMismatchError('Installed epoch advanced while preparing the commit')
      const status = await params.installedStatus()
      check()
      if (status.state !== 'live') protocol('Installed node is not live')
      const position = await params.proofs.position()
      check()
      if (
        position.chainID !== identity.chainID ||
        position.audience !== audience ||
        position.nodeID !== status.nodeID ||
        position.epoch !== epoch
      )
        protocol('Installed commit position differs')
      const info = structuredClone(
        await chain.info({ chainID: identity.chainID, nodes: [position.nodeID] }),
      )
      check()
      validateInfo(info, identity.anchor.genesisKey)
      const parent = requestedNodes(info, [position.nodeID]).get(position.nodeID)
      if (parent?.state !== 'live') protocol('Rotation parent is not live')
      const local = structuredClone(await params.mls.hubController())
      check()
      validateLocal(local)
      if (
        local == null
          ? info.controllerKey !== null
          : info.controllerKey == null ||
            local.history.length !== local.index + 1 ||
            !sameKey(local.key, local.history[local.index]) ||
            info.controllerIndex > local.index ||
            !sameKey(info.controllerKey, local.history[info.controllerIndex])
      )
        protocol('Rotation parent controller differs')
      const transcript = {
        chainID: fromB64U(identity.chainID),
        committerDID: localDID,
        commitTopic: identity.commitTopicID,
        expectedHead: parent.head,
        publishID,
      }
      const signed = structuredClone(await pending.signRotation(structuredClone(transcript)))
      check()
      const rotation = decodeHubStatement(signed.signed.statement)
      if (
        rotation.kind !== 'rotation' ||
        !sameKey(rotation.chainID, transcript.chainID) ||
        !sameKey(rotation.parent, signed.parent) ||
        toB64U(rotation.parent) !== position.nodeID ||
        rotation.epoch !== epoch + 1 ||
        signed.epoch !== rotation.epoch ||
        !sameKey(rotation.childKey, signed.childKey) ||
        !sameKey(
          deriveNodeID({ chainID: transcript.chainID, publicKey: signed.childKey }),
          signed.child,
        ) ||
        sameKey(signed.parent, signed.child) ||
        rotation.committerDID !== localDID ||
        rotation.commitTopic !== transcript.commitTopic ||
        rotation.expectedHead !== parent.head ||
        rotation.publishID !== publishID ||
        !sameKey(
          rotation.handover,
          signed.handover == null ? null : digestSignedHubStatement(signed.handover),
        )
      )
        protocol('Signed rotation differs from commit transcript')
      let handover: AdoptionRecord['handover'] = null
      if (signed.handover != null) {
        if (local == null) protocol('Handover without parent controller')
        const statement = verifyHubStatement({
          signed: signed.handover,
          publicKey: local.key,
          kind: 'controllerHandover',
        })
        if (
          !sameKey(statement.chainID, transcript.chainID) ||
          statement.epoch !== epoch ||
          statement.index !== local.index + 1
        )
          protocol('Signed handover differs from rotation')
        handover = {
          index: statement.index,
          successorKey: { alg: CONTROLLER_KEY_ALGORITHM, bytes: statement.controllerKey },
        }
      }
      if (handover != null && !pending.hubWitness.needsController)
        protocol('Handover requires adoption duty')
      if (pending.hubWitness.needsController) {
        const record: AdoptionRecord = {
          publishID,
          audience,
          parentNodeID: position.nodeID,
          childNodeID: toB64U(signed.child),
          parentEpoch: epoch,
          signerKey: local == null ? null : { alg: CONTROLLER_KEY_ALGORITHM, bytes: local.key },
          signerIndex: local?.index ?? 0,
          handover,
        }
        validateRecord(record)
        await params.obligations.put(record)
        check()
      }
      return {
        expectedHead: parent.head,
        transition: {
          rotation: encodeSignedHubStatement(signed.signed),
          handover: signed.handover == null ? null : encodeSignedHubStatement(signed.handover),
          delegation: null,
        },
      }
    },
    async adopted() {
      const { check } = await context()
      const roster = await params.mls.rosterEntries()
      check()
      if (!roster.some((entry) => normalizeDID(entry.did) === localDID)) return
      await params.proofs.proveInstalled()
      check()
      await params.installedStatus()
      check()
      await params.prepareAfterAdvance()
      check()
    },
    rejectHead,
    async replayState(entry) {
      const { check } = await context()
      const readStatus = async () => {
        const status = await params.installedStatus()
        check()
        if (status.state === null) throw unsettledStatus('Installed node is unknown')
        return status
      }
      let status = await readStatus()
      if (status.state === 'live' && status.head == null) {
        await params.proofs.proveInstalled()
        check()
        status = await readStatus()
        if (status.state === 'live' && status.head == null && entry.expectedHead != null)
          throw unsettledStatus('Installed node head is unknown')
      }
      return status.state === 'live' && status.head === entry.expectedHead ? 'open' : 'settled'
    },
    async replayRefusal({ entry, error }) {
      const { check } = await context()
      const reason = getHubErrorReason(error)
      if (reason === 'SUPERSEDED' || reason === 'HEAD_MISMATCH') {
        await rejectHead({ entry })
        check()
        return 'lost'
      }
      const kind = reason == null ? null : hubRetryKind(reason)
      if (kind === 'same') return 'same'
      if (kind === 'refresh' || kind === 'conditional') return 'refresh'
      if (reason !== null) return 'blocked'
      if (error instanceof RequestError) return 'same'
      if (isReplyAuthenticationFailure(error)) return 'blocked'
      if (isInvalidHubReply(error) || getErrorDetails(error)?.namespace === 'EK') return 'same'
      return isPlainError(error) ? 'same' : 'blocked'
    },
  }
}
