import type { OwnIdentity } from '@kokuin/token'
import {
  confirmationKey,
  createRecoveryRequest,
  encodeGroupAnchor,
  type GroupHandle,
  ledgerEntryDigest,
  MissingLedgerEntriesError,
  openRecoveryGroupInfo,
  openRecoveryVerdict,
  openSealedLedger,
  type RecoveryGroupInfo,
  readCommitEntryIDs,
  readMessageEpoch,
  recoverySignerEligible,
  sealGroupInfo,
  sealLedger,
  sealRecoveryVerdict,
  verifyRecoveryRequest,
  type YieldOptions,
} from '@kumiai/mls'
import type {
  AppliedRecovery,
  CommitHeader,
  GroupMLS,
  OpenedRecoveryVerdict,
  ProcessCommitResult,
  RecoveryRefusalReason,
  RosterEntry,
} from '@kumiai/rpc'
import { createRuntime, type Now, type Runtime } from '@sozai/runtime'

import { guardedReplace, type HandleAccess } from './access.js'
import { applyCommit } from './apply-commit.js'
import {
  createRecoveryBindingState,
  createVerdictJudge,
  type RecoveryBinding,
  type RecoveryCandidate,
} from './recovery.js'

export const groupHandleAccess = new WeakMap<GroupMLS, HandleAccess>()

const utf8 = new TextEncoder()

/**
 * The label the non-rotating recovery secret is derived under. This secret is the root of
 * BOTH the commit topic and the rendezvous topic — everything downstream of it depends on
 * this one label.
 *
 * **This secret is NOT epoch-bound and must never be used for anything that a removed
 * member has to be cut off from.** The port asks for exactly that — a value stable for the
 * group's whole life, so a peer stranded at any epoch can still name the topic it heals on —
 * and a removed member keeps it for life by design.
 */
export const RECOVERY_LABEL = 'kumiai/recovery/v1'

/**
 * A per-commit ledger-entry resolver, installed at handle-construction time and swapped
 * per commit.
 *
 * WHY THIS EXISTS, and it is a seam rather than a nicety: {@link GroupMLS.processCommit}
 * is handed a `resolveLedgerEntries` scoped to ONE commit's frame — the bodies ride that
 * frame and nowhere else — but `@kumiai/mls`'s `GroupHandle` takes its resolver once, in
 * `GroupOptions`, and offers no way to change it afterwards. So a host cannot honour the
 * per-commit contract with a plain handle: it must install this indirection when it BUILDS
 * the group (createGroup / processWelcome / restoreGroup) and hand the same slot to the
 * ports. Passing anything else means a commit resolves entries against whatever resolver
 * the handle happened to be born with.
 */
export type LedgerEntrySlot = {
  /** Pass as `GroupOptions.resolveLedgerEntries` wherever the handle is built. */
  resolve: (ids: Array<string>) => Promise<Array<string>>
  /** Install the resolver riding one commit's frame, for that commit's duration. */
  install: (resolver: ((ids: Array<string>) => Promise<Array<string>>) | undefined) => void
}

export function createLedgerEntrySlot(): LedgerEntrySlot {
  let current: ((ids: Array<string>) => Promise<Array<string>>) | undefined
  return {
    resolve: async (ids) => {
      if (current == null) {
        // No frame is being applied, or the frame carried no resolver. The handle's
        // pre-pass reads this as "the bodies are not reachable", which is the truth.
        throw new MissingLedgerEntriesError(ids)
      }
      return await current(ids)
    },
    install: (resolver) => {
      current = resolver
    },
  }
}

export type GroupMLSParams = YieldOptions & {
  runtime?: Runtime
  access: HandleAccess
  /** This member's signing identity: recovery requests and attestations are signed with it. */
  identity: OwnIdentity
  /** The slot the handle was built with. See {@link LedgerEntrySlot}. */
  entrySlot: LedgerEntrySlot
  /**
   * The group's recovery secret, read under `access.read`. Defaults to
   * {@link deriveRecoverySecret}. A host whose groups already use another derivation passes it
   * here for every restore of that group: the commit and rendezvous topics follow the choice.
   */
  recoverySecret?: (handle: GroupHandle) => Promise<Uint8Array>
  /** Fresh own-leaf binding, at most once per attempt. Return null without waiting on the user. */
  recoveryBinding?: RecoveryBinding
}

/** Below this a topic secret is guessable; the default derives 32 bytes. */
const MIN_RECOVERY_SECRET_BYTES = 16

/** The private half of a recovery request, retained until the reply opens or the TTL passes. */
type PendingRequest = {
  ephemeralPrivateKey: Uint8Array
  expiresAt: number
  timer: ReturnType<typeof setTimeout>
}

/**
 * How long a minted recovery request's private half is kept. The port makes retention the
 * implementation's problem — the lane has no release hook and drops its `requestID` on
 * timeout without saying so — so this bounds it off the mint time.
 */
const REQUEST_TTL_MS = 120_000

export type RecoveryPendingPutParams = {
  requestID: string
  ephemeralPrivateKey: Uint8Array
  deadlineMs?: number
}

export type RecoveryPending = {
  get(requestID: string): Uint8Array | null
  put(params: RecoveryPendingPutParams): void
  delete(requestID: string): void
}

export function createRecoveryPending(options?: {
  ttlMS?: number
  monotonicNow?: Now
}): RecoveryPending {
  const monotonicNow = options?.monotonicNow ?? createRuntime().monotonicNow
  const ttlMS = options?.ttlMS ?? REQUEST_TTL_MS
  const requests = new Map<string, PendingRequest>()
  const remove = (requestID: string, request: PendingRequest): void => {
    clearTimeout(request.timer)
    request.ephemeralPrivateKey.fill(0)
    requests.delete(requestID)
  }
  const sweep = (): void => {
    const now = monotonicNow()
    for (const [id, request] of requests) {
      if (request.expiresAt <= now) remove(id, request)
    }
  }
  return {
    get: (requestID) => {
      sweep()
      return requests.get(requestID)?.ephemeralPrivateKey ?? null
    },
    put: ({ requestID, ephemeralPrivateKey, deadlineMs = 0 }) => {
      const retentionMs = Math.max(ttlMS, deadlineMs)
      sweep()
      const previous = requests.get(requestID)
      if (previous != null) remove(requestID, previous)
      const timer = setTimeout(() => {
        const held = requests.get(requestID)
        if (held?.ephemeralPrivateKey === ephemeralPrivateKey) remove(requestID, held)
      }, retentionMs)
      const nodeTimer = timer as unknown as { unref?: () => void }
      nodeTimer.unref?.()
      requests.set(requestID, {
        ephemeralPrivateKey,
        expiresAt: monotonicNow() + retentionMs,
        timer,
      })
    },
    delete: (requestID) => {
      sweep()
      const request = requests.get(requestID)
      if (request != null) remove(requestID, request)
    },
  }
}

export async function deriveRecoverySecret(handle: GroupHandle): Promise<Uint8Array> {
  const { cipherSuite } = handle.context
  return await cipherSuite.kdf.expand(
    await cipherSuite.kdf.extract(utf8.encode(handle.groupID), encodeGroupAnchor(handle.anchor)),
    utf8.encode(RECOVERY_LABEL),
    32,
  )
}

/**
 * {@link GroupMLS} over a live {@link GroupHandle} — the real lifecycle port.
 *
 * ## Where this diverges from the memory double in `@kumiai/rpc`'s fixtures
 *
 * 1. **`processCommit` advances the handle IN PLACE for a received commit.** ts-mls's
 *    `processMessage` replaces the handle's own state, so there is nothing to adopt: the
 *    double models a commit as a value that is adopted separately, which is only true for a
 *    commit this member AUTHORED (those really do produce a fresh handle, and the peer
 *    adopts it in `onAccepted`). A host that treated every commit as adopt-later would
 *    double-apply received ones.
 *
 * 2. **`rosterEntries` reads the ratchet tree, so a leaf with an unparsable credential is
 *    simply absent** rather than present-with-a-placeholder. The double's roster is a set of
 *    strings it was handed.
 *
 * 3. **`exportRecoverySecret` is derived from the group's GENESIS ANCHOR, which is public.**
 *    MLS has no lifelong group secret — every key schedule secret rotates with the epoch, and
 *    a member who joined at epoch 5 never held epoch 0's — so there is nothing secret and
 *    epoch-independent to derive it from. The double returns an opaque secret handed to it,
 *    which reads as though the value were confidential. It is not: anyone who has seen a
 *    GroupInfo for this group can compute the rendezvous topic. That is tolerable for what the
 *    topic is for (a stranded peer must be able to name it, and so must a removed one) but a
 *    host must not put anything on it that confidentiality depends on.
 */
export function createGroupMLS(params: GroupMLSParams): GroupMLS {
  const { access, identity, entrySlot } = params
  const runtime = createRuntime(params.runtime)
  const pending = createRecoveryPending({ monotonicNow: runtime.monotonicNow })
  const recovery = createRecoveryBindingState(identity, params.recoveryBinding, runtime.now)

  const port: GroupMLS = {
    async verifyRecoveryRequest(request: Uint8Array) {
      try {
        const crypto = await access.read((group) => group.crypto)
        const verified = await verifyRecoveryRequest({
          token: new TextDecoder().decode(request),
          crypto,
        })
        return await access.read((group) =>
          verified.groupID === group.groupID
            ? {
                groupID: verified.groupID,
                requestID: verified.requestID,
                requesterDID: verified.requesterDID,
              }
            : null,
        )
      } catch {
        return null
      }
    },
    async confirmationKey({ position, commitDigest }) {
      return await access.read(async (group) => ({
        epoch: Number(group.epoch),
        key: await confirmationKey({ group, position, commitDigest }),
      }))
    },
    async sealRecoveryVerdict({ request, verdict }) {
      return await access.read((group) =>
        sealRecoveryVerdict({
          group,
          identity,
          request: new TextDecoder().decode(request),
          verdict,
        }),
      )
    },
    async openRecoveryVerdict({ sealed, requestID }): Promise<OpenedRecoveryVerdict | null> {
      const held = pending.get(requestID)
      if (held == null) return null
      try {
        return await access.read((group) =>
          openRecoveryVerdict({ group, sealed, requestID, ephemeralPrivateKey: held }),
        )
      } catch {
        return null
      }
    },
    async prepareRecovery(): Promise<'ready' | 'renewal-required'> {
      return await access.read((group) => recovery.prepare(group))
    },
    async readEpoch(): Promise<number> {
      return await access.read((group) => Number(group.epoch))
    },
    async commitBuildFramed(): Promise<void> {
      await access.mutate((group, persist) => group.consumeHandshakeReservation(persist))
    },
    async prepareCommitBuild(): Promise<void> {
      await access.mutate((group, persist) => group.reserveHandshakeGeneration(persist))
    },
    sendAdmission: () => access.admission(),
    async rosterEntries(): Promise<Array<RosterEntry>> {
      return await access.read((group) =>
        group.listMembers().map((member) => ({
          did: member.id,
          leafIndex: member.leafIndex,
          longForm: member.longForm,
          ...(member.admission != null && { admission: member.admission }),
        })),
      )
    },

    async readCommitHeader(commit: Uint8Array): Promise<CommitHeader | null> {
      const header = await access.read((group) =>
        group.readCommitHeader(commit, { yield: params.yield }),
      )
      if (header == null) return null
      return {
        epoch: Number(header.epoch),
        ...(header.committerDID != null && { committerDID: header.committerDID }),
        ...(header.external === true && { external: true }),
      }
    },

    async processCommit({ commit, context }): Promise<ProcessCommitResult> {
      const frameEpoch = readMessageEpoch(commit)
      const eligible = await access.read(async (group) => {
        const header = await group.readCommitHeader(commit, { yield: params.yield })
        return {
          eligible: header != null && frameEpoch === group.epoch,
          epoch: Number(group.epoch),
        }
      })
      if (!eligible.eligible) {
        return { advanced: false, epochBefore: eligible.epoch, epochAfter: eligible.epoch }
      }
      const ids = readCommitEntryIDs(commit)
      const tokens = ids.length === 0 ? [] : await context.resolveLedgerEntries?.(ids)
      const resolved = new Map<string, string>()
      for (const token of tokens ?? []) resolved.set(ledgerEntryDigest(token), token)
      const ignored = Symbol('ignored commit')
      let refusedEpoch: number | undefined
      let refusal: RecoveryRefusalReason | undefined
      try {
        return await access.mutate(async (group, persist) => {
          if (group.epoch !== frameEpoch) {
            // Moved while entries resolved: the caller re-classifies against the epoch it names.
            refusedEpoch = Number(group.epoch)
            throw ignored
          }
          const result = await applyCommit({
            ...context,
            yield: params.yield,
            handle: group,
            commit,
            resolveLedgerEntries: async (requested) =>
              requested.flatMap((id) => {
                const token = resolved.get(id)
                return token == null ? [] : [token]
              }),
            entrySlot,
            ownDID: identity.id,
            persist,
          })
          // Thrown so the adapter does not save a handle the commit left untouched.
          if (!result.applied) {
            refusedEpoch = result.epochBefore
            refusal = result.refusal
            throw ignored
          }
          return {
            advanced: result.advanced,
            epochBefore: result.epochBefore,
            epochAfter: result.epochAfter,
          }
        })
      } catch (error) {
        if (error === ignored && refusedEpoch != null)
          return {
            advanced: false,
            epochBefore: refusedEpoch,
            epochAfter: refusedEpoch,
            ...(refusal == null ? {} : { refusal }),
          }
        throw error
      }
    },

    async createRecoveryRequest({ requestID, deadlineMs }): Promise<Uint8Array> {
      const { request, ephemeralPrivateKey } = await access.read((group) =>
        createRecoveryRequest({
          group,
          identity,
          requestID,
        }),
      )
      pending.put({
        requestID,
        ephemeralPrivateKey,
        deadlineMs: Math.max(REQUEST_TTL_MS, deadlineMs ?? 0),
      })
      return utf8.encode(request)
    },

    async sealGroupInfo(request: Uint8Array): Promise<Uint8Array> {
      // Throws for a request this member refuses — a removed requester holds no leaf in
      // this member's tree — and the peer stays silent. Roster-intrinsic, not a check here.
      return await access.read((group) =>
        sealGroupInfo({
          group,
          identity,
          request: new TextDecoder().decode(request),
        }),
      )
    },

    async applyRecovery({ sealed, requestID }): Promise<AppliedRecovery> {
      const held = pending.get(requestID)
      if (held == null) return null
      let reply: RecoveryGroupInfo
      try {
        reply = await access.read((group) =>
          openRecoveryGroupInfo({
            group,
            sealed,
            requestID,
            ephemeralPrivateKey: held,
          }),
        )
      } catch {
        // Bytes this peer cannot open OR cannot trust: a forged reply that merely decrypts
        // fails the membership attestation, and both are `null`.
        return null
      }
      const candidate = await access.read(async (group) => {
        const rejoined = await recovery.join(group, reply)
        if (rejoined == null || 'renewalRequired' in rejoined) return rejoined
        return {
          ...rejoined,
          knownRegistry: rejoined.group.registry,
        }
      })
      if (candidate == null || 'renewalRequired' in candidate) return candidate
      const rejoined = candidate
      if (
        rejoined.group.anchor.controller != null &&
        !(await recoverySignerEligible({
          group: rejoined.group,
          registry: rejoined.knownRegistry,
          signer: reply.signer,
          now: runtime.now,
        }))
      )
        return null
      const judge = createVerdictJudge({
        now: runtime.now,
        group: rejoined.group,
        sourceTree: rejoined.sourceTree,
        known: rejoined.knownRegistry,
        requestID,
      })
      let accepted: Promise<void> | undefined
      const result: RecoveryCandidate = {
        group: rejoined.group,
        sourceTree: rejoined.sourceTree,
        groupInfo: reply.groupInfo,
        knownRegistry: rejoined.knownRegistry,
        replyLedger: reply.ledger,
        signer: reply.signer,
        commit: rejoined.commitMessage,
        epoch: Number(rejoined.group.epoch),
        markBindingUnusable: rejoined.markBindingUnusable,
        confirmationKey: judge.confirmationKey,
        judgeVerdict: judge.judgeVerdict,
        onAccepted: () => {
          accepted ??= guardedReplace({ access, next: rejoined.group }).catch((error: unknown) => {
            accepted = undefined
            throw error
          })
          return accepted
        },
      }
      return result
    },

    async isLedgerComplete(): Promise<boolean> {
      return await access.read((group) => group.isLedgerComplete())
    },

    async getLedger(): Promise<Array<string>> {
      return await access.read((group) => group.getLedger())
    },

    async sealLedger(request: Uint8Array): Promise<Uint8Array> {
      return await access.read((group) =>
        sealLedger({ group, request: new TextDecoder().decode(request) }),
      )
    },

    async openSealedLedger({ sealed, requestID }): Promise<Array<string> | null> {
      const held = pending.get(requestID)
      if (held == null) return null
      try {
        // The key is NOT consumed: every responder answers, and the requester must open the
        // next reply after dropping one.
        return await access.read((group) =>
          openSealedLedger({
            group,
            sealed,
            requestID,
            ephemeralPrivateKey: held,
          }),
        )
      } catch {
        return null
      }
    },

    async bootstrapLedger(tokens: Array<string>): Promise<void> {
      // Throws for a list whose recomputed head does not match the authenticated one — a
      // lying responder can withhold, never rewrite.
      await access.mutate(async (group, persist) => {
        let persisted = false
        try {
          await group.bootstrapLedger({
            tokens,
            persist: async (current) => {
              await persist(current)
              persisted = true
            },
          })
        } catch (error) {
          // A host callback after the write: the stored ledger is complete, so the adapter must
          // still publish this handle.
          if (!persisted) throw error
        }
      })
    },

    async exportRecoverySecret(): Promise<Uint8Array> {
      // Epoch-INDEPENDENT by construction: the genesis anchor never changes, so a peer
      // stranded at any epoch derives the same rendezvous. See the class doc — this is not
      // a confidential value.
      const secret = await access.read(params.recoverySecret ?? deriveRecoverySecret)
      if (!(secret instanceof Uint8Array) || secret.length < MIN_RECOVERY_SECRET_BYTES) {
        throw new Error(
          `recoverySecret: expected at least ${MIN_RECOVERY_SECRET_BYTES} bytes from the host`,
        )
      }
      return secret
    },
  }
  groupHandleAccess.set(port, access)
  return port
}
