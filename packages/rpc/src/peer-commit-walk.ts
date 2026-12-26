import type { ProtocolDefinition } from '@enkaku/protocol'
import { normalizeDID } from '@kokuin/token'
import { toB64U } from '@sozai/codec'

import type { AppLane } from './app-lane.js'
import {
  type AppliedCommit,
  classifyCommit,
  digestAppliedCommit,
  UNKNOWN_FRAME_VERSION,
} from './classify.js'
import {
  type CommitFrame,
  decodeCommitFrame,
  isUnsupportedCommitFrameVersion,
} from './commit-frame.js'
import { type GroupMLS, isMissingLedgerEntries, type ProcessCommitResult } from './crypto.js'
import { asLogPosition, assertForwardPage, type LogPosition } from './cursor.js'
import {
  type DecodedHandshakeFrame,
  decodeHandshakeFrame,
  HANDSHAKE_KIND,
  HANDSHAKE_VERSION,
} from './handshake.js'
import type { HubMux } from './hub-mux.js'
import { openCommitCompanion } from './ledger-entries.js'
import { checkedFetchResult } from './log-delivery.js'
import type { AnchorRotation } from './peer-anchor-rotation.js'
import type { CommitCursorStore } from './peer-commit-cursor.js'
import type { CommitLane } from './peer-commit-lane.js'
import type { EpochRuntime } from './peer-epoch.js'
import type { PeerLane } from './peer-lane.js'
import type { PeerRendezvous } from './peer-rendezvous.js'
import type { PeerState } from './peer-state.js'
import type { GroupPeerParams } from './peer-types.js'

const COMMIT_FETCH_LIMIT = 100

export type CommitWalkHost = Pick<
  GroupPeerParams<Record<string, ProtocolDefinition>>,
  'crypto' | 'mls'
>

export type CommitWalkParams = {
  state: PeerState
  host: CommitWalkHost
  mux: HubMux
  lane: PeerLane
  appLane: AppLane
  commitCursor: CommitCursorStore
  handshakes: PeerRendezvous
  anchorRotation: AnchorRotation
  epochRuntime: EpochRuntime
  appliedByEpoch: Map<number, AppliedCommit & { confirmationEpoch?: number }>
  abandoned: Map<string, Uint8Array>
  acceptRefused: CommitLane['acceptRefused']
  localDID: string
  isLogClosed: () => boolean
  rebuildEpoch: () => Promise<void>
  owePass: () => void
}

export type CommitWalkResult = { advanced: boolean; atHead: boolean }

const STOPPED: CommitWalkResult = { advanced: false, atHead: false }

export type CommitWalk = {
  pullCommits: () => Promise<boolean>
  reconcileToHead: () => Promise<boolean>
  reconcileCommits: () => Promise<void>
}

export function createCommitWalk(params: CommitWalkParams): CommitWalk {
  const {
    state,
    mux,
    lane,
    appLane,
    commitCursor,
    handshakes,
    anchorRotation,
    epochRuntime,
    appliedByEpoch,
    abandoned,
    acceptRefused,
    localDID,
    isLogClosed,
    rebuildEpoch,
    owePass,
  } = params
  const { crypto, mls } = params.host

  const walkCommits = async (port: GroupMLS, topicID: string): Promise<CommitWalkResult> => {
    if (state.anchorRecoveryPending) return STOPPED
    let advancedEpoch = false
    const started = state.logDelivery?.beginWalk() ?? 0
    let covered = true
    let highestHead: LogPosition | null = null
    const takeHead = (head: string | null): CommitWalkResult => {
      state.commitLogHead = head == null ? null : asLogPosition(head)
      const reached =
        highestHead == null || (state.reconciledHead != null && highestHead <= state.reconciledHead)
      if (reached && covered && !state.stranded && state.floor.covered) {
        if (!advancedEpoch) state.floor = { ...state.floor, position: state.reconciledHead }
        state.logDelivery?.certify(state.floor.epoch, started)
      }
      return {
        advanced: advancedEpoch,
        atHead: reached && state.commitLogHead === state.reconciledHead,
      }
    }
    while (true) {
      if (state.disposed) return STOPPED
      if (isLogClosed()) return { advanced: advancedEpoch, atHead: false }
      const pageAfter = state.reconciledHead
      const result = checkedFetchResult(
        await mux.fetchTopic({
          topicID,
          ...(state.reconciledHead != null ? { after: state.reconciledHead } : {}),
          limit: COMMIT_FETCH_LIMIT,
        }),
      )
      if (state.disposed) return STOPPED
      if (result.head != null) {
        const head = asLogPosition(result.head)
        if (highestHead == null || head > highestHead) highestHead = head
      }
      const gap =
        result.gap ||
        (result.messages.length === 0 &&
          result.head != null &&
          pageAfter != null &&
          result.head > pageAfter)
      if (pageAfter == null && result.gap) {
        covered = false
        state.commitsUnproven = true
        state.floor = { ...state.floor, covered: false }
      } else if (pageAfter != null && gap) {
        state.floor = { ...state.floor, covered: false }
        state.stranded = true
        state.healRequested = true
        await commitCursor.persistStrand()
        lane.observeStrand({
          position: pageAfter,
          commitDigest: null,
          localEpoch: await port.readEpoch(),
          claimedEpoch: null,
          kind: 'retention-gap',
          confidence: 'claimed',
        })
        return { advanced: advancedEpoch, atHead: false }
      }
      if (result.messages.length === COMMIT_FETCH_LIMIT) {
        assertForwardPage(pageAfter, result.messages)
      }
      if (result.messages.length === 0) {
        return takeHead(result.head)
      }
      for (const message of result.messages) {
        const position = asLogPosition(message.sequenceID)
        let frame: DecodedHandshakeFrame
        try {
          frame = decodeHandshakeFrame(message.payload)
        } catch {
          await commitCursor.saveCommitCursor(position)
          continue
        }
        if (frame.version !== HANDSHAKE_VERSION) {
          const localEpoch = await port.readEpoch()
          if (state.disposed) return STOPPED
          const unreadable = classifyCommit({
            header: UNKNOWN_FRAME_VERSION,
            sequenceID: position,
            commitDigest: null,
            state: { localDID, epoch: localEpoch, appliedByEpoch },
          })
          if (unreadable.row === 'ahead') state.stranded = true
          await commitCursor.saveCommitCursor(position)
          if (unreadable.row === 'ahead') {
            state.healRequested = true
            lane.observeStrand({
              position,
              commitDigest: null,
              localEpoch,
              claimedEpoch: null,
              kind: 'unknown-version',
              confidence: 'claimed',
            })
          }
          continue
        }
        if (frame.kind !== HANDSHAKE_KIND.commit) {
          await commitCursor.saveCommitCursor(position)
          continue
        }
        let commitFrame: CommitFrame
        try {
          commitFrame = decodeCommitFrame(frame.payload)
        } catch (error) {
          if (isUnsupportedCommitFrameVersion(error)) {
            const localEpoch = await port.readEpoch()
            if (state.disposed) return STOPPED
            const unreadable = classifyCommit({
              header: UNKNOWN_FRAME_VERSION,
              sequenceID: position,
              commitDigest: null,
              state: { localDID, epoch: localEpoch, appliedByEpoch },
            })
            if (unreadable.row === 'ahead') state.stranded = true
            await commitCursor.saveCommitCursor(position)
            if (unreadable.row === 'ahead') {
              state.healRequested = true
              lane.observeStrand({
                position,
                commitDigest: null,
                localEpoch,
                claimedEpoch: null,
                kind: 'unknown-version',
                confidence: 'claimed',
              })
            }
            continue
          }
          await commitCursor.saveCommitCursor(position)
          continue
        }

        const commitDigest = digestAppliedCommit(commitFrame.commit)
        const companion = openCommitCompanion({
          sealedEntries: commitFrame.sealedEntries,
          openEntries: crypto.openEntries,
        })
        const openRecord = state.pendingRecovery?.record ?? state.openRecoveryRecord
        if (
          openRecord != null &&
          !openRecord.abandoned &&
          toB64U(openRecord.identity) === commitDigest &&
          (openRecord.attempt.expectedHead == null || position > openRecord.attempt.expectedHead)
        )
          return { advanced: advancedEpoch, atHead: false }
        let localEpoch = await port.readEpoch()
        if (state.disposed) return STOPPED
        while (true) {
          const readHeader = await port.readCommitHeader(commitFrame.commit)
          if (state.disposed) return STOPPED
          const header =
            readHeader?.committerDID != null
              ? { ...readHeader, committerDID: normalizeDID(readHeader.committerDID) }
              : readHeader
          const disposition = classifyCommit({
            header,
            sequenceID: position,
            commitDigest,
            state: { localDID, epoch: localEpoch, appliedByEpoch },
          })

          const abandonedIdentity = abandoned.get(position)
          const abandonedOwnCommit =
            abandonedIdentity != null && toB64U(abandonedIdentity) === commitDigest
          const committerDID = header?.committerDID ?? (abandonedOwnCommit ? localDID : undefined)
          if (
            committerDID === localDID &&
            header != null &&
            header.epoch >= localEpoch &&
            abandonedOwnCommit
          ) {
            const advanceStrand = !state.stranded
            state.stranded = true
            state.healRequested = true
            await commitCursor.saveCommitCursor(position, advanceStrand)
            break
          }
          const refused =
            disposition.row === 'own-unmerged'
              ? await acceptRefused({
                  commit: commitFrame.commit,
                  sequenceID: position,
                  transition: message.transition,
                })
              : null
          if (state.disposed) return STOPPED
          if (disposition.row === 'own-unmerged' && refused == null) {
            state.healRequested = true
            state.stranded = true
            await commitCursor.persistStrand()
            lane.observeStrand({
              position,
              commitDigest,
              localEpoch,
              claimedEpoch: header?.epoch ?? null,
              kind: 'own-unmerged',
              confidence: 'authenticated',
            })
            return { advanced: advancedEpoch, atHead: false }
          }
          if (disposition.row === 'ahead') {
            state.stranded = true
            await commitCursor.saveCommitCursor(position)
            state.healRequested = true
            lane.observeStrand({
              position,
              commitDigest,
              localEpoch,
              claimedEpoch: header?.epoch ?? null,
              kind: 'ahead',
              confidence: 'claimed',
            })
            break
          }
          if (disposition.row === 'history') {
            await commitCursor.saveCommitCursor(position)
            break
          }
          if (disposition.row === 'fork') {
            if (header?.external && disposition.branch !== 'losing' && !state.stranded)
              handshakes.recordCommitOutcome(position, { commitDigest, kind: 'superseded' })
            if (disposition.branch === 'losing') state.stranded = true
            await commitCursor.saveCommitCursor(position)
            if (disposition.branch === 'losing') {
              state.healRequested = true
              lane.observeStrand({
                position,
                commitDigest,
                localEpoch,
                claimedEpoch: header?.epoch ?? null,
                kind: 'fork-losing',
                confidence: 'observed',
              })
            }
            break
          }
          if (disposition.row === 'poison') {
            await commitCursor.saveCommitCursor(position)
            break
          }

          if (state.disposed) return STOPPED
          const framedEpoch = localEpoch
          const anchorEpochBefore = state.anchor.epoch
          let confirmationEpoch: number | undefined
          let applied: ProcessCommitResult
          try {
            applied = await anchorRotation.advanceHandle({
              port,
              ratchet: async () => {
                if (state.disposed) {
                  return { advanced: false, epochBefore: framedEpoch, epochAfter: framedEpoch }
                }
                if (refused != null) return refused.install()
                const result = await port.processCommit({
                  commit: commitFrame.commit,
                  ...(message.transition != null
                    ? { transition: { ...message.transition, topicID: message.topicID } }
                    : {}),
                  context: {
                    senderDID: message.senderDID,
                    ...companion.resolvers,
                  },
                })
                if (!result.advanced && companion.isMalformed()) state.commitsUnproven = true
                if (header?.external && result.advanced && !state.stranded) {
                  const derived = await port.confirmationKey({ position, commitDigest })
                  handshakes.recordCommitOutcome(position, {
                    kind: 'applied',
                    commitDigest,
                    ...derived,
                  })
                  confirmationEpoch = result.epochAfter
                }
                return result
              },
              identity: {
                epochAfter: (header?.epoch ?? framedEpoch) + 1,
                forced: header?.external === true,
                advance: commitDigest,
              },
              floorPosition: position,
            })
          } catch (error) {
            if (state.disposed) return STOPPED
            if (!isMissingLedgerEntries(error)) {
              throw error
            }
            if ((await port.readEpoch()) !== framedEpoch) {
              await anchorRotation.resolveAnchorRotation({ port })
              throw error
            }
            await anchorRotation.resolveAnchorRotation({ port, knownUnlanded: true })
            state.commitsUnproven = true
            await commitCursor.saveCommitCursor(position)
            break
          }
          if (state.disposed) return STOPPED
          if (!applied.advanced && applied.epochBefore !== framedEpoch) {
            advancedEpoch = true
            localEpoch = applied.epochBefore
            continue
          }
          if (applied.advanced) {
            advancedEpoch = true
            appliedByEpoch.set(framedEpoch, {
              sequenceID: position,
              digest: commitDigest,
              ...(confirmationEpoch == null ? {} : { confirmationEpoch }),
            })
            await refused?.settle()
            if (header?.external) state.logDelivery?.rejoined(anchorEpochBefore)
          }
          if (header?.external && !applied.advanced && !state.stranded)
            handshakes.recordCommitOutcome(position, {
              kind: 'refused',
              commitDigest,
              reason: applied.refusal ?? 'invalid',
            })
          await commitCursor.saveCommitCursor(position)
          break
        }
        if (isLogClosed()) return { advanced: advancedEpoch, atHead: false }
      }
      if (result.messages.at(-1)?.sequenceID === result.head) {
        return takeHead(result.head)
      }
      assertForwardPage(pageAfter, result.messages)
    }
  }

  const walkAndDeliver = async (): Promise<CommitWalkResult> => {
    if (state.disposed || isLogClosed()) return STOPPED
    if (!state.journalReplayed) {
      throw new Error(
        'pullCommits: the journal must be replayed first in every lane operation, or a peer that crashed on its own commit heals from it instead of adopting it',
      )
    }
    if (mls == null || state.commitTopicID == null) return STOPPED
    if (!(await mls.isLedgerComplete())) {
      owePass()
      return STOPPED
    }
    const epochBefore = await mls.readEpoch()
    if (state.disposed) return STOPPED
    const anchorBefore = state.anchor
    try {
      const { advanced, atHead } =
        state.walker == null
          ? await walkCommits(mls, state.commitTopicID)
          : { advanced: await state.walker.walk(), atHead: false }
      if (advanced || state.walker?.isStranded())
        await state.lifecycle?.checkInLane({ trigger: 'adoptedRotation' })
      if (state.disposed) return STOPPED
      if (isLogClosed()) return { advanced, atHead }
      await appLane.deliver({ onlyOpen: true })
      if (state.disposed) return STOPPED
      return { advanced, atHead }
    } catch (error) {
      if (state.disposed) return STOPPED
      if (epochRuntime.hasInboxLane()) {
        const epochAfter = await mls.readEpoch()
        if (state.disposed) return STOPPED
        if (epochAfter !== epochBefore || state.anchor !== anchorBefore) {
          try {
            await rebuildEpoch()
          } catch {}
        }
      }
      if (state.disposed) return STOPPED
      throw error
    }
  }

  const orOwePass = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work()
    } catch (error) {
      owePass()
      throw error
    }
  }

  const pullCommits = () => orOwePass(async () => (await walkAndDeliver()).advanced)

  const reconcileToHead = () =>
    orOwePass(async () => {
      const { advanced, atHead } = await walkAndDeliver()
      if (!state.disposed && advanced) await rebuildEpoch()
      return atHead
    })

  const reconcileCommits = async (): Promise<void> => {
    await reconcileToHead()
  }

  return {
    pullCommits,
    reconcileToHead,
    reconcileCommits,
  }
}
