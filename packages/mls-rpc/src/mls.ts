import type { SignedEvent } from '@kokuin/controller'
import type { MultiKeyIdentity } from '@kokuin/token'
import { type HubKeyPair, hubKeyPairFromSeed } from '@kumiai/hub-chain'
import {
  confirmationKey,
  createRecoveryRequest,
  type GroupHandle,
  ledgerEntryDigest,
  MissingLedgerEntriesError,
  openRecoveryGroupInfo,
  openRecoveryVerdict,
  openSealedLedger,
  type RecoveryGroupInfo,
  readCommitEntryIDs,
  readHubAnchorKeys,
  readHubControllerHistory,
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
  RecoveryInstallState,
  RecoveryRefusalReason,
  RosterEntry,
} from '@kumiai/rpc'
import { PeerErrors } from '@kumiai/rpc'
import { randomBytes } from '@noble/hashes/utils.js'
import { toB64U } from '@sozai/codec'
import { createRuntime, type Now, type Runtime } from '@sozai/runtime'

import type { HandleAccess } from './access.js'
import { applyCommit } from './apply-commit.js'
import { exportSecretForHandle } from './crypto.js'
import { GroupStateErrors } from './error-registry.js'
import { createDelegatedRotationSigner } from './hub-signing.js'
import {
  createRecoveryBindingState,
  createVerdictJudge,
  type RecoveryBinding,
  type RecoveryCandidate,
  readTrustedResponders,
} from './recovery.js'
import { createRecoveryCandidateLifecycle } from './recovery-candidate.js'
import { authorizeRecoveryRequester, type RecoveryPolicy } from './recovery-policy.js'

export const groupHandleAccess = new WeakMap<GroupMLS, HandleAccess>()

const utf8 = new TextEncoder()

export const RECOVERY_LABEL = 'kumiai/recovery/v1'

export type LedgerEntrySlot = {
  resolve: (ids: Array<string>) => Promise<Array<string>>
  install: (resolver: ((ids: Array<string>) => Promise<Array<string>>) | undefined) => void
}

export function createLedgerEntrySlot(): LedgerEntrySlot {
  let current: ((ids: Array<string>) => Promise<Array<string>>) | undefined
  return {
    resolve: async (ids) => {
      if (current == null) {
        throw new MissingLedgerEntriesError(ids)
      }
      return await current(ids)
    },
    install: (resolver) => {
      current = resolver
    },
  }
}

export type GroupMLSParams<TScope = unknown> = YieldOptions & {
  recoveryPolicy?: RecoveryPolicy<TScope>
  runtime?: Runtime
  onControllerChains?: (chains: Array<Array<SignedEvent>>) => void | Promise<void>
  access: HandleAccess<TScope>
  identity: MultiKeyIdentity
  entrySlot: LedgerEntrySlot
  recoverySecret?: (handle: GroupHandle) => Promise<Uint8Array>
  recoveryBinding?: RecoveryBinding
}

const MIN_RECOVERY_SECRET_BYTES = 32

type PendingRequest = {
  requiresDelegate: boolean
  delegate: HubKeyPair | null
  ephemeralPrivateKey: Uint8Array
  expiresAt: number
  timer: ReturnType<typeof setTimeout>
}

const REQUEST_TTL_MS = 120_000

export type RecoveryPendingPutParams = {
  delegate?: HubKeyPair | null
  requestID: string
  ephemeralPrivateKey: Uint8Array
  deadlineMs?: number
}

export type RecoveryPending = {
  takeDelegate(requestID: string): HubKeyPair | null | undefined
  returnDelegate(params: { requestID: string; delegate: HubKeyPair }): boolean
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
    request.delegate?.secretKey.fill(0)
    requests.delete(requestID)
  }
  const sweep = (): void => {
    const now = monotonicNow()
    for (const [id, request] of requests) {
      if (request.expiresAt <= now) remove(id, request)
    }
  }
  return {
    returnDelegate: ({ requestID, delegate }) => {
      sweep()
      const request = requests.get(requestID)
      if (request == null || !request.requiresDelegate || request.delegate != null) return false
      request.delegate = delegate
      return true
    },
    takeDelegate: (requestID) => {
      sweep()
      const request = requests.get(requestID)
      if (request == null) return null
      if (request.requiresDelegate && request.delegate == null) return undefined
      const delegate = request.delegate
      request.delegate = null
      return delegate
    },
    get: (requestID) => {
      sweep()
      return requests.get(requestID)?.ephemeralPrivateKey ?? null
    },
    put: ({ requestID, ephemeralPrivateKey, deadlineMs = 0, delegate = null }) => {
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
        requiresDelegate: delegate != null,
        delegate,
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
  return await handle.deriveRecoverySecret()
}

export function createGroupMLS<TScope = unknown>(params: GroupMLSParams<TScope>): GroupMLS {
  return createGroupMLSWithKeySource({ params })
}

export function createGroupMLSWithKeySource<TScope = unknown>({
  params,
  keySource,
}: {
  params: GroupMLSParams<TScope>
  keySource?: () => HubKeyPair
}): GroupMLS {
  const { access, identity, entrySlot } = params
  if (
    params.recoveryPolicy?.openCandidate != null &&
    (access.withPrecondition == null ||
      access.settlesReplace !== true ||
      access.readCommitted == null)
  )
    throw GroupStateErrors.create('RECOVERY_POLICY_UNSUPPORTED', {
      message:
        'Recovery candidate policy requires a settled transactional access with committed reads',
    })
  const runtime = createRuntime(params.runtime)
  const pending = createRecoveryPending({ monotonicNow: runtime.monotonicNow })
  const recovery = createRecoveryBindingState({
    identity,
    host: params.recoveryBinding,
    now: runtime.now,
  })

  const sealReply = (request: Uint8Array, seal: (group: GroupHandle) => Promise<Uint8Array>) => {
    const authorize = params.recoveryPolicy?.authorizeRequester
    return authorize == null
      ? access.read(seal)
      : authorizeRecoveryRequester({ access, request, authorize, seal })
  }

  const port: GroupMLS = {
    recoveryInstallState: ({ commitDigest, epoch, label }) => {
      const classify = async (handle: GroupHandle): Promise<RecoveryInstallState> => {
        const receipts = handle.recoveryReceipts.map(toB64U)
        if (!receipts.includes(commitDigest))
          return { kind: 'absent', isCertain: receipts.length < 16 }
        if (receipts[0] !== commitDigest || Number(handle.epoch) !== epoch)
          return { kind: 'overtaken' }
        return { kind: 'current', exported: await exportSecretForHandle({ handle, label }) }
      }
      return access.readCommitted == null ? access.read(classify) : access.readCommitted(classify)
    },
    hubAnchor: () => access.read((group) => readHubAnchorKeys(group.anchor)),
    hubController: () =>
      access.read((group) => {
        const history = readHubControllerHistory(group)
        const key = history?.at(-1)
        return history == null || key == null ? null : { key, index: history.length - 1, history }
      }),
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
                ...(verified.asksEveryone === true ? { asksEveryone: true as const } : {}),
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
      await access.readLowestEpoch?.()
      return await access.read((group) => recovery.prepare(group))
    },
    async trustedResponders(): Promise<Array<string> | null> {
      return await access.read(readTrustedResponders)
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
    async processCommit({ commit, context, transition }): Promise<ProcessCommitResult> {
      const frameEpoch = readMessageEpoch(commit)
      const eligible = await access.read(async (group) => {
        const header = await group.readCommitHeader(commit, { yield: params.yield })
        return {
          eligible: header != null && frameEpoch === group.epoch,
          external: header?.external === true,
          epoch: Number(group.epoch),
        }
      })
      if (!eligible.eligible) {
        return { advanced: false, epochBefore: eligible.epoch, epochAfter: eligible.epoch }
      }
      let carriedTokens: Array<string> | undefined
      let controllerChains: Array<Array<SignedEvent>> | undefined
      try {
        if (eligible.external) {
          carriedTokens = []
          controllerChains = []
        } else {
          const [tokens, chains] = await Promise.allSettled([
            Promise.resolve().then(() => context.resolveCarriedTokens?.()),
            Promise.resolve().then(() => context.resolveControllerChains?.()),
          ])
          if (tokens.status === 'rejected') throw tokens.reason
          if (chains.status === 'rejected') throw chains.reason
          carriedTokens = tokens.value
          controllerChains = chains.value
        }
      } catch (error) {
        if (!PeerErrors.isDirect(error, 'COMMIT_COMPANION_MALFORMED')) throw error
        const epoch = await access.read((group) => Number(group.epoch))
        return { advanced: false, epochBefore: epoch, epochAfter: epoch, refusal: 'binding' }
      }
      const ids = readCommitEntryIDs(commit)
      const tokens =
        eligible.external || ids.length === 0 ? [] : await context.resolveLedgerEntries?.(ids)
      const resolved = new Map<string, string>()
      for (const token of tokens ?? []) resolved.set(ledgerEntryDigest(token), token)
      const ignored = Symbol('ignored commit')
      let refusedEpoch: number | undefined
      let refusal: RecoveryRefusalReason | undefined
      try {
        return await access.mutate(async (group, persist) => {
          if (group.epoch !== frameEpoch) {
            refusedEpoch = Number(group.epoch)
            throw ignored
          }
          const result = await applyCommit({
            ...context,
            resolveControllerChains: async () => controllerChains ?? [],
            resolveCarriedTokens: async () => carriedTokens ?? [],
            yield: params.yield,
            handle: group,
            commit,
            ...(transition == null ? {} : { transition }),
            resolveLedgerEntries: async (requested) =>
              requested.flatMap((id) => {
                const token = resolved.get(id)
                return token == null ? [] : [token]
              }),
            entrySlot,
            ownDID: identity.id,
            persist,
          })
          if (!result.applied) {
            refusedEpoch = result.epochBefore
            refusal = result.refusal
            throw ignored
          }
          if (result.controllerChains?.length)
            await params.onControllerChains?.(structuredClone(result.controllerChains))
          return {
            advanced: result.advanced,
            ...(result.controllerChains?.length
              ? { controllerChains: result.controllerChains }
              : {}),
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
    discardRecoveryRequest: (requestID) => pending.delete(requestID),
    async createRecoveryRequest({
      requestID,
      deadlineMs,
      purpose,
      asksEveryone,
    }): Promise<Uint8Array> {
      const owned: { delegate: HubKeyPair | null } = { delegate: null }
      let ephemeral: Uint8Array | undefined
      try {
        const result = await access.read(async (group) => {
          if (purpose === 'rejoin' && readHubAnchorKeys(group.anchor) != null) {
            owned.delegate = (
              keySource ??
              (() => {
                const seed = randomBytes(32)
                try {
                  return hubKeyPairFromSeed(seed)
                } finally {
                  seed.fill(0)
                }
              })
            )()
          }
          return await createRecoveryRequest({
            group,
            identity,
            requestID,
            ...(asksEveryone === true ? { asksEveryone } : {}),
            ...(owned.delegate == null ? {} : { delegateKey: owned.delegate.publicKey }),
          })
        })
        ephemeral = result.ephemeralPrivateKey
        pending.put({
          requestID,
          ephemeralPrivateKey: ephemeral,
          deadlineMs,
          delegate: owned.delegate,
        })
        return utf8.encode(result.request)
      } catch (error) {
        owned.delegate?.secretKey.fill(0)
        ephemeral?.fill(0)
        throw error
      }
    },
    async sealGroupInfo(request: Uint8Array): Promise<Uint8Array> {
      return await sealReply(request, (group) =>
        sealGroupInfo({
          now: runtime.now,
          group,
          identity,
          request: new TextDecoder().decode(request),
        }),
      )
    },
    async applyRecovery({ sealed, requestID }): Promise<AppliedRecovery> {
      const held = pending.get(requestID)
      if (held == null) return null
      let delegate = pending.takeDelegate(requestID)
      if (delegate === undefined) return null
      let returnsDelegate = true
      try {
        const lowestEpoch = await access.readLowestEpoch?.()
        let reply: RecoveryGroupInfo
        try {
          reply = await access.read((group) =>
            openRecoveryGroupInfo({
              group,
              sealed,
              requestID,
              ephemeralPrivateKey: held,
              ...(delegate == null ? {} : { delegateKey: delegate.publicKey }),
            }),
          )
        } catch {
          return null
        }
        const candidate = await access.read(async (group) => {
          const rejoined = await recovery.join({ group, reply, lowestEpoch })
          if (rejoined == null || 'renewalRequired' in rejoined) return rejoined
          return {
            ...rejoined,
            knownRegistry: rejoined.group.registry,
          }
        })
        if (candidate == null) return null
        if ('renewalRequired' in candidate) {
          returnsDelegate = false
          return candidate
        }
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
          trustedResponders: rejoined.trustedResponders,
        })
        const signer = await createDelegatedRotationSigner({
          child: rejoined.group,
          delegation: reply.delegated,
          key: delegate,
        })
        if (pending.get(requestID) !== held) {
          signer.close()
          delegate = null
          return null
        }
        delegate = null
        const lifecycle = createRecoveryCandidateLifecycle({
          access,
          group: rejoined.group,
          commit: rejoined.commitMessage,
          close: signer.close,
          judgeVerdict: judge.judgeVerdict,
          openCandidate: params.recoveryPolicy?.openCandidate,
        })
        const result: RecoveryCandidate = {
          delegated: signer.delegated,
          signRotation: signer.signRotation,
          ...lifecycle,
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
        }
        return result
      } finally {
        if (
          delegate != null &&
          (!returnsDelegate || !pending.returnDelegate({ requestID, delegate }))
        )
          delegate.secretKey.fill(0)
      }
    },
    async isLedgerComplete(): Promise<boolean> {
      return await access.read((group) => group.isLedgerComplete())
    },
    async getLedger(): Promise<Array<string>> {
      return await access.read((group) => group.getLedger())
    },
    async sealLedger(request: Uint8Array): Promise<Uint8Array> {
      return await sealReply(request, (group) =>
        sealLedger({ group, request: new TextDecoder().decode(request) }),
      )
    },
    async openSealedLedger({ sealed, requestID }): Promise<Array<string> | null> {
      const held = pending.get(requestID)
      if (held == null) return null
      try {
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
          if (!persisted) throw error
        }
      })
    },
    async exportRecoverySecret(): Promise<Uint8Array> {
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
