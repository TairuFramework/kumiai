import type { ControlChanges } from '@kumiai/rpc'
import { bindDurableClock } from '@kumiai/rpc'

import { finaliseCertifiedAppInTransaction } from './app-settlement.js'
import { groupDurableVersion } from './durable-clock.js'
import { coordinatorBinding, entryCapability } from './entry-capability.js'
import { groupBatchFor } from './group-batch-binding.js'
import {
  copyControlChanges,
  copyStoredValue,
  sameStoredValue,
  statusEventID,
} from './memory-incarnation-stores.js'
import { GroupStateConflictError, NonRootProviderError } from './persistence-errors.js'
import type {
  AppOutboxEntry,
  AppSettlementResult,
  AppStatusEvent,
  GroupKey,
  GroupPersistence,
  GroupPersistencePorts,
  GroupStores,
  MemoryTransaction,
} from './persistence-types.js'

export type MemoryGroupAccess = {
  read<TValue>(
    key: GroupKey,
    work: (stores: GroupStores<MemoryTransaction>) => Promise<TValue>,
  ): Promise<TValue>
  write<TValue>(
    key: GroupKey,
    work: (stores: GroupStores<MemoryTransaction>, mutationID: string) => Promise<TValue>,
    options?: {
      active?: boolean
      administrative?: boolean
      retryOnRollback?: boolean
      mutationID?: string
      check?(
        stores: GroupStores<MemoryTransaction>,
        unchangedGroupResult: (value: unknown) => never,
      ): Promise<void>
    },
  ): Promise<TValue>
  lastControlMutation(key: GroupKey): Promise<string | null>
}

const accesses = new WeakMap<GroupPersistence<MemoryTransaction>, MemoryGroupAccess>()

export function bindMemoryGroupPorts(
  groups: GroupPersistence<MemoryTransaction>,
  access: MemoryGroupAccess,
): void {
  accesses.set(groups, access)
}

export class UnchangedGroupResult {
  value: unknown
  constructor(value: unknown) {
    this.value = value
  }
}

function owedChanges(changes: ControlChanges): boolean {
  return Object.keys(changes).every((key) => key === 'deleteOutcomes' || key === 'deleteWelcomes')
}

export function createMemoryGroupPorts(params: {
  groups: GroupPersistence<MemoryTransaction>
  key: GroupKey
}): GroupPersistencePorts {
  const registeredAccess = accesses.get(params.groups)
  if (registeredAccess === undefined)
    throw new NonRootProviderError('Memory group ports require a root persistence factory')
  const access: MemoryGroupAccess = registeredAccess
  const key = { ...params.key }
  const capability = entryCapability(params.groups)
  const binding = coordinatorBinding(params.groups)
  if (capability === null || binding === null)
    throw new NonRootProviderError('Missing entry capability')
  const schedule = <T>(kind: 'enqueue' | 'settlement', run: () => Promise<T>): Promise<T> =>
    groupBatchFor(binding, key.groupID).schedule({
      source: JSON.stringify(['outbox', key.incarnation, kind]),
      kind,
      signal: capability.failureSignal,
      run,
    })
  const ports: GroupPersistencePorts = {
    get key() {
      return { ...key }
    },
    control: {
      get key() {
        return { ...key }
      },
      load: () => access.read(key, (stores) => stores.incarnation(key.incarnation).control.load()),
      async apply(changes, mutationID) {
        const owned = copyControlChanges(changes, key)
        await access.write(
          key,
          (stores) => stores.incarnation(key.incarnation).control.apply(owned, mutationID),
          { active: !owedChanges(owned), mutationID },
        )
      },
      lastMutation: () => access.lastControlMutation(key),
    },
    anchor: {
      load: () => access.read(key, (stores) => stores.incarnation(key.incarnation).anchor.load()),
      async save(slot) {
        const owned = copyStoredValue(slot)
        await access.write(
          key,
          (stores) => stores.incarnation(key.incarnation).anchor.save(owned),
          { active: true },
        )
      },
    },
    cursor: {
      load: (topicID) =>
        access.read(key, (stores) => stores.incarnation(key.incarnation).cursor.load(topicID)),
      save: ({ topicID, position }) =>
        access.write(
          key,
          (stores) => stores.incarnation(key.incarnation).cursor.save(topicID, position),
          { active: true },
        ),
    },
    outbox: {
      failureSignal: entryCapability(params.groups)?.failureSignal,
      async put(entry) {
        capability.assertRoot()
        const owned = copyStoredValue(entry)
        return schedule('enqueue', async () => {
          let isNew = false
          await access.write(
            key,
            async (stores, mutationID) => {
              const rows = stores.incarnation(key.incarnation)
              await rows.outbox.put([owned])
              if (isNew)
                await rows.meta.putEvents([
                  {
                    ...key,
                    id: statusEventID(mutationID, owned.seq, 'accepted'),
                    kind: 'accepted',
                    entry: owned,
                  },
                ])
            },
            {
              active: true,
              async check(stores, unchangedGroupResult) {
                const previous = (await stores.incarnation(key.incarnation).outbox.list()).find(
                  (value) => value.seq === owned.seq,
                )
                if (sameStoredValue(previous, owned)) return unchangedGroupResult(undefined)
                isNew = previous === undefined
              },
            },
          )
        })
      },
      list: () => access.read(key, (stores) => stores.incarnation(key.incarnation).outbox.list()),
      loadSettlement: (seq) =>
        access.read(key, (stores) => stores.incarnation(key.incarnation).meta.loadSettlement(seq)),
      async recordSettlement(seq, obligation, expected) {
        capability.assertRoot()
        const owned = copyStoredValue({ obligation, expected })
        return schedule('settlement', () =>
          access.write(
            key,
            async (stores): Promise<AppSettlementResult> => {
              await stores.incarnation(key.incarnation).meta.putSettlement(seq, owned.obligation)
              return { recorded: true }
            },
            {
              retryOnRollback: true,
              async check(stores, unchangedGroupResult) {
                const rows = stores.incarnation(key.incarnation)
                const previous = await rows.meta.loadSettlement(seq)
                if (previous !== null) {
                  if (!sameStoredValue(previous, owned.obligation))
                    throw new GroupStateConflictError('Conflicting settlement')
                  return unchangedGroupResult({ recorded: true })
                }
                const life = await stores.lifetime.load()
                const state = await rows.state.load()
                const identity = owned.expected.identity
                if (
                  life?.activeIncarnation !== key.incarnation ||
                  state === null ||
                  state.deleted ||
                  identity.groupID !== key.groupID ||
                  identity.incarnation !== key.incarnation ||
                  state.epoch !== identity.epoch ||
                  !sameStoredValue(state.epochAuthenticator, identity.authenticator)
                )
                  return unchangedGroupResult({ recorded: false, reason: 'identity-changed' })
                if (state.version !== owned.expected.stateVersion)
                  return unchangedGroupResult({ recorded: false, reason: 'state-version-changed' })
                const entry = (await rows.outbox.list()).find((value) => value.seq === seq)
                if (entry === undefined)
                  return unchangedGroupResult({ recorded: false, reason: 'entry-missing' })
                if (
                  entry.lastAttempt?.publishID !== owned.expected.attemptID ||
                  owned.obligation.attemptID !== owned.expected.attemptID ||
                  entry.lastAttempt.topicID !== owned.obligation.topicID ||
                  entry.lastAttempt.incarnation !== identity.incarnation ||
                  entry.lastAttempt.epoch !== identity.epoch
                )
                  return unchangedGroupResult({ recorded: false, reason: 'attempt-changed' })
              },
            },
          ),
        )
      },
      async remove(seq, outcome) {
        capability.assertRoot()
        return remove(seq, outcome)
      },
      async clear() {
        capability.assertRoot()
        await access.write(
          key,
          async (stores, mutationID) => {
            const rows = stores.incarnation(key.incarnation)
            for (const entry of await rows.outbox.list()) {
              if ((await rows.meta.loadSettlement(entry.seq)) !== null)
                await finaliseCertifiedAppInTransaction({ stores, key, seq: entry.seq, mutationID })
            }
            await rows.outbox.clear()
          },
          {
            administrative: true,
            async check(stores, unchangedGroupResult) {
              if ((await stores.incarnation(key.incarnation).outbox.list()).length === 0)
                return unchangedGroupResult(undefined)
            },
          },
        )
      },
      async events() {
        capability.assertRoot()
        return await access.read(key, async (stores) =>
          (await stores.incarnation(key.incarnation).meta.events()).filter(
            (event): event is AppStatusEvent =>
              event.kind === 'accepted' || event.kind === 'published' || event.kind === 'failed',
          ),
        )
      },
      async ackEvent(id) {
        capability.assertRoot()
        await access.write(key, (stores) => stores.incarnation(key.incarnation).meta.ackEvent(id), {
          async check(stores, unchangedGroupResult) {
            const event = (await stores.incarnation(key.incarnation).meta.events()).find(
              (event) => event.id === id,
            )
            if (event === undefined) return unchangedGroupResult(undefined)
            if (event.kind === 'group:fork' || event.kind === 'group:recovery-unavailable')
              throw new TypeError('App outbox cannot acknowledge a safety event')
          },
        })
      },
    },
  }
  const clock = groupDurableVersion(params.groups, key.groupID)
  for (const port of [ports.control, ports.anchor, ports.cursor, ports.outbox])
    bindDurableClock(clock, port)
  return ports
  async function remove(
    seq: number,
    outcome?: Parameters<GroupPersistencePorts['outbox']['remove']>[1],
  ): Promise<void> {
    const owned = copyStoredValue(outcome)
    const obligation = await access.read(key, (stores) =>
      stores.incarnation(key.incarnation).meta.loadSettlement(seq),
    )
    if (obligation !== null) {
      if (owned === undefined || owned.position !== obligation.sequenceID)
        throw new GroupStateConflictError('Certified entry requires its original occurrence')
      if (owned.incarnation !== key.incarnation || owned.topicID !== obligation.topicID)
        throw new GroupStateConflictError('Publication occurrence mismatch')
      const saved = await access.read(key, async (stores) =>
        (await stores.incarnation(key.incarnation).outbox.list()).find(
          (entry) => entry.seq === seq,
        ),
      )
      if (saved !== undefined && saved.lastAttempt?.segment !== owned.segment)
        throw new GroupStateConflictError('Publication occurrence mismatch')
      const capability = entryCapability(params.groups)
      if (capability === null) throw new GroupStateConflictError('Missing entry capability')
      return await capability.finaliseCertifiedApp(key, seq)
    }
    let entry: AppOutboxEntry | undefined
    await access.write(
      key,
      async (stores, mutationID) => {
        const rows = stores.incarnation(key.incarnation)
        if (entry === undefined) throw new GroupStateConflictError('Missing publication entry')
        if (owned !== undefined) {
          if (
            owned.incarnation !== key.incarnation ||
            entry.lastAttempt === null ||
            entry.lastAttempt.segment !== owned.segment ||
            entry.lastAttempt.topicID !== owned.topicID
          )
            throw new GroupStateConflictError('Publication occurrence mismatch')
          const status: AppStatusEvent = {
            ...key,
            id: statusEventID(mutationID, seq, 'published'),
            entry,
            kind: 'published',
            occurrence: owned,
          }
          await rows.meta.putEvents([status])
        }
        await rows.outbox.remove([seq])
      },
      {
        async check(stores, unchangedGroupResult) {
          const stored = (await stores.incarnation(key.incarnation).outbox.list()).find(
            (value) => value.seq === seq,
          )
          if (stored === undefined) return unchangedGroupResult(undefined)
          entry = stored
        },
      },
    )
  }
}
