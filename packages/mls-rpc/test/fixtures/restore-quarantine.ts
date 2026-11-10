import { randomIdentity } from '@kokuin/token'
import * as mls from '@kumiai/mls'
import { appFrameIdempotencyKey } from '@kumiai/rpc'
import { expect, vi } from 'vitest'

import { deviceEntryCapability } from '../../src/device-entry-capability.js'
import { entryCapability } from '../../src/entry-capability.js'
import { createMemoryDevicePersistence } from '../../src/memory-device-persistence.js'
import { emptyControl } from '../../src/memory-incarnation-stores.js'
import { createMemoryTransaction } from '../../src/memory-transaction.js'
import {
  decodeStoredValue,
  encodeStoredValue,
  physicalRecordKey,
  recordAAD,
  type StoredAddress,
} from '../../src/persistence-codec.js'
import type {
  AppOutboxEntry,
  GroupKey,
  MemoryStoreRows,
  MemoryTransaction,
  PendingAppFrame,
  TransactionalGroupEffects,
} from '../../src/persistence-types.js'
import { quarantineRestoredGroup } from '../../src/restore-quarantine.js'
import { memoryFaults } from '../../src/testing.js'
import { createDeterministicAtRestCodec } from './at-rest.js'
import { createAsyncLocalOwnershipContext } from './ownership-context.js'
import { installSeed, makeStorageSeed } from './storage-seed.js'

export const work = {
  id: 'declared-backup',
  stage: 'invalidate' as const,
  remainingGroups: ['restore-A', 'restore-B'],
}
export const keys = [
  { groupID: 'restore-A', incarnation: 1 },
  { groupID: 'restore-A', incarnation: 2 },
  { groupID: 'restore-B', incarnation: 1 },
] satisfies [GroupKey, GroupKey, GroupKey]
export function savedEntry(incarnation: number, seq: number): AppOutboxEntry {
  return {
    seq,
    protocol: 'chat',
    prc: 'posted',
    data: new Uint8Array([seq, 0, 255]),
    status: 'accepted',
    lastAttempt:
      seq === 9
        ? null
        : {
            incarnation,
            epoch: 0,
            floor: '3',
            attempts: 2,
            publishID: `publish-${seq}`,
            segment: 4,
            topicID: 'chat',
          },
  }
}
export async function restoreFixture(
  supplied: boolean,
  effects?: TransactionalGroupEffects<MemoryTransaction>,
  declared = true,
  mode: 'real-mls' | 'double' = 'double',
  hostRows: MemoryStoreRows = {},
) {
  const identity = randomIdentity()
  let db = createMemoryTransaction({ rows: hostRows })
  const atRest = createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(89) })
  const options = {
    get db() {
      return db
    },
    atRest,
    providerID: 'restore-provider',
    ownerDID: identity.id,
    effects,
    ownershipContext: supplied ? createAsyncLocalOwnershipContext() : undefined,
  }
  let device = createMemoryDevicePersistence(options)
  for (const key of keys) {
    const seed = await makeStorageSeed({
      id: key.groupID,
      incarnation: key.incarnation,
      epoch: 0,
      mode,
      identity,
    })
    const prior = await device.groups.loadTrust(key.groupID)
    if (prior !== null)
      seed.trust.spentEpochAuthenticators = [
        ...prior.spentEpochAuthenticators,
        ...seed.trust.spentEpochAuthenticators,
      ]
    await installSeed(device.groups, seed, crypto.randomUUID())
  }
  async function put(address: StoredAddress, value: unknown) {
    memoryFaults(db).forceCommittedRow(
      address.namespace,
      physicalRecordKey(address),
      await atRest.seal(encodeStoredValue(value), recordAAD(address)),
    )
  }
  async function get(address: StoredAddress) {
    const bytes = db.snapshot()[address.namespace]?.get(physicalRecordKey(address))
    if (bytes === undefined) return null
    if (!(bytes instanceof Uint8Array)) throw new Error('Unsealed fixture row')
    return decodeStoredValue(await atRest.open(bytes, recordAAD(address)))
  }
  const frame = {
    ...(keys[0] as GroupKey),
    id: 'saved-frame',
    topicID: 'chat',
    position: '10',
    segment: 4,
    protocol: 'chat',
    procedure: 'posted',
  }
  const pending: PendingAppFrame = {
    frame,
    payload: new Uint8Array([10, 20, 30]),
    senderDID: 'did:example:sender',
    epoch: 0,
    idempotencyKey: appFrameIdempotencyKey(frame),
  }
  for (const key of keys) {
    await put(
      {
        groupID: key.groupID,
        incarnation: null,
        namespace: 'checkpoints',
        recordID: `saved-history-${key.incarnation}`,
      },
      {
        kind: 'hold-history',
        id: `saved-history-${key.incarnation}`,
        key,
        halt: {
          eventID: `saved-halt-${key.incarnation}`,
          detectedAt: 900,
          evidence: {
            kind: 'unexplained-own-commit',
            epoch: 0,
            position: '2',
            digest: 'saved-digest',
          },
        },
        reportMutationID: 'saved-report',
      },
    )
    await put(
      { ...key, namespace: 'control', recordID: 'current' },
      {
        mutationID: 'restored-control',
        snapshot: {
          ...emptyControl(),
          outcomes: [{ id: 'saved-outcome', opID: 'saved-operation', at: 1000, kind: 'unknown' }],
          welcomes: [
            {
              opID: 'independent-welcome',
              welcome: new Uint8Array([40, 41]),
              recipients: ['did:example:recipient'],
            },
          ],
          controlHold: { reason: 'unsupported-version', position: null },
        },
      },
    )
    for (const seq of [7, 9]) {
      const entry = savedEntry(key.incarnation, seq)
      await put({ ...key, namespace: 'outbox', recordID: String(seq) }, entry)
      if (seq === 7)
        await put(
          { ...key, namespace: 'meta', recordID: JSON.stringify(['settlement', seq]) },
          {
            sequenceID: '10',
            attemptID: entry.lastAttempt?.publishID,
            topicID: 'chat',
            outcome: 'published',
          },
        )
    }
    await put(
      { ...key, namespace: 'meta', recordID: JSON.stringify(['event', 'unacked']) },
      { ...key, id: 'unacked', kind: 'accepted', entry: savedEntry(key.incarnation, 7) },
    )
  }
  // Restored terminal debt predates local drain. Private state and its projection agree.
  const key = keys[0] as GroupKey
  for (const [namespace, recordID] of [
    ['state', 'current'],
    ['meta', JSON.stringify(['state-version'])],
  ]) {
    const address = { ...key, namespace: namespace as string, recordID: recordID as string }
    const value = await get(address)
    await put(address, { ...(value as Record<string, unknown>), terminal: true })
  }
  await put({ ...key, namespace: 'pending', recordID: frame.id }, pending)
  async function declare(value: typeof work | null = work) {
    const before = await device.load()
    await device.transition(
      { mutationID: crypto.randomUUID(), expectedRevision: before.revision, group: null },
      (stores) => stores.restore.save(value),
    )
  }
  if (declared) await declare()
  const open = vi.spyOn(atRest, 'open')
  const sourceRestore = vi.spyOn(mls, 'restoreGroup')
  const network = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected restore network invocation'))
  sourceRestore.mockClear()
  network.mockClear()
  const privateOpens = () =>
    open.mock.calls.filter(([, aad]) => JSON.parse(new TextDecoder().decode(aad))[3] === 'state')
      .length
  const capability = () => {
    const value = entryCapability(device.groups)
    if (value === null) throw new Error('Missing group capability')
    return value
  }
  return {
    get db() {
      return db
    },
    atRest,
    identity,
    pending,
    open,
    sourceRestore,
    network,
    privateOpens,
    get,
    put,
    declare,
    capability,
    assertAuthority() {
      expect(deviceEntryCapability(device), 'registered private restore authority').toHaveProperty(
        'quarantineRestoredGroup',
      )
    },
    get device() {
      return device
    },
    reopen() {
      db = createMemoryTransaction({ rows: db.snapshot() })
      device = createMemoryDevicePersistence(options)
    },
    async quarantine(groupID = 'restore-A', workID = work.id) {
      const entry = deviceEntryCapability(device)
      expect(entry?.quarantineRestoredGroup, 'registered private restore authority').toBeTypeOf(
        'function',
      )
      await quarantineRestoredGroup({ persistence: device, groupID, workID })
    },
    async view(key: GroupKey) {
      return capability().read(key.groupID, async (reads) => ({
        life: await reads.lifetime(),
        entries: await reads.outbox(key.incarnation),
        events: await reads.events(key.incarnation),
        settlement: await reads.settlement(key.incarnation, 7),
        metadata: await reads.metadata(key.incarnation),
      }))
    },
  }
}
