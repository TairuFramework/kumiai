import {
  decodeClientState,
  encodeClientState,
  type GroupHandle,
  type GroupOptions,
  restoreGroup,
  restrictCommitAuthoring,
} from '@kumiai/mls'
import {
  type AdoptionWrite,
  type AnchorSlot,
  applyChanges,
  bindDurableClock,
  type CheckpointRecord,
  type CheckpointStore,
  type CommitOnceWriteContext,
  type ControlEvidenceSnapshot,
  type ControlSnapshot,
  type ControlStore,
  controlAdoptionAllowed,
  controlSafetyHeld,
  type DurableClock,
  digestAppliedCommit,
  durableClockOf,
  type PendingAppFrame,
} from '@kumiai/rpc'
import { createPendingDrainDouble } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { defaultKeyRetentionConfig } from 'ts-mls'

import type { ControlRead, PersistContext, UnmanagedHandleAccess } from '../../src/access.js'
import { retainsKnownEffects } from '../../src/access.js'
import type { SaveControlBuild } from '../../src/control-build.js'
import { controlCompatible } from '../../src/control-compat.js'
import { decodeControlJournal } from '../../src/control-journal.js'
import type { GroupCryptoParams } from '../../src/crypto.js'
import {
  admitHandleEviction,
  bindEvictionFencing,
  ownCommitTransition,
  runSubmitHooks,
  settleEvictionSubmission,
} from '../../src/index.js'
import { sameStoredValue } from '../../src/memory-incarnation-stores.js'
import { DisplacedGroupHandleError } from '../../src/persistence-errors.js'
import type { RealMember } from './real-group.js'
import { registryHandle } from './registry-welcome.js'
import { MemoryControlHandle, restoreMemoryControlHandle } from './sealed-memory-mls.js'

export class RevisionConflictError extends Error {
  constructor(expected: number, actual: number) {
    super(`state revision ${expected} is stale; the row is at ${actual}`)
    this.name = 'RevisionConflictError'
  }
}

export type StoredRow = {
  checkpoints: Array<CheckpointRecord>
  state: Uint8Array
  initialState: Uint8Array
  ledger: Array<string>
  revision: number
  control: ControlSnapshot
  mutationID: string | null
  anchorSlot: AnchorSlot | null
}

/**
 * A host's durable group row plus pending table. Every write is conditional on the revision the
 * writer read and bumps it, so a same-epoch stale state cannot land after a newer one. Writes are
 * serialised, which orders an earlier save ahead of a later open.
 */
export type TransactionalStore = {
  abandon(
    input: Parameters<ReturnType<typeof createPendingDrainDouble>['abandon']>[0],
  ): Promise<void>
  drain: ReturnType<typeof createPendingDrainDouble>
  checkpoints: CheckpointStore
  control: ControlStore
  saveBuilt: SaveControlBuild
  snapshot(): StoredRow
  save(
    expected: number,
    state: Uint8Array,
    ledger: Array<string>,
    record?: PendingAppFrame,
    write?: AdoptionWrite,
    fence?: () => void,
    appDrainTransition?: string,
  ): Promise<void>
  records: Map<string, PendingAppFrame>
  /** Resolves once every write issued so far has settled: a read after it sees them. */
  settled(): Promise<void>
  readEvidence(): Promise<ControlEvidenceSnapshot>
  /** Another connection's commit to the row: same state, next revision. */
  bump(): void
  complete(id: string): Promise<void>
  /**
   * Once queued writes settle, a store over a copy of the row and the same pending table: a
   * restarted process reads what was committed, and its writes stay its own.
   */
  fork(): Promise<TransactionalStore>
  /** Runs inside a write, before the row changes. Tests throw, wait or bump from here. */
  beforeWrite?: (() => void | Promise<void>) | undefined
}

export function createTransactionalStore(
  handle: GroupHandle,
  anchorSlot: AnchorSlot | null = null,
): TransactionalStore {
  return storeOver(
    {
      checkpoints: [],
      state: encodeClientState(handle.state),
      initialState: encodeClientState(handle.state),
      ledger: handle.ledgerTokens,
      revision: 0,
      mutationID: null,
      anchorSlot: structuredClone(anchorSlot),
      control: {
        schemaVersion: 1,
        commitOnce: null,
        spentSource: null,
        controlHold: null,
        forkHalt: null,
        recoveryUnavailable: null,
        strand: null,
        operations: [],
        rejoin: null,
        recoveryEpochFloor: null,
        settledRejoins: [],
        outcomes: [],
        welcomes: [],
        applied: [],
        responses: [],
        cursor: null,
      },
    },
    new Map(),
  )
}

function storeOver(
  initial: StoredRow,
  records: Map<string, PendingAppFrame>,
  counter: { version: number; clock?: DurableClock } = { version: 0 },
  retainedDrain?: ReturnType<typeof createPendingDrainDouble>,
  appliedInventory = { current: () => initial.control },
  completed = new Set<string>(),
): TransactionalStore {
  let row = initial
  // Forks replace the authoritative fixture row while retaining the pending-store participant.
  appliedInventory.current = () => row.control
  counter.clock ??= { current: () => counter.version }
  const clock = counter.clock
  let tail: Promise<void> = Promise.resolve()
  const identityOf = (state: Uint8Array) => {
    const decoded = decodeClientState(state)
    if (decoded == null) throw new Error('Invalid stored state')
    return {
      groupID: new TextDecoder().decode(decoded.groupContext.groupId),
      incarnation: 1,
      epoch: Number(decoded.groupContext.epoch),
      authenticator: decoded.keySchedule.epochAuthenticator.slice(),
    }
  }
  const key = { groupID: identityOf(initial.state).groupID, incarnation: 1 }
  const drain =
    retainedDrain ??
    createPendingDrainDouble({
      key,
      records,
      appliedTransitions: () => appliedInventory.current().applied.map((entry) => entry.digest),
      committed: () => {
        counter.version++
      },
    })
  const queue = <TValue>(work: () => Promise<TValue>): Promise<TValue> => {
    const saving = tail.then(work)
    tail = saving.then(
      () => {},
      () => {},
    )
    return saving
  }
  const store: TransactionalStore = {
    drain,
    abandon: (input) =>
      queue(async () => {
        await store.beforeWrite?.()
        await drain.abandon(input)
      }),
    checkpoints: {
      async load(id) {
        await tail
        return structuredClone(row.checkpoints.find((record) => record.id === id) ?? null)
      },
      async list() {
        await tail
        return structuredClone(row.checkpoints)
      },
      put(record) {
        const owned = structuredClone(record)
        return queue(async () => {
          if (
            owned.key.groupID !== key.groupID ||
            !Number.isSafeInteger(owned.key.incarnation) ||
            owned.key.incarnation < 1 ||
            !['fact', 'publication', 'cursor'].includes(owned.kind)
          )
            throw new Error('Checkpoint group binding mismatch')
          await store.beforeWrite?.()
          const records = row.checkpoints.slice()
          const index = records.findIndex((value) => value.id === owned.id)
          if (index === -1) records.push(owned)
          else records[index] = owned
          row = { ...row, checkpoints: records }
          counter.version++
        })
      },
      remove(ids) {
        const owned = ids.slice()
        return queue(async () => {
          await store.beforeWrite?.()
          row = {
            ...row,
            checkpoints: row.checkpoints.filter((record) => !owned.includes(record.id)),
          }
          counter.version++
        })
      },
    },
    readEvidence: async () => {
      await tail
      const snapshot = structuredClone(row)
      const identity = identityOf(snapshot.state)
      const state = decodeClientState(snapshot.state)
      if (state === undefined) throw new Error('Invalid evidence state')
      return {
        source: { key: { ...key }, stateVersion: snapshot.revision, identity },
        applied: snapshot.control.applied,
        cursor: snapshot.control.cursor,
        terminal: state.groupActiveState.kind === 'removedFromGroup',
      }
    },
    control: {
      get key() {
        return { ...key }
      },
      load: async () => {
        await tail
        return structuredClone(row.control)
      },
      lastMutation: async () => {
        await tail
        return row.mutationID
      },
      apply: (changes, mutationID) => {
        const owned = structuredClone(changes)
        return queue(async () => {
          await store.beforeWrite?.()
          const source = identityOf(row.state)
          row = {
            ...row,
            revision: row.revision + 1,
            control: applyChanges(
              row.control,
              owned,
              {
                kind:
                  owned.cursor !== undefined
                    ? 'cursor'
                    : owned.commitOnce?.reported === true &&
                        row.control.commitOnce?.reported !== true
                      ? 'report'
                      : owned.commitOnce?.acceptedAs !== undefined &&
                          row.control.commitOnce?.acceptedAs === undefined
                        ? 'ack'
                        : 'head',
                source,
              },
              key,
            ),
            mutationID,
          }
          counter.version++
        })
      },
    },
    saveBuilt: (intent, built, expected, mutationID) => {
      const owned = structuredClone({ intent, built, expected })
      return queue(async () => {
        await store.beforeWrite?.()
        const journal = decodeControlJournal(owned.built.journal)
        const identity = identityOf(row.state)
        if (
          owned.built.opID !== owned.intent.id ||
          !(['kind', 'revokes', 'enqueuedAt', 'deadline'] as const).every(
            (field) => owned.built[field] === owned.intent[field],
          ) ||
          controlSafetyHeld(row.control) !== null ||
          row.control.controlHold !== null ||
          !sameStoredValue(owned.expected.key, key) ||
          !sameStoredValue(owned.expected.identity, identity) ||
          row.revision !== owned.expected.stateVersion ||
          (row.control.cursor === null &&
            !sameStoredValue(identityOf(row.initialState), identity)) ||
          !sameStoredValue(row.control.operations[0], owned.intent) ||
          journal.checkpoint !== owned.built.head ||
          owned.built.head !== (row.control.cursor?.position ?? null) ||
          (row.control.cursor !== null &&
            (row.control.cursor.epoch !== identity.epoch ||
              row.control.cursor.stranded ||
              row.control.cursor.incomplete))
        )
          return 'moved'
        if (row.control.commitOnce !== null || row.control.spentSource?.epoch === identity.epoch)
          return 'occupied'
        const context: CommitOnceWriteContext = {
          kind: 'build',
          source: owned.expected,
          queueHeadID: owned.intent.id,
          checkpoint: journal.checkpoint,
        }
        const control = applyChanges(
          row.control,
          {
            deleteOperations: [owned.intent.id],
            commitOnce: owned.built,
          },
          context,
          key,
        )
        row = { ...row, revision: row.revision + 1, control, mutationID }
        counter.version++
        return 'saved'
      })
    },
    snapshot: () => row,
    records,
    settled: () => tail,
    bump: () => {
      row = { ...row, revision: row.revision + 1 }
      counter.version++
    },
    complete: (id) =>
      queue(async () => {
        await store.beforeWrite?.()
        if (records.delete(id)) counter.version++
        completed.add(id)
      }),
    fork: async () => {
      await tail
      return storeOver(
        {
          ...row,
          state: row.state.slice(),
          anchorSlot: structuredClone(row.anchorSlot),
          checkpoints: structuredClone(row.checkpoints),
        },
        records,
        counter,
        drain,
        appliedInventory,
        completed,
      )
    },
    save: (expected, state, ledger, record, write, fence, appDrainTransition) => {
      const saving = tail.then(async () => {
        await store.beforeWrite?.()
        if (row.revision !== expected) throw new RevisionConflictError(expected, row.revision)
        if (record != null && completed.has(record.frame.id))
          throw new Error('Completed app frame ID reused')
        // One transaction: the state row and the pending row together. A duplicate frame ID keeps
        // its first record; the key is still consumed once, by this state.
        if (
          controlSafetyHeld(row.control) !== null ||
          (write !== undefined && row.control.controlHold !== null)
        )
          throw new RevisionConflictError(expected, row.revision)
        if (
          write?.expected !== undefined &&
          !controlAdoptionAllowed(
            row.control,
            {
              key: store.control.key,
              identity: identityOf(row.state),
              stateVersion: row.revision,
            },
            write.expected,
            (bytes) => {
              const journal = decodeControlJournal(bytes)
              const source = decodeClientState(journal.sourceState)
              const current = decodeClientState(row.state)
              return (
                source !== undefined &&
                current !== undefined &&
                controlCompatible(source, current, journal.referencedProposals)
              )
            },
            write.changes,
          )
        )
          throw new RevisionConflictError(write.expected.stateVersion, row.revision)
        const beforeIdentity = identityOf(row.state)
        const afterIdentity = identityOf(state)
        const terminal = decodeClientState(state)?.groupActiveState.kind === 'removedFromGroup'
        const next: StoredRow = {
          checkpoints: structuredClone(row.checkpoints),
          state: state.slice(),
          initialState: row.initialState.slice(),
          ledger,
          revision: expected + 1,
          control:
            write == null
              ? row.control
              : applyChanges(
                  row.control,
                  write.changes,
                  {
                    kind: 'adoption',
                    before: identityOf(row.state),
                    after: identityOf(state),
                    ...(decodeClientState(state)?.groupActiveState.kind === 'removedFromGroup'
                      ? { removed: true as const }
                      : {}),
                  },
                  key,
                ),
          mutationID: write?.mutationID ?? row.mutationID,
          anchorSlot: structuredClone(row.anchorSlot),
        }
        if (
          ((afterIdentity.incarnation !== beforeIdentity.incarnation ||
            afterIdentity.epoch > beforeIdentity.epoch ||
            terminal) &&
            next.control.commitOnce !== null) ||
          (terminal && (next.control.operations.length !== 0 || next.control.rejoin !== null))
        )
          throw new Error('Source consumption requires atomic control closure')
        if (
          write?.anchorLanded != null &&
          next.anchorSlot?.pending?.advance === write.anchorLanded
        ) {
          next.anchorSlot.pending.landed = true
        }
        fence?.()
        if (appDrainTransition !== undefined) drain.adoptTransition(appDrainTransition)
        row = next
        counter.version++
        if (record != null && !store.records.has(record.frame.id)) {
          store.records.set(record.frame.id, record)
        }
      })
      tail = saving.catch(() => {})
      return saving
    },
  }
  for (const owner of [store, store.control, store.checkpoints, store.saveBuilt])
    bindDurableClock(clock, owner)
  return store
}

export type TransactionalAccess = {
  access: UnmanagedHandleAccess
  pending: NonNullable<GroupCryptoParams['pending']>
  live(): GroupHandle
}

/**
 * A transactional {@link UnmanagedHandleAccess}: every mutation and open works on a handle restored from
 * the stored row and is published only after its conditional write commits. An open holds the
 * handle lock only to read the row and to publish, never across the write.
 */
export async function createTransactionalAccess(
  member: RealMember,
  store: TransactionalStore,
  callbacks: Pick<GroupOptions, 'onLedgerEntries'> = {},
  mode: 'real-mls' | 'double' = 'real-mls',
): Promise<TransactionalAccess> {
  const restore = async (row: StoredRow): Promise<GroupHandle> => {
    const state = decodeClientState(row.state)
    if (state == null) throw new Error('bad stored state')
    const restored = await (mode === 'double' ? restoreMemoryControlHandle : restoreGroup)({
      state,
      credential: member.handle.credential,
      ledgerEntries: row.ledger,
      options: {
        ...callbacks,
        resolveLedgerEntries: member.slot.resolve,
        keyRetention: member.handle.context.clientConfig?.keyRetentionConfig,
      },
    })
    const lifetime = member.handle.context.clientConfig?.lifetimeConfig
    if (lifetime !== undefined) {
      const config = restored.context.clientConfig
      if (config === undefined) throw new Error('Missing restored client config')
      config.lifetimeConfig = { ...lifetime }
    }
    return restrictCommitAuthoring(restored)
  }

  let live = await restore(store.snapshot())
  let publishedAdmission = live.sendAdmission()
  let liveRevision = store.snapshot().revision
  let tail: Promise<void> = Promise.resolve()
  const locked = async <TValue>(fn: () => Promise<TValue>): Promise<TValue> => {
    const previous = tail
    const { promise, resolve: release } = defer<void>()
    tail = promise
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }
  // A handle is published only if its write is newer than the live one's: an open publishes
  // after its lock is released, and a mutation may have committed in between.
  const publish = (next: GroupHandle, revision: number): void => {
    if (revision <= liveRevision) return
    live = restrictCommitAuthoring(next)
    liveRevision = revision
    publishedAdmission = next.sendAdmission()
  }

  // Opens are serialised among themselves, so the revision below belongs to the one in flight.
  let openTail: Promise<void> = Promise.resolve()
  let openRevision = -1

  const readControl = async (): Promise<ControlRead> => {
    // Wait for storage writes, never the open publication that needs this gate.
    await store.settled()
    const row = store.snapshot()
    const handle = await restore(row)
    const key = { groupID: handle.groupID, incarnation: 1 }
    return {
      handle,
      source: {
        key,
        stateVersion: row.revision,
        identity: {
          ...key,
          epoch: Number(handle.epoch),
          authenticator: handle.state.keySchedule.epochAuthenticator.slice(),
        },
      },
    }
  }
  const keyRetention =
    live.context.clientConfig?.keyRetentionConfig.retainKeysForEpochs ??
    defaultKeyRetentionConfig.retainKeysForEpochs
  const access: UnmanagedHandleAccess = {
    keyRetention,
    readControl: (fn) =>
      locked(async () => {
        let active = true
        const refresh = async (): Promise<ControlRead> => {
          if (!active) throw new Error('Control read scope has ended')
          const value = await readControl()
          if (!active) throw new Error('Control read scope has ended')
          return value
        }
        const loadControl = async (
          control: ControlStore = store.control,
        ): Promise<ControlSnapshot> => {
          if (!active) throw new Error('Control read scope has ended')
          if (!sameStoredValue(control.key, store.control.key))
            throw new DisplacedGroupHandleError('Control store belongs to another incarnation')
          const value = await control.load()
          if (!active) throw new Error('Control read scope has ended')
          return value
        }
        try {
          return await fn({ ...(await readControl()), refresh, loadControl })
        } finally {
          active = false
        }
      }),
    epoch: () => publishedAdmission.epoch,
    admission: () => publishedAdmission,
    read: (fn) => locked(async () => await fn(live)),
    mutate: (fn, adoption) =>
      locked(async () => {
        await store.settled()
        const row = store.snapshot()
        const working = await restore(row)
        const save = async (current: GroupHandle, ctx?: PersistContext) => {
          const write = adoption?.({
            incarnation: 1,
            epochAfter: Number(current.epoch),
            removed: !current
              .listMembers()
              .some((entry) => entry.leafIndex === current.state.privatePath.leafIndex),
            epochAuthenticator: current.state.keySchedule.epochAuthenticator.slice(),
          })
          await store.save(
            row.revision,
            encodeClientState(current.state),
            current.ledgerTokens,
            undefined,
            write,
            () =>
              runSubmitHooks(ctx?.submit === undefined ? [] : [ctx.submit], {
                startVersion(groupID) {
                  if (groupID !== store.control.key.groupID)
                    throw new Error('Transaction group mismatch')
                  return Reflect.get(store, durableClockOf).current()
                },
              }),
            ctx?.appDrainTransition,
          )
        }
        let saved = false
        const result = await fn(working, async (current, ctx) => {
          await save(current, ctx)
          saved = true
        })
        if (!saved) {
          await save(working)
        }
        publish(working, row.revision + 1)
        return result
      }),
    replace: (next, adoption, prepare, admission) =>
      locked(async () => {
        const retention =
          next.context.clientConfig?.keyRetentionConfig.retainKeysForEpochs ??
          defaultKeyRetentionConfig.retainKeysForEpochs
        if (retention !== keyRetention) throw new TypeError('Replacement key retention differs')
        await store.settled()
        const row = store.snapshot()
        const current = await restore(row)
        const key = { groupID: current.groupID, incarnation: 1 }
        const source = {
          key,
          stateVersion: row.revision,
          identity: {
            ...key,
            epoch: Number(current.epoch),
            authenticator: current.state.keySchedule.epochAuthenticator.slice(),
          },
        }
        if (prepare != null && !(await prepare(current, source))) return
        retainsKnownEffects(next)(current)
        const installed =
          mode === 'double' && !(next instanceof MemoryControlHandle)
            ? await registryHandle({
                mode,
                handle: next,
                options: {
                  resolveLedgerEntries: member.slot.resolve,
                  keyRetention: member.handle.context.clientConfig?.keyRetentionConfig,
                },
              })
            : next
        const write = adoption?.({
          incarnation: 1,
          epochAfter: Number(installed.epoch),
          removed: !installed
            .listMembers()
            .some((entry) => entry.leafIndex === installed.state.privatePath.leafIndex),
          epochAuthenticator: installed.state.keySchedule.epochAuthenticator.slice(),
        })
        const own =
          write?.expected?.journal !== undefined && write.expected.occurrence !== undefined
        if (own) await current.carryReceiveProgress(installed)
        const submit = admitHandleEviction({
          access,
          key,
          before: current,
          candidate: installed,
          path: own ? 'own' : 'replacement',
          transition: own
            ? ownCommitTransition(write)
            : digestAppliedCommit(installed.state.keySchedule.epochAuthenticator),
          removal: installed.state.groupActiveState.kind === 'removedFromGroup',
          admission,
        })
        let committed = false
        try {
          await store.save(
            row.revision,
            encodeClientState(installed.state),
            installed.ledgerTokens,
            undefined,
            write,
            () =>
              runSubmitHooks(submit === undefined ? [] : [submit], {
                startVersion(groupID) {
                  if (groupID !== key.groupID) throw new Error('Transaction group mismatch')
                  return Reflect.get(store, durableClockOf).current()
                },
              }),
            own
              ? ownCommitTransition(write)
              : digestAppliedCommit(installed.state.keySchedule.epochAuthenticator),
          )
          committed = true
        } finally {
          if (submit !== undefined)
            settleEvictionSubmission(submit, committed ? 'committed' : 'rolled-back')
        }
        publish(installed, row.revision + 1)
        next.confirmAdopted()
      }),
    open: ({ fn, persistOpened }) => {
      const run = openTail.then(async () => {
        while (true) {
          const row = await locked(async () => {
            await store.settled()
            return store.snapshot()
          })
          const working = await restore(row)
          let staged: { state: Uint8Array; record: PendingAppFrame } | undefined
          const result = await fn(working, async (state, record) => {
            staged = { state, record }
          })
          if (staged == null) return result
          openRevision = row.revision
          try {
            await persistOpened(staged.state, staged.record)
          } catch (error) {
            if (error instanceof Error && error.cause instanceof RevisionConflictError) continue
            throw error
          }
          await locked(async () => publish(working, row.revision + 1))
          return result
        }
      })
      openTail = run.then(
        () => {},
        () => {},
      )
      return run
    },
  }

  const clock = Reflect.get(store, durableClockOf)
  return {
    access: bindEvictionFencing(bindDurableClock(clock, access)),
    pending: bindDurableClock(clock, {
      ...store.drain,
      abandon: (input) => store.abandon(input),
      persistOpened: (state, record) => {
        if (store.drain.done(record.frame)) return Promise.reject(new Error('Dropped app frame'))
        return store.save(openRevision, state, store.snapshot().ledger, record)
      },
      list: async () => [...store.records.values()],
      complete: (id) => store.complete(id),
    }),
    live: () => live,
  }
}
