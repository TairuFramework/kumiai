import { generateKeyPairSync } from 'node:crypto'
import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import { deriveBoundTopicID, deriveChainID } from '@kumiai/hub-chain'
import {
  commitInvite,
  commitLedgerEntries,
  confirmationTag,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  encodeGroupAnchor,
  exportGroupInfo,
  GroupHandle,
  joinGroupExternal,
  processWelcome,
  readHubAnchorKeys,
  removeMember,
  restoreGroupState,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import {
  buildLedgerCommit,
  createGroupMLS,
  createLedgerEntrySlot,
  createRotationSigner,
  GroupHandleConflictError,
  type GroupHandleRegistry,
  type RecoveryPolicy,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import { createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import { recoveryIdentity } from '@kumiai/rpc'
import { toB64U } from '@sozai/codec'
import { defineErrors } from '@sozai/error'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { encodeCommitRecord } from '../src/commit-record.js'
import { AnchorMismatchError, HubStoreMismatchError } from '../src/errors.js'
import {
  createDeviceGroupRegistry,
  type DeviceGroupRegistry,
  type StateChange,
} from '../src/group-registry.js'
import type { GroupRecord } from '../src/records.js'
import type { DeviceStorage } from '../src/storage.js'
import { type CommitFault, createUnconfirmedStorage } from './fixtures/unconfirmed-storage.js'

async function fixture(anchored = false, size = 0) {
  const unconfirmed = createUnconfirmedStorage(await createMemoryDeviceWorld().open())
  const hubKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x
  if (hubKey == null) throw new Error('Missing hub public key')
  const real = await createRealGroupFactory(
    createLedgerEntrySlot,
    anchored
      ? {
          hub: {
            genesisKey: new Uint8Array(Buffer.from(hubKey, 'base64url')),
            initialControllerKey: null,
          },
        }
      : {},
  )(size, 'registry-hooks')
  const { storage } = unconfirmed
  const group = real.committer.handle
  const record: GroupRecord = {
    groupID: group.groupID,
    revision: 0,
    status: 'active',
    membership: 0,
    anchored,
    anchor: encodeGroupAnchor(group.anchor),
    hubStoreID: anchored ? 'hub-store' : null,
    designatedHubURL: null,
    source: null,
    hubChange: null,
    installedPublishID: null,
    receipts: [],
  }
  await (await storage.device(storage.base)).groups.insert(record)
  const effects: Array<string> = []
  const changes: Array<StateChange> = []
  const joined: Array<string> = []
  let refuseJoin = false
  let refuse = false
  const device = createDeviceGroupRegistry({
    storage,
    runtime: createRuntime(),
    hooks: {
      joined: async (tx, event) => {
        await (await storage.device(tx)).hubs.setServerDID({
          hubURL: `https://joined-${event.snapshot.epoch}.example`,
          expected: null,
          serverDID: event.cause,
        })
        if (refuseJoin) throw new Error('join refused')
        storage.onCommit(tx, () => joined.push(event.cause))
      },
      stateChanged: async (tx, change) => {
        const port = await storage.device(tx)
        await port.hubs.setServerDID({
          hubURL: `https://effect-${change.after.epoch}.example`,
          expected: null,
          serverDID: change.cause,
        })
        if (refuse) throw new Error('hook refused')
        storage.onCommit(tx, () => {
          effects.push(change.cause)
          changes.push(change)
        })
      },
    },
  })
  await device.seed({ groupID: group.groupID, handle: group, cause: 'create' })
  const access = device.access(group.groupID)
  let candidate = group
  const token = await signLedgerEntry({
    identity: real.committer.identity,
    entry: {
      type: 'app.value',
      groupID: group.groupID,
      subject: real.committer.identity.id,
      value: 'changed',
    },
  })
  const pending = await buildLedgerCommit({
    identity: real.committer.identity,
    access,
    tokens: [token],
    options: {
      serializeJournal: ({ result }) => {
        candidate = result.newGroup
        return new Uint8Array([1, 2, 3])
      },
      adopt: async ({ result }) =>
        device.adoptOwn({
          groupID: group.groupID,
          handle: result.newGroup,
          publishID: 'publication',
          appData: new Uint8Array([9]),
        }),
    },
  })()
  return {
    real,
    storage,
    failCommit: unconfirmed.failCommit,
    faultReached: unconfirmed.faultReached,
    group,
    candidate,
    pending,
    device,
    effects,
    changes,
    joined,
    refuseJoin: (value: boolean) => {
      refuseJoin = value
    },
    refuse: (value: boolean) => {
      refuse = value
    },
  }
}

async function refuseCommit(
  storage: Awaited<ReturnType<typeof fixture>>['storage'],
  group: GroupHandle,
) {
  const { commitJournal } = await storage.group(storage.base, group.groupID)
  await commitJournal.put({
    publishID: 'refused',
    kind: 'ledger',
    commit: new Uint8Array([6]),
    expectedHead: null,
    epoch: Number(group.epoch),
    tokens: [],
    bodies: [],
    journal: new Uint8Array([7]),
  })
  await commitJournal.clear({ publishID: 'refused', outcome: 'refused' })
  return () => commitJournal.listRefused()
}

test('a recovery at the same epoch forgets the refused commits', async () => {
  const f = await fixture()
  const refused = await refuseCommit(f.storage, f.group)
  await f.device.access(f.group.groupID).replace({ next: f.group.clone(), guard: async () => {} })
  expect(await refused()).toEqual([])
  await f.device.registry.dispose()
})

for (const cause of ['ownCommit', 'recovery'] as const) {
  test(`${cause} installs atomically, rolls back a throwing hook, and retries once`, async () => {
    const f = await fixture()
    const before = await f.device.snapshot(f.group.groupID)
    f.refuse(true)
    const refused = await refuseCommit(f.storage, f.group)
    const install = () =>
      cause === 'ownCommit'
        ? f.pending.onAccepted()
        : f.device.access(f.group.groupID).replace({
            next: f.candidate,
            guard: async () => {},
          })
    await expect(install()).rejects.toThrow('hook refused')
    expect(await f.device.snapshot(f.group.groupID)).toEqual(before)
    expect(await refused()).toHaveLength(1)
    const row = await (await f.storage.store(f.storage.base)).get(f.group.groupID)
    expect(row?.deleted === false && row.serialized.epoch).toBe(before.epoch)
    expect(
      await (await f.storage.device(f.storage.base)).hubs.getServerDID(
        `https://effect-${Number(f.candidate.epoch)}.example`,
      ),
    ).toBeNull()
    f.refuse(false)
    await install()
    expect(await refused()).toEqual([])
    expect(f.effects).toEqual([cause])
    expect(f.changes[0]?.before).toEqual(before)
    expect(f.changes[0]?.after.epoch).toBe(Number(f.candidate.epoch))
    expect(f.changes[0]?.appData).toEqual(cause === 'ownCommit' ? new Uint8Array([9]) : undefined)
    expect((await f.device.snapshot(f.group.groupID)).epoch).toBe(Number(f.candidate.epoch))
    await f.device.registry.dispose()
  })
}

test('installing a sibling settles kept refused duties atomically and preserves other duties', async () => {
  const f = await fixture(true)
  const anchor = readHubAnchorKeys(f.group.anchor)
  if (anchor == null) throw new Error('Missing anchor')
  const signed = await createRotationSigner({ parent: f.group, child: f.candidate }).signRotation({
    chainID: deriveChainID(anchor.genesisKey),
    committerDID: f.real.committer.identity.id,
    commitTopic: deriveBoundTopicID({
      chainID: deriveChainID(anchor.genesisKey),
      tag: toB64U(crypto.getRandomValues(new Uint8Array(32))),
    }),
    expectedHead: null,
    publishID: 'refused',
  })
  const duty = {
    publishID: 'refused',
    audience: f.real.committer.identity.id,
    parentNodeID: toB64U(signed.parent),
    childNodeID: toB64U(signed.child),
    parentEpoch: Number(f.group.epoch),
    signerKey: null,
    signerIndex: 0,
    handover: null,
  }
  const { adoptionObligations } = await f.storage.group(f.storage.base, f.group.groupID)
  const other = { ...duty, publishID: 'other' }
  await adoptionObligations.put(duty)
  await adoptionObligations.put(other)
  const refused = await refuseCommit(f.storage, f.group)
  try {
    f.refuse(true)
    await expect(f.pending.onAccepted()).rejects.toThrow('hook refused')
    expect(await refused()).toHaveLength(1)
    expect(await adoptionObligations.list()).toEqual([duty, other])
    f.refuse(false)
    await f.pending.onAccepted()
    expect(await refused()).toEqual([])
    expect(await adoptionObligations.list()).toEqual([other])
  } finally {
    await f.device.registry.dispose()
  }
})

test('journal adoption verifies exact bytes, records the installed marker, and skips repeats', async () => {
  const f = await fixture()
  const journal = await (await f.storage.group(f.storage.base, f.group.groupID)).commitJournal
  await journal.put({
    publishID: 'publication',
    kind: 'ledger',
    commit: f.pending.commit,
    expectedHead: null,
    epoch: Number(f.group.epoch),
    tokens: [],
    bodies: [],
    journal: f.pending.journal,
  })
  const restore = async () => ({ handle: f.candidate, appData: new Uint8Array([4]) })
  await expect(
    f.device.adoptJournalled({ groupID: f.group.groupID, blob: new Uint8Array([8]), restore }),
  ).rejects.toThrow('journal')
  f.refuse(true)
  await expect(
    f.device.adoptJournalled({ groupID: f.group.groupID, blob: f.pending.journal, restore }),
  ).rejects.toThrow('hook refused')
  expect(
    (await (await f.storage.device(f.storage.base)).groups.get(f.group.groupID))
      ?.installedPublishID,
  ).toBeNull()
  expect(f.effects).toEqual([])
  f.refuse(false)
  await f.device.adoptJournalled({ groupID: f.group.groupID, blob: f.pending.journal, restore })
  await f.device.adoptJournalled({ groupID: f.group.groupID, blob: f.pending.journal, restore })
  expect(f.effects).toEqual(['ownCommit'])
  expect(
    (await (await f.storage.device(f.storage.base)).groups.get(f.group.groupID))
      ?.installedPublishID,
  ).toBe('publication')
  await f.device.registry.dispose()
})

test('a save without a handle cannot advance the epoch', async () => {
  const f = await fixture()
  await expect(
    f.storage.withTransaction(f.storage.base, async (tx) => {
      await f.device.stateHooks.afterSave?.(tx, {
        groupID: f.group.groupID,
        epoch: Number(f.group.epoch) + 1,
        stateVersion: 1,
        epochAdvanced: true,
        ledgerChanged: false,
      })
    }),
  ).rejects.toThrow('handle')
  expect(serializeGroupState(f.group).epoch).toBe(Number(f.group.epoch))
  await f.device.registry.dispose()
})

for (const path of ['recovery', 'seed'] as const) {
  test(`${path} refuses a different retained anchor`, async () => {
    const f = await fixture()
    const other = await createRealGroupFactory(createLedgerEntrySlot)(0, f.group.groupID)
    const handle = other.committer.handle
    const install =
      path === 'recovery'
        ? f.device.access(f.group.groupID).replace({ next: handle, guard: async () => {} })
        : f.device.seed({ groupID: f.group.groupID, handle: handle, cause: 'rejoin' })
    await expect(install).rejects.toThrow('anchor')
    expect(f.effects).toEqual([])
    await f.device.registry.dispose()
  })
}

test('two saves in the same transaction compare against the last installed snapshot', async () => {
  const f = await fixture()
  await f.storage.withTransaction(f.storage.base, async (tx) => {
    await f.device.registry.replaceHandle({
      groupID: f.group.groupID,
      handle: f.candidate,
      scope: tx,
    })
    await f.device.registry.replaceHandle({
      groupID: f.group.groupID,
      handle: f.candidate,
      scope: tx,
    })
    expect((await f.device.snapshot(f.group.groupID)).epoch).toBe(Number(f.group.epoch))
  })
  expect(f.effects).toEqual(['remoteCommit'])
  await f.device.registry.dispose()
})

test('sender reservations and unchanged saves produce no app effect', async () => {
  const f = await fixture()
  await f.device
    .access(f.group.groupID)
    .mutate((handle, persist) => handle.reserveHandshakeGeneration(persist))
  await f.device.registry.encrypt({
    groupID: f.group.groupID,
    plaintext: new Uint8Array([1]),
  })
  expect(f.effects).toEqual([])
  await f.device.registry.dispose()
})

test('an epoch-changing checkpoint is refused even inside the final save transaction', async () => {
  const f = await fixture()
  await expect(
    f.storage.withTransaction(f.storage.base, (tx) =>
      f.device.registry.withHandleReplacing({
        groupID: f.group.groupID,
        scope: tx,
        fn: async (_working, persist) => {
          await persist(f.candidate)
          return { result: undefined, updated: f.candidate }
        },
      }),
    ),
  ).rejects.toThrow('Control state save requires a handle')
  expect(f.effects).toEqual([])
  const row = await (await f.storage.store(f.storage.base)).get(f.group.groupID)
  expect(row?.deleted === false && row.serialized.epoch).toBe(Number(f.group.epoch))
  await f.device.registry.dispose()
})

test('a rejoin runs joined atomically and emits no stateChanged effect', async () => {
  const f = await fixture()
  f.refuseJoin(true)
  const seed = () =>
    f.device.seed({
      groupID: f.group.groupID,
      handle: f.candidate,
      cause: 'rejoin',
      appData: new Uint8Array([5]),
    })
  await expect(seed()).rejects.toThrow('join refused')
  expect((await f.device.snapshot(f.group.groupID)).epoch).toBe(Number(f.group.epoch))
  expect(
    await (await f.storage.device(f.storage.base)).hubs.getServerDID(
      `https://joined-${Number(f.candidate.epoch)}.example`,
    ),
  ).toBeNull()
  f.refuseJoin(false)
  await seed()
  expect(f.joined).toEqual(['create', 'rejoin'])
  expect(f.effects).toEqual([])
  await f.device.registry.dispose()
})

for (const path of ['recovery', 'seed'] as const) {
  test(`${path} refuses a different anchored hub store`, async () => {
    const f = await fixture(true)
    const records = (await f.storage.device(f.storage.base)).groups
    const record = await records.get(f.group.groupID)
    if (record == null) throw new Error('Missing fixture record')
    await records.replace({
      ...record,
      source: {
        logSource: 'hub:other-store',
        hubURL: 'https://hub.example',
        hubStoreID: 'other-store',
      },
    })
    const install =
      path === 'recovery'
        ? f.device.access(f.group.groupID).replace({ next: f.candidate, guard: async () => {} })
        : f.device.seed({ groupID: f.group.groupID, handle: f.candidate, cause: 'rejoin' })
    await expect(install).rejects.toThrow('hub store')
    expect(f.effects).toEqual([])
    await f.device.registry.dispose()
  })
}

test('a recovery guard and precondition run within the installing transaction', async () => {
  const f = await fixture()
  let guarded = false
  await expect(
    f.device
      .access(f.group.groupID, {
        precondition: () => async (tx) => {
          expect(f.storage.isTransactionBound(tx)).toBe(true)
          return false
        },
      })
      .replace({
        next: f.candidate,
        guard: async (live) => {
          expect(live.epoch).toBe(f.group.epoch)
          guarded = true
        },
      }),
  ).rejects.toThrow('refused')
  expect(guarded).toBe(true)
  expect(f.effects).toEqual([])
  await f.device.registry.dispose()
})

test('a same-epoch ledger final save reports bootstrap and rolls back a throwing hook', async () => {
  const f = await fixture()
  const partial = await restoreGroupState({
    serialized: { ...serializeGroupState(f.candidate), ledgerEntries: '[]' },
  })
  await f.device.seed({ groupID: partial.groupID, handle: partial, cause: 'rejoin' })
  const before = await f.device.snapshot(partial.groupID)
  const tokens = await f.candidate.getLedger()
  const install = () =>
    f.device.access(partial.groupID).mutate(async (working, persist) => {
      await working.bootstrapLedger({ tokens, persist })
    })
  f.refuse(true)
  await expect(install()).rejects.toThrow('hook refused')
  expect(await f.device.snapshot(partial.groupID)).toEqual(before)
  f.refuse(false)
  await install()
  expect(f.effects).toEqual(['ledgerBootstrap'])
  expect(f.changes[0]?.before).toEqual(before)
  expect(f.changes[0]?.after.epoch).toBe(before.epoch)
  expect(f.changes[0]?.ledgerEntries).toHaveLength(1)
  await f.device.registry.dispose()
})

test('a base-scope save with no control changes needs no transaction', async () => {
  const f = await fixture()
  const info = {
    groupID: f.group.groupID,
    epoch: Number(f.group.epoch),
    stateVersion: 1,
    epochAdvanced: false,
    ledgerChanged: false,
  }
  expect(f.device.stateHooks.saveNeedsTransaction?.(f.storage.base, info)).toBe(false)
  await f.device.stateHooks.beforeSave?.(f.storage.base, info)
  await f.device.stateHooks.afterSave?.(f.storage.base, info)
  expect(f.effects).toEqual([])
  await f.device.registry.dispose()
})

for (const refuse of [false, true]) {
  test(`remote application with a ${refuse ? 'throwing' : 'successful'} hook uses device access`, async () => {
    const real = await createRealGroupFactory(createLedgerEntrySlot)(1, 'remote-origin')
    const member = real.members[0]
    if (member == null) throw new Error('Missing recipient')
    const group = member.handle
    const storage = await createMemoryDeviceWorld().open()
    await (await storage.device(storage.base)).groups.insert({
      groupID: group.groupID,
      revision: 0,
      status: 'active',
      membership: 0,
      anchored: false,
      anchor: encodeGroupAnchor(group.anchor),
      hubStoreID: null,
      designatedHubURL: null,
      source: null,
      hubChange: null,
      installedPublishID: null,
      receipts: [],
    })
    const effects: Array<StateChange> = []
    let rejectHook = refuse
    const device = createDeviceGroupRegistry({
      storage,
      runtime: createRuntime(),
      hooks: {
        stateChanged: async (tx, change) => {
          if (rejectHook) throw new Error('hook refused')
          storage.onCommit(tx, () => effects.push(change))
        },
      },
    })
    await device.seed({ groupID: group.groupID, handle: group, cause: 'join' })
    const token = await signLedgerEntry({
      identity: real.committer.identity,
      entry: {
        type: 'app.remote',
        groupID: group.groupID,
        subject: real.committer.identity.id,
        value: 'remote',
      },
    })
    const built = await commitLedgerEntries({
      group: real.committer.handle,
      identity: real.committer.identity,
      tokens: [token],
    })
    const before = await device.snapshot(group.groupID)
    const refused = await refuseCommit(storage, group)
    const install = () =>
      device
        .access(group.groupID, { resolveLedgerEntries: async () => [token] })
        .mutate(async (working, persist) => {
          await working.processMessage({
            message: built.commitMessage,
            resolveCarriedTokens: async () => built.carriedTokens,
            persist,
          })
        })
    if (refuse) {
      await expect(install()).rejects.toThrow('hook refused')
      expect(await device.snapshot(group.groupID)).toEqual(before)
      expect(effects).toEqual([])
      expect(await refused()).toHaveLength(1)
      rejectHook = false
    }
    await install()
    expect(await refused()).toEqual([])
    expect(effects).toHaveLength(1)
    expect(effects[0]?.cause).toBe('remoteCommit')
    expect(effects[0]?.before).toEqual(before)
    expect(effects[0]?.after.epoch).toBe(Number(built.newGroup.epoch))
    expect(effects[0]?.appData).toBeUndefined()
    await device.registry.dispose()
  })
}

for (const kind of ['remoteCommit', 'ledgerBootstrap', 'selfRemoval'] as const) {
  test(`${kind} keeps state and app effects together at every durable boundary`, async () => {
    const real = await createRealGroupFactory(createLedgerEntrySlot)(
      kind === 'ledgerBootstrap' ? 0 : 1,
      `crash-${kind}`,
    )
    const member = kind === 'ledgerBootstrap' ? real.committer : real.members[0]
    if (member == null) throw new Error('Missing recipient')
    if (kind === 'selfRemoval') {
      const created = await createGroup({
        identity: real.committer.identity,
        groupID: member.handle.groupID,
        now: Date.now,
      })
      const bundle = await createKeyPackageBundle({ identity: member.identity, now: Date.now })
      const { invite } = await createInvite({
        group: created.group,
        identity: real.committer.identity,
        recipientDID: member.identity.id,
        permission: 'admin',
      })
      const joined = await commitInvite({
        group: created.group,
        identity: real.committer.identity,
        invite,
        keyPackage: bundle.publicPackage,
        now: Date.now,
      })
      real.committer.handle = joined.newGroup
      member.handle = (
        await processWelcome({
          identity: member.identity,
          invite: joined.invite,
          welcome: joined.welcomeMessage,
          keyPackageBundle: bundle,
        })
      ).group
    }
    const token = await signLedgerEntry({
      identity: real.committer.identity,
      entry: {
        type: 'app.crash',
        groupID: member.handle.groupID,
        subject: real.committer.identity.id,
        value: 'durable',
      },
    })
    const leafIndex = real.committer.handle.findMemberLeafIndex(member.identity.id)
    if (leafIndex == null) throw new Error('Missing leaf')
    const demotion =
      kind === 'selfRemoval'
        ? await signLedgerEntry({
            identity: real.committer.identity,
            entry: {
              type: 'kumiai.role',
              groupID: member.handle.groupID,
              subject: member.identity.id,
              value: 'member',
            },
          })
        : undefined
    const built =
      kind === 'selfRemoval'
        ? await removeMember({
            group: real.committer.handle,
            identity: real.committer.identity,
            leafIndex,
            ledgerEntries: demotion == null ? [] : [demotion],
          })
        : await commitLedgerEntries({
            group: real.committer.handle,
            identity: real.committer.identity,
            tokens: [token],
          })
    const ownToken = await signLedgerEntry({
      identity: member.identity,
      entry: {
        type: 'app.own',
        groupID: member.handle.groupID,
        subject: member.identity.id,
        value: true,
      },
    })
    const own =
      kind === 'selfRemoval'
        ? await commitLedgerEntries({
            group: member.handle.clone(),
            identity: member.identity,
            tokens: [ownToken],
          })
        : undefined
    const initial =
      kind !== 'ledgerBootstrap'
        ? serializeGroupState(member.handle)
        : { ...serializeGroupState(built.newGroup), ledgerEntries: '[]' }
    let boundaries = 0
    for (let boundary = 0; boundary <= boundaries; boundary++) {
      const world = createMemoryDeviceWorld()
      const base = await world.open()
      const crash = createCrashingStorage(base)
      const storage = crash.storage
      const group = await restoreGroupState({ serialized: structuredClone(initial) })
      await (await storage.device(storage.base)).groups.insert({
        groupID: group.groupID,
        revision: 0,
        status: 'active',
        membership: 0,
        anchored: false,
        anchor: encodeGroupAnchor(group.anchor),
        hubStoreID: null,
        designatedHubURL: null,
        source: null,
        hubChange: null,
        installedPublishID: null,
        receipts: [],
      })
      const device = createDeviceGroupRegistry({
        storage,
        runtime: createRuntime(),
        hooks: {
          stateChanged: async (tx, change) => {
            expect(change.cause).toBe(kind === 'selfRemoval' ? 'ledgerBootstrap' : kind)
            if (kind === 'selfRemoval') expect(change.selfRemoved).toBe(true)
            await (await storage.device(tx)).hubs.setServerDID({
              hubURL: 'https://effect.example',
              expected: null,
              serverDID: kind,
            })
          },
        },
      })
      await device.seed({ groupID: group.groupID, handle: group, cause: 'join' })
      if (own != null)
        await (await storage.group(storage.base, group.groupID)).commitJournal.put({
          publishID: 'open-own',
          expectedHead: null,
          epoch: Number(group.epoch),
          commit: own.commitMessage,
          tokens: own.carriedTokens,
          bodies: [ownToken],
          kind: 'ledger',
          journal: encodeCommitRecord({
            kind: 'ledger',
            candidate: serializeGroupState(own.newGroup),
            added: [],
            removed: [],
          }),
        })
      const before = crash.writes()
      if (boundary > 0) crash.crashAfter(boundary)
      const operation = device
        .access(group.groupID, {
          resolveLedgerEntries: async () => [...built.newGroup.ledgerTokens],
        })
        .mutate(async (working, persist) => {
          if (kind !== 'ledgerBootstrap')
            await working.processMessage({
              message: built.commitMessage,
              resolveCarriedTokens: async () => built.carriedTokens,
              persist,
            })
          else await working.bootstrapLedger({ tokens: await built.newGroup.getLedger(), persist })
        })
      if (boundary === 0) {
        await operation
        boundaries = crash.writes() - before
        await device.registry.dispose()
      } else await expect(operation).rejects.toThrow('crash')
      const reopened = await world.open()
      const row = await (await reopened.store(reopened.base)).get(group.groupID)
      if (row == null || row.deleted) throw new Error('Missing durable state')
      const effect = await (await reopened.device(reopened.base)).hubs.getServerDID(
        'https://effect.example',
      )
      const installed =
        kind === 'selfRemoval'
          ? (await (await reopened.device(reopened.base)).groups.get(group.groupID))?.status ===
            'removed'
          : kind === 'remoteCommit'
            ? row.serialized.epoch === Number(built.newGroup.epoch)
            : row.serialized.ledgerEntries !== '[]'
      expect(installed).toBe(effect === kind)
      if (kind === 'selfRemoval') {
        expect(
          (await (await reopened.device(reopened.base)).groups.get(group.groupID))?.status,
        ).toBe(installed ? 'removed' : 'active')
        expect(
          await (await reopened.group(reopened.base, group.groupID)).commitJournal.get(),
        ).not.toBeNull()
      }
      const restored = createDeviceGroupRegistry({ storage: reopened, runtime: createRuntime() })
      expect((await restored.snapshot(group.groupID)).epoch).toBe(row.serialized.epoch)
      await restored.registry.dispose()
    }
    expect(boundaries).toBe(1)
  }, 30_000)
}

test('durable message opens use no storage transaction or lifecycle hook', async () => {
  const real = await createRealGroupFactory(createLedgerEntrySlot)(1, 'silent-open')
  const recipient = real.members[0]
  if (recipient == null) throw new Error('Missing recipient')
  const storage = await createMemoryDeviceWorld().open()
  const handle = recipient.handle
  await (await storage.device(storage.base)).groups.insert({
    groupID: handle.groupID,
    revision: 0,
    status: 'active',
    membership: 0,
    anchored: false,
    anchor: encodeGroupAnchor(handle.anchor),
    hubStoreID: null,
    designatedHubURL: null,
    source: null,
    hubChange: null,
    installedPublishID: null,
    receipts: [],
  })
  const changed = vi.fn()
  const device = createDeviceGroupRegistry({
    storage,
    runtime: createRuntime(),
    hooks: { stateChanged: changed },
  })
  await device.seed({ groupID: handle.groupID, handle, cause: 'join' })
  const transaction = vi.spyOn(storage, 'withTransaction')
  const before = vi.spyOn(device.stateHooks, 'beforeSave')
  const after = vi.spyOn(device.stateHooks, 'afterSave')
  const message = await real.committer.handle.encrypt({ plaintext: new Uint8Array([5]) })
  const access = device.access(handle.groupID)
  const opened = await access.open({
    fn: (group, persist) =>
      group.decryptStaged({
        message,
        opts: {},
        persist: (state, result) =>
          persist(state, {
            payload: result.payload,
            senderDID: result.senderDID,
            frame: { id: 'silent', topicID: 'topic', protocol: 'app', segment: 0, position: '1' },
          }),
      }),
    persistOpened: async () => {
      throw new Error('Registry must own durable opens')
    },
  })
  expect(opened.payload).toEqual(new Uint8Array([5]))
  expect(transaction).not.toHaveBeenCalled()
  expect(before).not.toHaveBeenCalled()
  expect(after).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
  await device.registry.dispose()
})

for (const kind of ['remoteCommit', 'ledgerBootstrap'] as const) {
  for (const mismatch of ['anchor', 'store'] as const) {
    test(`${kind} refuses a retained ${mismatch} mismatch through device access`, async () => {
      const publicKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x
      if (publicKey == null) throw new Error('Missing public key')
      const real = await createRealGroupFactory(createLedgerEntrySlot, {
        hub: {
          genesisKey: new Uint8Array(Buffer.from(publicKey, 'base64url')),
          initialControllerKey: null,
        },
      })(kind === 'remoteCommit' ? 1 : 0, `${kind}-${mismatch}`)
      const member = kind === 'remoteCommit' ? real.members[0] : real.committer
      if (member == null) throw new Error('Missing recipient')
      const token = await signLedgerEntry({
        identity: real.committer.identity,
        entry: {
          type: 'app.validation',
          groupID: member.handle.groupID,
          subject: real.committer.identity.id,
          value: 'changed',
        },
      })
      const built = await commitLedgerEntries({
        group: real.committer.handle,
        identity: real.committer.identity,
        tokens: [token],
      })
      const handle =
        kind === 'remoteCommit'
          ? member.handle
          : await restoreGroupState({
              serialized: { ...serializeGroupState(built.newGroup), ledgerEntries: '[]' },
            })
      const storage = await createMemoryDeviceWorld().open()
      const records = (await storage.device(storage.base)).groups
      const record: GroupRecord = {
        groupID: handle.groupID,
        revision: 0,
        status: 'active',
        membership: 0,
        anchored: true,
        anchor: encodeGroupAnchor(handle.anchor),
        hubStoreID: 'expected',
        designatedHubURL: null,
        source: null,
        hubChange: null,
        installedPublishID: null,
        receipts: [],
      }
      await records.insert(record)
      const changed = vi.fn()
      const device = createDeviceGroupRegistry({
        storage,
        runtime: createRuntime(),
        hooks: { stateChanged: changed },
      })
      await device.seed({ groupID: handle.groupID, handle, cause: 'join' })
      await records.replace(
        mismatch === 'anchor'
          ? { ...record, anchor: new Uint8Array([0]) }
          : {
              ...record,
              source: {
                logSource: 'hub:other',
                hubURL: 'https://hub.example',
                hubStoreID: 'other',
              },
            },
      )
      const before = await device.snapshot(handle.groupID)
      const installing = device
        .access(handle.groupID, { resolveLedgerEntries: async () => [token] })
        .mutate(async (working, persist) => {
          if (kind === 'remoteCommit')
            await working.processMessage({
              message: built.commitMessage,
              resolveCarriedTokens: async () => built.carriedTokens,
              persist,
            })
          else await working.bootstrapLedger({ tokens: await built.newGroup.getLedger(), persist })
        })
      await expect(installing).rejects.toBeInstanceOf(
        mismatch === 'anchor' ? AnchorMismatchError : HubStoreMismatchError,
      )
      expect(await device.snapshot(handle.groupID)).toEqual(before)
      expect(changed).not.toHaveBeenCalled()
      await device.registry.dispose()
    })
  }
}

const StorageErrors = defineErrors('ST', { WRITE_INTERRUPTED: 'outcomeUnknown' })

for (const fault of ['rolled back', 'applied'] satisfies Array<CommitFault>)
  test.each([
    ['a coded error', () => StorageErrors.create('WRITE_INTERRUPTED')],
    ['a plain error', () => Object.assign(new Error('closed'), { code: 'CONNECTION_CLOSED' })],
  ])(`memory follows storage when a commit is ${fault} and rejects with %s`, async (_, error) => {
    const f = await fixture()
    const { groupID } = f.group
    const failure = error()
    const installed = Number(fault === 'applied' ? f.candidate.epoch : f.group.epoch)
    f.failCommit(fault, failure)
    await expect(f.pending.onAccepted()).rejects.toBe(failure)
    expect(f.faultReached()).toBe(true)
    expect((await f.device.snapshot(groupID)).epoch).toBe(installed)
    expect(await f.device.registry.readHandle({ groupID, fn: ({ epoch }) => Number(epoch) })).toBe(
      installed,
    )
    expect(f.device.registry.groupEpoch(groupID)).toBe(installed)
    await f.pending.onAccepted()
    const row = await (await f.storage.store(f.storage.base)).get(groupID)
    expect(row?.deleted === false && row.serialized.epoch).toBe(Number(f.candidate.epoch))
    expect((await f.device.snapshot(groupID)).epoch).toBe(Number(f.candidate.epoch))
    expect(f.effects).toEqual(fault === 'applied' ? [] : ['ownCommit'])
    await f.device.registry.dispose()
  })

test('a base save works after the cached state was dropped', async () => {
  const f = await fixture()
  const { groupID } = f.group
  f.failCommit('applied', new Error('closed'))
  await expect(f.pending.onAccepted()).rejects.toThrow('closed')
  expect(f.faultReached()).toBe(true)
  await f.device.registry.withHandleReplacing({
    groupID,
    fn: async (handle) => ({ result: undefined, updated: handle }),
  })
  expect((await f.device.snapshot(groupID)).epoch).toBe(Number(f.candidate.epoch))
  await f.device.registry.dispose()
})

test('work holding the old handle cannot replace a state whose commit was unconfirmed', async () => {
  const f = await fixture()
  const { groupID } = f.group
  const reading = Promise.withResolvers<void>()
  const read = Promise.withResolvers<void>()
  const reader = f.device.registry.readHandle({
    groupID,
    fn: async (handle) => {
      reading.resolve()
      await read.promise
      return Number(handle.epoch)
    },
  })
  const writing = Promise.withResolvers<void>()
  const write = Promise.withResolvers<void>()
  const writer = f.device.registry
    .withHandleReplacing({
      groupID,
      fn: async (handle) => {
        writing.resolve()
        await write.promise
        return { result: undefined, updated: handle }
      },
    })
    .catch((error: unknown) => error)
  await Promise.all([reading.promise, writing.promise])
  f.failCommit('applied', new Error('closed'))
  await expect(f.pending.onAccepted()).rejects.toThrow('closed')
  expect(f.faultReached()).toBe(true)
  read.resolve()
  write.resolve()
  expect(await reader).toBe(Number(f.group.epoch))
  expect(await writer).toBeInstanceOf(GroupHandleConflictError)
  const queued = f.device.registry.withHandleReplacing({
    groupID,
    fn: async (handle) => ({ result: Number(handle.epoch), updated: handle }),
  })
  expect(await queued).toBe(Number(f.candidate.epoch))
  const row = await (await f.storage.store(f.storage.base)).get(groupID)
  expect(row?.deleted === false && row.serialized.epoch).toBe(Number(f.candidate.epoch))
  expect((await f.device.snapshot(groupID)).epoch).toBe(Number(f.candidate.epoch))
  await f.device.registry.dispose()
})

type SendDuringCommitParams<TScope> = {
  storage: DeviceStorage<TScope>
  registry: GroupHandleRegistry<TScope>
  groupID: string
  until: Promise<unknown>
}

async function sendDuringCommit<TScope>({
  storage,
  registry,
  groupID,
  until,
}: SendDuringCommitParams<TScope>) {
  const plaintext = new Uint8Array([1])
  await registry.encrypt({ groupID, plaintext })
  const transaction = storage.withTransaction.bind(storage)
  const sent = Promise.withResolvers<void>()
  vi.spyOn(storage, 'withTransaction').mockImplementationOnce((scope, fn) =>
    transaction(scope, async (tx) => {
      const result = await fn(tx)
      const entered = Promise.withResolvers<void>()
      const encrypt = GroupHandle.prototype.encrypt
      vi.spyOn(GroupHandle.prototype, 'encrypt').mockImplementationOnce(async function (
        this: GroupHandle,
        message,
      ) {
        entered.resolve()
        await until
        return encrypt.call(this, message)
      })
      const send = registry.encrypt({ groupID, plaintext })
      send.then(() => sent.resolve(), sent.reject)
      await entered.promise
      return result
    }),
  )
  return { sent: sent.promise }
}

test('a snapshot read while an unconfirmed state reloads is not kept', async () => {
  const f = await fixture()
  const { groupID } = f.group
  const { registry } = f.device
  const reload = vi.spyOn(registry, 'reload')
  const resume = Promise.withResolvers<void>()
  const { sent } = await sendDuringCommit({
    storage: f.storage,
    registry,
    groupID,
    until: resume.promise,
  })
  f.failCommit('applied', new Error('closed'))
  await expect(f.pending.onAccepted()).rejects.toThrow('closed')
  expect(f.faultReached()).toBe(true)
  const during = f.device.snapshot(groupID)
  resume.resolve()
  await Promise.all([sent, during])
  await reload.mock.results[0]?.value.dropped
  expect((await f.device.snapshot(groupID)).epoch).toBe(Number(f.candidate.epoch))
  await registry.dispose()
})

test.each(['unconfirmed', 'confirmed'])(
  'a snapshot that ends after a commit is not kept (%s)',
  async (commit) => {
    const f = await fixture()
    const { groupID } = f.group
    const { registry } = f.device
    f.failCommit('rolled back', new Error('refused'))
    await expect(f.pending.onAccepted()).rejects.toThrow('refused')
    expect(f.faultReached()).toBe(true)
    const read = registry.readHandle.bind(registry)
    const reading = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    vi.spyOn(registry, 'readHandle').mockImplementationOnce(({ fn, ...params }) =>
      read({
        ...params,
        fn: async (handle) => {
          reading.resolve()
          await resume.promise
          return fn(handle)
        },
      }),
    )
    const late = f.device.snapshot(groupID)
    await reading.promise
    if (commit === 'unconfirmed') {
      f.failCommit('applied', new Error('closed'))
      await expect(f.pending.onAccepted()).rejects.toThrow('closed')
      expect(f.faultReached()).toBe(true)
    } else await f.pending.onAccepted()
    resume.resolve()
    expect((await late).epoch).toBe(Number(f.group.epoch))
    expect((await f.device.snapshot(groupID)).epoch).toBe(Number(f.candidate.epoch))
    await registry.dispose()
  },
)

test('a send may wait for the transaction whose rejection reloads its group', async () => {
  const f = await fixture()
  const { groupID } = f.group
  const { registry } = f.device
  const reload = vi.spyOn(registry, 'reload')
  const rejected = Promise.withResolvers<void>()
  const { sent } = await sendDuringCommit({
    storage: f.storage,
    registry,
    groupID,
    until: rejected.promise,
  })
  f.failCommit('applied', new Error('closed'))
  await expect(f.pending.onAccepted().finally(rejected.resolve)).rejects.toThrow('closed')
  expect(f.faultReached()).toBe(true)
  await sent
  await reload.mock.results[0]?.value.dropped
  expect((await f.device.snapshot(groupID)).epoch).toBe(Number(f.candidate.epoch))
  await registry.dispose()
})

const noGuard = async () => {}

type EpochsOfParams<TScope> = {
  group: GroupHandle
  storage: DeviceStorage<TScope>
  device: DeviceGroupRegistry<TScope>
}

async function epochsOf<TScope>(f: EpochsOfParams<TScope>) {
  const { groupID } = f.group
  const row = await (await f.storage.store(f.storage.base)).get(groupID)
  return {
    stored: row?.deleted === false ? row.serialized.epoch : null,
    held: await f.device.registry.readHandle({ groupID, fn: (live) => Number(live.epoch) }),
    snapshot: (await f.device.snapshot(groupID)).epoch,
  }
}

const sameEpochs = (epoch: number) => ({ stored: epoch, held: epoch, snapshot: epoch })

test('a precondition runs in the installing transaction, for its handle only', async () => {
  const f = await fixture()
  const access = f.device.access(f.group.groupID)
  const held = Number(f.group.epoch)
  const precondition = vi.fn(async (tx: typeof f.storage.base, _next: GroupHandle) => {
    expect(f.storage.isTransactionBound(tx)).toBe(true)
    return false
  })
  access.withPrecondition(f.candidate, precondition)
  await expect(access.replace({ next: f.candidate, guard: noGuard })).rejects.toMatchObject({
    reason: 'GROUP_REPLACEMENT_REFUSED',
  })
  expect(precondition).toHaveBeenCalledTimes(1)
  expect(precondition.mock.calls[0]?.[1]).toBe(f.candidate)
  expect(await epochsOf(f)).toEqual(sameEpochs(held))
  expect(f.effects).toEqual([])
  await access.replace({ next: f.candidate.clone(), guard: noGuard })
  expect(precondition).toHaveBeenCalledTimes(1)
  expect(await epochsOf(f)).toEqual(sameEpochs(held + 1))
  expect(f.effects).toEqual(['recovery'])
  await f.device.registry.dispose()
})

test("the host's own precondition and the added one must both pass", async () => {
  const f = await fixture()
  const calls: Array<string> = []
  const passes = { host: false, added: true }
  const access = f.device.access(f.group.groupID, {
    precondition: () => async () => {
      calls.push('host')
      return passes.host
    },
  })
  access.withPrecondition(f.candidate, async () => {
    calls.push('added')
    return passes.added
  })
  const replace = () =>
    access.replace({
      next: f.candidate,
      guard: async () => {
        calls.push('guard')
      },
    })
  await expect(replace()).rejects.toThrow('refused')
  expect(calls.splice(0)).toEqual(['guard', 'host'])
  passes.host = true
  passes.added = false
  await expect(replace()).rejects.toThrow('refused')
  expect(calls.splice(0)).toEqual(['guard', 'host', 'added'])
  expect(await epochsOf(f)).toEqual(sameEpochs(Number(f.group.epoch)))
  passes.added = true
  await replace()
  expect(calls).toEqual(['guard', 'host', 'added'])
  expect(await epochsOf(f)).toEqual(sameEpochs(Number(f.candidate.epoch)))
  await f.device.registry.dispose()
})

test('a throwing precondition changes nothing and surfaces its error', async () => {
  const f = await fixture()
  const access = f.device.access(f.group.groupID)
  const hubURL = 'https://precondition.example'
  const failure = new Error('precondition failed')
  let fail = true
  access.withPrecondition(f.candidate, async (tx) => {
    const { hubs } = await f.storage.device(tx)
    await hubs.setServerDID({ hubURL, expected: null, serverDID: 'written' })
    if (fail) throw failure
    return true
  })
  const written = async () => (await f.storage.device(f.storage.base)).hubs.getServerDID(hubURL)
  await expect(access.replace({ next: f.candidate, guard: noGuard })).rejects.toBe(failure)
  expect(await written()).toBeNull()
  expect(await epochsOf(f)).toEqual(sameEpochs(Number(f.group.epoch)))
  expect(f.effects).toEqual([])
  fail = false
  await access.replace({ next: f.candidate, guard: noGuard })
  expect(await written()).toBe('written')
  expect(await epochsOf(f)).toEqual(sameEpochs(Number(f.candidate.epoch)))
  await f.device.registry.dispose()
})

test('a handle behind the held one is refused and the precondition leaves no writes', async () => {
  const f = await fixture()
  const access = f.device.access(f.group.groupID)
  const behind = await access.read((live) => live.clone())
  await access.replace({ next: f.candidate, guard: noGuard })
  const hubURL = 'https://behind.example'
  const precondition = vi.fn(async (tx: typeof f.storage.base) => {
    const { hubs } = await f.storage.device(tx)
    await hubs.setServerDID({ hubURL, expected: null, serverDID: 'written' })
    return true
  })
  access.withPrecondition(behind, precondition)
  await expect(access.replace({ next: behind, guard: noGuard })).rejects.toMatchObject({
    reason: 'GROUP_REPLACEMENT_REFUSED',
  })
  expect(precondition).toHaveBeenCalledTimes(1)
  expect(await (await f.storage.device(f.storage.base)).hubs.getServerDID(hubURL)).toBeNull()
  expect(await epochsOf(f)).toEqual(sameEpochs(Number(f.candidate.epoch)))
  await f.device.registry.dispose()
})

test('releasing an older registration keeps the newer one', async () => {
  const f = await fixture()
  const access = f.device.access(f.group.groupID)
  const older = vi.fn(async () => true)
  const newer = vi.fn(async () => false)
  const releaseOlder = access.withPrecondition(f.candidate, older)
  const releaseNewer = access.withPrecondition(f.candidate, newer)
  releaseOlder()
  releaseOlder()
  await expect(access.replace({ next: f.candidate, guard: noGuard })).rejects.toThrow('refused')
  expect(older).not.toHaveBeenCalled()
  expect(newer).toHaveBeenCalledTimes(1)
  releaseNewer()
  await access.replace({ next: f.candidate, guard: noGuard })
  expect(newer).toHaveBeenCalledTimes(1)
  await f.device.registry.dispose()
})

test('a release during a replacement does not stop it, and the next one runs without it', async () => {
  const f = await fixture()
  const access = f.device.access(f.group.groupID)
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const precondition = vi.fn(async () => false)
  const release = access.withPrecondition(f.candidate, precondition)
  const replacing = access.replace({
    next: f.candidate,
    guard: async () => {
      entered.resolve()
      await resume.promise
    },
  })
  await entered.promise
  release()
  resume.resolve()
  await expect(replacing).rejects.toThrow('refused')
  expect(precondition).toHaveBeenCalledTimes(1)
  await access.replace({ next: f.candidate, guard: noGuard })
  expect(precondition).toHaveBeenCalledTimes(1)
  expect(await epochsOf(f)).toEqual(sameEpochs(Number(f.candidate.epoch)))
  await f.device.registry.dispose()
})

test.each<CommitFault>(['applied', 'rolled back'])(
  'an unknown commit outcome is readable after the rejection: %s',
  async (fault) => {
    const f = await fixture()
    const access = f.device.access(f.group.groupID)
    const failure = new Error('closed')
    const reload = f.device.registry.reload.bind(f.device.registry)
    let pending = 0
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const order: Array<string> = []
    vi.spyOn(f.device.registry, 'reload').mockImplementation((groupID) => {
      pending++
      entered.resolve()
      const dropped = resume.promise
        .then(() => reload(groupID).dropped)
        .then(() => {
          order.push('reloaded')
        })
        .finally(() => pending--)
      return { dropped }
    })
    access.withPrecondition(f.candidate, async () => true)
    f.failCommit(fault, failure)
    const replacing = access
      .replace({ next: f.candidate, guard: noGuard })
      .catch((error: unknown) => {
        order.push('rejected')
        throw error
      })
    const rejected = expect(replacing).rejects.toBe(failure)
    await entered.promise
    expect(pending).toBeGreaterThan(0)
    resume.resolve()
    await rejected
    expect(f.faultReached()).toBe(true)
    expect(order[0]).toBe('reloaded')
    expect(order.at(-1)).toBe('rejected')
    expect(pending).toBe(0)
    expect(await epochsOf(f)).toEqual(
      sameEpochs(Number(fault === 'applied' ? f.candidate.epoch : f.group.epoch)),
    )
    await f.device.registry.dispose()
  },
)

test('the device access settles its replacement', async () => {
  const f = await fixture()
  expect(f.device.access(f.group.groupID).settlesReplace).toBe(true)
  await f.device.registry.dispose()
})

test.each<CommitFault>(['applied', 'rolled back'])(
  'receipt and refused commits stand or fall together: %s',
  async (fault) => {
    const f = await fixture(true)
    const refused = await refuseCommit(f.storage, f.group)
    const { adoptionObligations } = await f.storage.group(f.storage.base, f.group.groupID)
    const duty = {
      publishID: 'refused',
      audience: f.real.committer.identity.id,
      parentNodeID: toB64U(new Uint8Array(32).fill(1)),
      childNodeID: toB64U(new Uint8Array(32).fill(2)),
      parentEpoch: Number(f.group.epoch),
      signerKey: null,
      signerIndex: 0,
      handover: null,
    }
    await adoptionObligations.put(duty)
    const joined = await joinGroupExternal({
      identity: f.real.committer.identity,
      credential: f.group.credential,
      groupInfo: (await exportGroupInfo({ group: f.group })).groupInfo,
      now: Date.now,
      resync: true,
      ledgerEntries: f.group.ledgerTokens,
    })
    const receipt = joined.group.joinReceipt
    const access = f.device.access(f.group.groupID)
    const failure = new Error('receipt acknowledgement')
    f.failCommit(fault, failure)
    await expect(access.replace({ next: joined.group, guard: noGuard })).rejects.toBe(failure)
    expect(f.faultReached()).toBe(true)
    expect(await access.readCommitted?.((handle) => handle.recoveryReceipts)).toEqual(
      fault === 'applied' ? [receipt] : [],
    )
    expect(await refused()).toHaveLength(fault === 'applied' ? 0 : 1)
    expect(await adoptionObligations.list()).toEqual(fault === 'applied' ? [] : [duty])
    await f.device.registry.dispose()
  },
)

async function policyCandidate(
  f: Awaited<ReturnType<typeof fixture>>,
  policy: RecoveryPolicy<typeof f.storage.base>,
) {
  const member = f.real.members[0]
  if (member == null) throw new Error('Missing helper')
  let held = member.handle
  const access = f.device.access(f.group.groupID)
  const requester = createGroupMLS({
    access,
    identity: f.real.committer.identity,
    entrySlot: f.real.committer.slot,
    recoveryPolicy: policy,
  })
  const responder = createGroupMLS({
    access: simpleHandleAccess({
      handle: () => held,
      adopt: (next) => {
        held = next
      },
    }),
    identity: member.identity,
    entrySlot: member.slot,
  })
  const requestID = 'device-policy'
  const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const pending = await requester.applyRecovery({
    sealed: await responder.sealGroupInfo(request),
    requestID,
  })
  if (pending == null || 'renewalRequired' in pending) throw new Error('Missing recovery')
  expect((await responder.processCommit({ commit: pending.commit, context: {} })).advanced).toBe(
    true,
  )
  const commitDigest = toB64U(recoveryIdentity(pending.commit))
  const position = '0'
  const key = await pending.confirmationKey({ position, commitDigest })
  const sealed = await responder.sealRecoveryVerdict({
    request,
    verdict: {
      groupID: f.group.groupID,
      requestID,
      position,
      commitDigest,
      verdict: 'confirmed',
      epoch: pending.epoch,
      tag: confirmationTag({ key, requestID }),
    },
  })
  const opened = await requester.openRecoveryVerdict({ sealed, requestID })
  if (opened == null) throw new Error('Missing confirmation')
  expect(await pending.judgeVerdict(opened)).toBe('authoritative')
  requester.discardRecoveryRequest(requestID)
  return { pending, requester, access }
}

test('an app write in assertCurrent is rolled back with the install', async () => {
  const f = await fixture(false, 1)
  const hubURL = 'https://candidate-policy.example'
  let fails = true
  const assertCurrent = vi.fn(async (tx: typeof f.storage.base) => {
    await (await f.storage.device(tx)).hubs.setServerDID({
      hubURL,
      expected: null,
      serverDID: 'policy',
    })
    if (fails) throw new Error('Policy unavailable')
  })
  const { pending } = await policyCandidate(f, {
    openCandidate: async () => ({ isSignerAllowed: async () => true, assertCurrent }),
  })
  await expect(pending.onAccepted()).rejects.toThrow('Policy unavailable')
  expect(await (await f.storage.device(f.storage.base)).hubs.getServerDID(hubURL)).toBeNull()
  fails = false
  await pending.onAccepted()
  expect(await (await f.storage.device(f.storage.base)).hubs.getServerDID(hubURL)).toBe('policy')
  expect(assertCurrent).toHaveBeenCalledTimes(2)
  await f.device.registry.dispose()
})

test.each<CommitFault>(['applied', 'rolled back'])(
  'an unknown recovery policy outcome in device storage: %s',
  async (fault) => {
    const f = await fixture(false, 1)
    const hubURL = 'https://policy-outcome.example'
    const assertCurrent = vi.fn(async (tx: typeof f.storage.base) => {
      await (await f.storage.device(tx)).hubs.setServerDID({
        hubURL,
        expected: null,
        serverDID: 'policy',
      })
    })
    const { pending, access } = await policyCandidate(f, {
      openCandidate: async () => ({ isSignerAllowed: async () => true, assertCurrent }),
    })
    const refused = await refuseCommit(f.storage, f.group)
    f.failCommit(fault, new Error('Lost acknowledgement'))
    if (fault === 'applied') await pending.onAccepted()
    else await expect(pending.onAccepted()).rejects.toThrow('Lost acknowledgement')
    expect(f.faultReached()).toBe(true)
    expect(await (await f.storage.device(f.storage.base)).hubs.getServerDID(hubURL)).toBe(
      fault === 'applied' ? 'policy' : null,
    )
    expect(await access.readCommitted?.((handle) => handle.recoveryReceipts.length)).toBe(
      fault === 'applied' ? 1 : 0,
    )
    expect(await refused()).toHaveLength(fault === 'applied' ? 0 : 1)
    await pending.onAccepted()
    expect(assertCurrent).toHaveBeenCalledTimes(fault === 'applied' ? 1 : 2)
    await f.device.registry.dispose()
  },
)

test('a policy candidate that the device group has overtaken is refused', async () => {
  const f = await fixture(false, 1)
  const assertCurrent = vi.fn(async () => {})
  const { pending, access } = await policyCandidate(f, {
    openCandidate: async () => ({ isSignerAllowed: async () => true, assertCurrent }),
  })
  const joined = await joinGroupExternal({
    identity: f.real.committer.identity,
    credential: f.group.credential,
    groupInfo: (await exportGroupInfo({ group: f.candidate })).groupInfo,
    now: Date.now,
    resync: true,
    ledgerEntries: f.candidate.ledgerTokens,
  })
  await access.replace({ next: joined.group, guard: noGuard })
  const refusal = await pending.onAccepted().catch((error: unknown) => error)
  expect(refusal).toMatchObject({
    reason: 'RECOVERY_CANDIDATE_REFUSED',
    cause: { reason: 'GROUP_REPLACEMENT_REFUSED' },
  })
  await expect(pending.onAccepted()).rejects.toBe(refusal)
  expect(assertCurrent).toHaveBeenCalledTimes(1)
  await f.device.registry.dispose()
})
