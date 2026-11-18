import {
  decodeClientState,
  denyApplicationSend,
  encodeClientState,
  type GroupHandle,
  GroupRestoreError as InvalidCandidateError,
  type MemberCredential,
  restoredImportedReservation,
  restoreGroup,
  restrictCommitAuthoring,
  withCommitPermit,
} from '@kumiai/mls'
import {
  bindDurableClock,
  type ControlBuildPort,
  type ControlSlot,
  type ControlStore,
  ControlStoreInvariantError,
  ControlWriteNotCommittedError,
  controlSafetyHeld,
  digestAppliedCommit,
  encodeLedgerEntries,
  executableOperations,
  type HostBuilt,
  type Operation,
  OperationRejectedError,
  type SaveControlBuild,
  StorageOutcomeUnknownError,
} from '@kumiai/rpc'
import { sha256 } from '@noble/hashes/sha2.js'
import { getRetryDelay } from '@sozai/async'
import { toB64U } from '@sozai/codec'
import type { Runtime } from '@sozai/runtime'
import { ciphersuites } from 'ts-mls'

import type { HandleAccess, UnmanagedControlHandleAccess } from './access.js'
import {
  autoRotationRequest,
  buildKeyRotation,
  isAutoRotation,
  ROTATION_IDENTITY_SUPERSEDED,
} from './auto-rotation.js'
import { controlCompatible } from './control-compat.js'
import { decodeControlJournal, encodeControlJournal } from './control-journal.js'
import { controlBuildContexts } from './control-write-context.js'
import { deriveEntryKey, sealEntries } from './crypto.js'
import { groupDurableVersion, propagateDurableClock } from './durable-clock.js'
import { copyStoredValue, sameStoredValue } from './memory-incarnation-stores.js'
import {
  DisplacedGroupHandleError,
  GroupStateConflictError,
  PersistencePhaseError,
  ReentrantOwnershipError,
} from './persistence-errors.js'
import type { GroupKey, GroupPersistence, GroupTransaction } from './persistence-types.js'
import {
  controlCommands,
  type ManagedBuildInput,
  managedControlBuild,
} from './registry/source-control-commands.js'
import { assertNotTerminal } from './terminal-admission.js'

export type { SaveControlBuild } from '@kumiai/rpc'

export function isControlBuildRejection(error: unknown): error is Error {
  return (
    error instanceof OperationRejectedError ||
    (error instanceof Error &&
      ['OperationRejectedError', 'FrameTooLargeError', 'CommitRejectedError'].includes(error.name))
  )
}

class PreparationMoved extends Error {}
class SlotOccupied extends Error {}

function fatalPersistenceFailure(error: unknown): boolean {
  return (
    error instanceof GroupStateConflictError ||
    error instanceof DisplacedGroupHandleError ||
    error instanceof ReentrantOwnershipError ||
    error instanceof PersistencePhaseError ||
    (error instanceof Error &&
      [
        'GroupStateConflictError',
        'DisplacedGroupHandleError',
        'ReentrantOwnershipError',
        'PersistencePhaseError',
      ].includes(error.name))
  )
}
function unknownStorageOutcome(error: unknown): boolean {
  return (
    error instanceof StorageOutcomeUnknownError ||
    (error instanceof Error && error.name === 'StorageOutcomeUnknownError')
  )
}

export function createPersistenceBuildSaver<TTx extends GroupTransaction>(params: {
  persistence: GroupPersistence<TTx>
  key: GroupKey
}): SaveControlBuild {
  const key = { ...params.key }
  const persistence = params.persistence
  const saver: SaveControlBuild = async (intent, built, expected, mutationID) => {
    if (!sameStoredValue(key, expected.key)) return 'moved'
    const journal = decodeControlJournal(built.journal)
    const lifetime = await persistence.load(key.groupID)
    if (lifetime?.activeIncarnation !== key.incarnation) return 'moved'
    let entered = false
    let outcome: 'committed' | 'rolled-back' | undefined
    const moved = new PreparationMoved()
    const occupied = new SlotOccupied()
    try {
      return await persistence.transition(
        {
          groupID: key.groupID,
          mutationID,
          expected: {
            revision: lifetime.revision,
            activeIncarnation: lifetime.activeIncarnation,
          },
        },
        async (stores) => {
          entered = true
          stores.tx.onCommit(() => {
            outcome = 'committed'
          })
          stores.tx.onRollback(() => {
            outcome = 'rolled-back'
          })
          const rows = stores.incarnation(key.incarnation)
          const state = await rows.state.load()
          const snapshot = await rows.control.load()
          const identity = expected.identity
          if (
            controlSafetyHeld(snapshot) !== null ||
            snapshot.controlHold !== null ||
            identity === null ||
            state === null ||
            state.deleted ||
            !sameStoredValue(key, {
              groupID: identity.groupID,
              incarnation: identity.incarnation,
            }) ||
            state.epoch !== identity.epoch ||
            !sameStoredValue(state.epochAuthenticator, identity.authenticator) ||
            state.version !== expected.stateVersion ||
            built.epoch !== identity.epoch ||
            built.opID !== intent.id ||
            built.kind !== intent.kind ||
            built.revokes !== intent.revokes ||
            built.enqueuedAt !== intent.enqueuedAt ||
            built.deadline !== intent.deadline ||
            built.incarnation !== key.incarnation ||
            !sameStoredValue(built.authenticatorBefore, identity.authenticator) ||
            !sameStoredValue(journal.source.key, key) ||
            !sameStoredValue(journal.source.identity, identity) ||
            journal.checkpoint !== built.head ||
            built.head !== (snapshot.cursor?.position ?? null) ||
            snapshot.cursor?.incomplete === true ||
            snapshot.spentSource?.epoch === identity.epoch ||
            (snapshot.cursor !== null &&
              (snapshot.cursor.epoch !== identity.epoch || snapshot.cursor.stranded)) ||
            executableOperations(snapshot)[0]?.id !== intent.id ||
            !sameStoredValue(executableOperations(snapshot)[0], intent)
          )
            throw moved
          if (snapshot.cursor === null) {
            const initialIdentity = await rows.state.loadInitialIdentity()
            if (!sameStoredValue(initialIdentity, identity)) throw moved
          }
          if (
            snapshot.spentSource?.epoch === identity.epoch ||
            (snapshot.commitOnce !== null &&
              snapshot.commitOnce.incarnation === key.incarnation &&
              snapshot.commitOnce.epoch >= identity.epoch)
          )
            throw occupied
          controlBuildContexts.set(stores.tx, {
            kind: 'build',
            source: expected,
            queueHeadID: intent.id,
            checkpoint: journal.checkpoint,
          })
          try {
            await rows.control.apply(
              { deleteOperations: [intent.id], commitOnce: built },
              mutationID,
            )
          } finally {
            controlBuildContexts.delete(stores.tx)
          }
          return 'saved' as const
        },
      )
    } catch (error) {
      if (error === moved) return 'moved'
      if (error === occupied) return 'occupied'
      if (fatalPersistenceFailure(error)) throw error
      if (!entered) throw error
      if (
        error instanceof ControlStoreInvariantError ||
        error instanceof TypeError ||
        error instanceof RangeError ||
        (error instanceof Error && error.name === 'ControlStoreInvariantError')
      )
        throw error
      if (outcome === 'committed') return 'saved'
      if (outcome === 'rolled-back')
        throw new ControlWriteNotCommittedError('Prepared build save rolled back', { cause: error })
      if (!unknownStorageOutcome(error)) throw error
      let delay = 100
      for (;;) {
        let resolution: 'committed' | 'rolled-back'
        try {
          resolution = await persistence.resolve(key.groupID, mutationID)
        } catch (failure) {
          if (
            fatalPersistenceFailure(failure) ||
            failure instanceof TypeError ||
            failure instanceof RangeError
          )
            throw failure
          await new Promise<void>((resolve) => setTimeout(resolve, delay))
          delay = getRetryDelay(
            {
              maxAttempts: 1,
              backoff: { initialMs: delay, multiplier: 2, maxMs: 15_000, jitter: false },
            },
            2,
          )
          continue
        }
        if (resolution === 'committed') return 'saved'
        throw new ControlWriteNotCommittedError('Prepared build save rolled back', { cause: error })
      }
    }
  }
  return bindDurableClock(groupDurableVersion(persistence, key.groupID), saver)
}

export type StandaloneControlBuildParams = {
  access: UnmanagedControlHandleAccess
  control: ControlStore
  /** Accept host journals and the library envelope decoded by decodeAutoRotationCandidate. */
  restoreCandidate: (candidate: Uint8Array) => Promise<GroupHandle>
  restoreSource?: (source: {
    state: Uint8Array
    credential: MemberCredential
    ledgerEntries: Array<string>
  }) => Promise<GroupHandle>
  build: (op: Operation, group: GroupHandle) => Promise<HostBuilt>
  rotate?: (op: Operation, group: GroupHandle) => Promise<HostBuilt>
  saveBuilt: SaveControlBuild
  now: () => number
  newID: () => string
  entryLabel?: string
  runtime?: Runtime
}

export function createStandaloneControlBuildPort(
  params: StandaloneControlBuildParams,
): ControlBuildPort {
  const clocked = propagateDurableClock({}, [params.access, params.control, params.saveBuilt])
  const normalisedSources = new WeakSet<GroupHandle['state']>()
  const read = () =>
    params.access.readControl(async (scope) => ({
      handle: scope.handle,
      source: scope.source,
      state: encodeClientState(scope.handle.state),
      snapshot: await scope.loadControl(params.control),
    }))
  const safetyHeld = async () => controlSafetyHeld((await read()).snapshot)
  const port: ControlBuildPort = {
    async prepareBuild(op, frame) {
      const capture = () => {
        return params.access.readControl(async (scope) => {
          const snapshot = await scope.loadControl(params.control)
          const saved = snapshot.operations.find((row) => row.id === op.id)
          if (
            saved === undefined ||
            saved.stage !== 'intent' ||
            executableOperations(snapshot)[0]?.id !== saved.id ||
            !sameStoredValue(params.control.key, scope.source.key) ||
            scope.source.identity === null
          )
            return { kind: 'moved' as const, operation: saved ?? op }
          if (params.now() >= saved.deadline) return { kind: 'expired' as const, operation: saved }
          if (
            controlSafetyHeld(snapshot) !== null ||
            snapshot.controlHold !== null ||
            scope.handle.state.groupActiveState.kind === 'removedFromGroup'
          )
            return { kind: 'occupied' as const, operation: saved }
          const original = scope.source
          const identity = original.identity
          if (identity === null) return { kind: 'moved' as const, operation: saved }
          if (
            snapshot.cursor !== null &&
            (snapshot.cursor.epoch !== identity.epoch ||
              snapshot.cursor.stranded ||
              snapshot.cursor.incomplete)
          )
            return { kind: 'moved' as const, operation: saved }
          if (
            snapshot.spentSource?.epoch === identity.epoch ||
            (snapshot.commitOnce !== null &&
              snapshot.commitOnce.incarnation === original.key.incarnation &&
              snapshot.commitOnce.epoch >= identity.epoch)
          )
            return { kind: 'occupied' as const, operation: saved }
          if (
            restoredImportedReservation(scope.handle.state) &&
            !normalisedSources.has(scope.handle.state)
          )
            return { kind: 'normalise' as const, state: scope.handle.state }
          const suite = scope.handle.context.cipherSuite
          const options = {
            ciphersuiteName: Object.keys(ciphersuites).find(
              (name) => ciphersuites[name as keyof typeof ciphersuites] === suite.id,
            ),
            cryptoProvider: { getCiphersuiteImpl: async () => suite },
            keyRetention: { ...scope.handle.context.clientConfig?.keyRetentionConfig },
            commitPolicy: scope.handle.commitPolicy,
            resolveLedgerEntries: scope.handle.resolveLedgerEntries,
            onLedgerEntries: scope.handle.onLedgerEntries,
          }
          return {
            kind: 'captured' as const,
            saved,
            original,
            identity,
            restoreSource:
              params.restoreSource ??
              (async ({
                state,
                credential,
                ledgerEntries,
              }: {
                state: Uint8Array
                credential: MemberCredential
                ledgerEntries: Array<string>
              }) => {
                const decoded = decodeClientState(state)
                if (decoded === undefined) throw new TypeError('Invalid control source state')
                return restoreGroup({ state: decoded, credential, ledgerEntries, options })
              }),
            checkpoint: snapshot.cursor?.position ?? null,
            sourceState: encodeClientState(scope.handle.state),
            sourceCredential: { ...scope.handle.credential },
            sourceLedger: scope.handle.ledgerTokens,
            key: await deriveEntryKey({ handle: scope.handle, label: params.entryLabel }),
          }
        })
      }
      let captured = await capture()
      while (captured.kind === 'normalise') {
        // Save the imported generation skip independently of application publication.
        await params.access.mutate(async () => {})
        normalisedSources.add(captured.state)
        captured = await capture()
      }
      if (captured.kind !== 'captured') return captured
      const {
        saved,
        original,
        identity,
        restoreSource,
        checkpoint,
        sourceState,
        sourceCredential,
        sourceLedger,
        key,
      } = captured
      let built: ControlSlot
      let referencedProposals: Array<string>
      try {
        if (isAutoRotation(saved) && saved.id !== autoRotationRequest(identity).id)
          throw new OperationRejectedError(ROTATION_IDENTITY_SUPERSEDED)
        const { value: output, receipt } = await withCommitPermit(
          async () => {
            assertNotTerminal(params.access)
            return denyApplicationSend(
              await restoreSource({
                state: sourceState,
                credential: sourceCredential,
                ledgerEntries: sourceLedger,
              }),
            )
          },
          (permitted) => {
            assertNotTerminal(params.access)
            return (isAutoRotation(saved) ? (params.rotate ?? buildKeyRotation) : params.build)(
              saved,
              permitted,
            )
          },
        )
        const host = copyStoredValue(output)
        const rejected = () => ({
          kind: 'rejected' as const,
          operation: saved,
          reason: 'commit not built under the control-build permit',
        })
        if (
          receipt === null ||
          !sameStoredValue(receipt.commit, host.commit) ||
          !sameStoredValue(receipt.welcome, host.welcome?.bytes ?? null) ||
          host.digest !== digestAppliedCommit(receipt.commit) ||
          receipt.epoch !== host.epoch ||
          !sameStoredValue(receipt.authenticatorBefore, host.authenticatorBefore)
        )
          return rejected()
        assertNotTerminal(params.access)
        try {
          const candidate = denyApplicationSend(
            restrictCommitAuthoring(await params.restoreCandidate(host.journal)),
          )
          if (
            !sameStoredValue(
              candidate.state.keySchedule.epochAuthenticator,
              receipt.candidateAuthenticator,
            )
          )
            return rejected()
        } catch (error) {
          if (
            error instanceof InvalidCandidateError ||
            (error instanceof Error &&
              /^decodeClientState: unsupported client-state version \d+$/.test(error.message))
          ) {
            if (isAutoRotation(saved))
              throw new OperationRejectedError('Rotation candidate restore refused', {
                cause: error,
              })
            return rejected()
          }
          throw error
        }
        // Entry bodies are trusted host output: peers refuse bodies that do not match the commit.
        referencedProposals = receipt.referencedProposals

        if (
          host.incarnation !== original.key.incarnation ||
          host.epoch !== identity.epoch ||
          !sameStoredValue(host.authenticatorBefore, identity.authenticator)
        )
          return { kind: 'moved', operation: saved }
        if ((await safetyHeld()) !== null) return { kind: 'occupied', operation: saved }
        const { journal: _privateJournal, ...publicBuilt } = host
        assertNotTerminal(params.access)
        const entries = {
          sealed: sealEntries({
            key,
            entries: encodeLedgerEntries(host.bodies),
            runtime: params.runtime,
          }),
          epoch: identity.epoch,
        }
        const framed = await frame(publicBuilt, entries)
        const { commit: _commit, ...retained } = host
        built = {
          ...retained,
          ...framed,
          opID: saved.id,
          head: checkpoint,
          kind: saved.kind,
          revokes: saved.revokes,
          enqueuedAt: saved.enqueuedAt,
          deadline: saved.deadline,
          payloadDigest: toB64U(sha256(framed.payload)),
          journal: encodeControlJournal({
            version: 1,
            source: original,
            checkpoint,
            sourceState,
            sourceCredential,
            sourceLedger,
            candidate: host.journal,
            referencedProposals,
            candidateAuthenticator: receipt.candidateAuthenticator,
          }),
        }
      } catch (error) {
        if (isControlBuildRejection(error))
          return { kind: 'rejected', operation: saved, reason: error.message }
        throw error
      } finally {
        key.fill(0)
      }
      let expected = original
      let attempts = 0
      let delay = 100
      for (;;) {
        if (params.now() >= saved.deadline) return { kind: 'expired', operation: saved }
        if ((await safetyHeld()) !== null) return { kind: 'occupied', operation: saved }
        let result: Awaited<ReturnType<SaveControlBuild>>
        try {
          attempts++
          result = await params.saveBuilt(saved, built, expected, params.newID())
        } catch (error) {
          if (
            !(error instanceof ControlWriteNotCommittedError) &&
            !(error instanceof Error && error.name === 'ControlWriteNotCommittedError')
          )
            throw error
          if (attempts >= 8) throw error
          await new Promise<void>((resolve) => setTimeout(resolve, delay))
          delay = getRetryDelay(
            {
              maxAttempts: 1,
              backoff: { initialMs: delay, multiplier: 2, maxMs: 15_000, jitter: false },
            },
            2,
          )
          continue
        }
        if (result === 'saved')
          return {
            kind: 'saved',
            operation: saved,
          }
        if (result === 'occupied') return { kind: 'occupied', operation: saved }
        const fresh = await read()
        const current = fresh.snapshot
        if (
          controlSafetyHeld(current) !== null ||
          current.controlHold !== null ||
          !sameStoredValue(fresh.source.key, original.key) ||
          !sameStoredValue(fresh.source.identity, original.identity) ||
          fresh.source.stateVersion === expected.stateVersion ||
          (current.cursor?.position ?? null) !== checkpoint ||
          (current.cursor !== null &&
            (current.cursor.epoch !== identity.epoch || current.cursor.stranded)) ||
          !sameStoredValue(executableOperations(current)[0], saved)
        )
          return { kind: 'moved', operation: saved }
        const source = decodeClientState(sourceState)
        const stored = decodeClientState(fresh.state)
        if (
          source === undefined ||
          stored === undefined ||
          !controlCompatible(source, stored, referencedProposals)
        )
          return { kind: 'moved', operation: saved }
        if (attempts >= 8) return { kind: 'moved', operation: saved }
        expected = fresh.source
        await new Promise<void>((resolve) => setTimeout(resolve, delay))
        delay = getRetryDelay(
          {
            maxAttempts: 1,
            backoff: { initialMs: delay, multiplier: 2, maxMs: 15_000, jitter: false },
          },
          2,
        )
      }
    },
  }
  propagateDurableClock(port.prepareBuild, [clocked])
  return propagateDurableClock(port, [clocked])
}

export type ManagedControlBuildParams = {
  access: HandleAccess | UnmanagedControlHandleAccess
  control: ControlStore
  resolveBuild(operation: Operation): Promise<ManagedBuildInput>
  now: () => number
  newID: () => string
  entryLabel?: string
  runtime?: Runtime
}
export function createControlBuildPort(
  params: StandaloneControlBuildParams | ManagedControlBuildParams,
): ControlBuildPort {
  if ('resolveBuild' in params) {
    const clocked = propagateDurableClock({}, [params.access, params.control])
    const port = managedControlBuild(params)
    propagateDurableClock(port.prepareBuild, [clocked])
    return propagateDurableClock(port, [clocked])
  }
  if (controlCommands(params.access) !== undefined)
    throw new TypeError('Managed builders require resolveBuild')
  return createStandaloneControlBuildPort(params)
}
