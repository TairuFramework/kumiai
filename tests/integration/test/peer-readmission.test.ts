import { createHash } from 'node:crypto'
import { randomIdentity } from '@kokuin/token'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  decodeClientState,
  encodeClientState,
  ledgerEntryDigest,
  removeMember,
  restoreGroup,
} from '@kumiai/mls'
import {
  asLogPosition,
  digestAppliedCommit,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  forkEventID,
  HANDSHAKE_KIND,
} from '@kumiai/rpc'
import { expect, onTestFinished, test } from 'vitest'

import { judgeWelcomeAdmission } from '../../../packages/mls-hub/src/admission.js'
import { openWelcome } from '../../../packages/mls-hub/src/join.js'
import { createLastResortProvisioner } from '../../../packages/mls-hub/src/provisioner.js'
import { createMemoryLastResortStore } from '../../../packages/mls-hub/src/store.js'
import { createTestHub } from '../../../packages/mls-hub/test/fixtures/hub.js'
import { deriveEntryKey, sealEntries } from '../../../packages/mls-rpc/src/index.js'
import { createMemoryPackageStores } from '../../../packages/mls-rpc/src/memory-package-stores.js'
import {
  createDevicePackages,
  provisionDevicePackage,
} from '../../../packages/mls-rpc/test/fixtures/device-packages.js'
import { applyManagedCommit } from '../../../packages/mls-rpc/test/fixtures/managed-commit.js'
import { createRegistryFixture } from '../../../packages/mls-rpc/test/fixtures/registry.js'
import { createMemoryHostDatabase } from './host-db.js'

test.each([false, true])('last-resort readmission, fork halt: %s', async (halted) => {
  const hub = createTestHub()
  try {
    const store = createMemoryLastResortStore()
    const source = createLastResortProvisioner({
      sourceID: 'fallback',
      identity: hub.identity,
      client: hub.client,
      store,
    })
    const { ref } = await source.ensureProvisioned().value
    const [bundle] = await source.bundles()
    if (bundle == null) throw new Error('Missing last-resort bundle')
    const inviter = randomIdentity()
    const tokens = new Map<string, string>()
    const resolveLedgerEntries = async (ids: Array<string>) =>
      ids.map((id) => {
        const token = tokens.get(id)
        if (token == null) throw new Error(`Missing ledger entry ${id}`)
        return token
      })
    let { group } = await createGroup({
      identity: inviter,
      groupID: 'welcome-readmission',
      resolveLedgerEntries,
    })
    const invite = async (recipientDID: string) => {
      const { invite } = await createInvite({
        group,
        identity: inviter,
        recipientDID,
        permission: 'member',
      })
      for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
      return invite
    }
    const firstInvite = await invite(hub.identity.id)
    const first = await commitInvite({
      group,
      keyPackage: bundle.publicPackage,
      invite: firstInvite,
    })
    group = first.newGroup
    const firstWelcome = {
      identity: hub.identity,
      invite: firstInvite,
      welcome: first.welcomeMessage,
      ratchetTree: group.state.ratchetTree,
      options: { resolveLedgerEntries },
    }
    const opened = await openWelcome([source], firstWelcome)
    if (!('joined' in opened)) throw new Error('Expected initial join')
    expect(opened.packageUse).toEqual({ sourceID: 'fallback', ref, kind: 'last-resort' })
    const held = opened.joined.group
    const device = await createRegistryFixture({
      mode: 'real-mls',
      setup: 'empty',
      groupID: held.groupID,
      identity: hub.identity,
      options: { resolveLedgerEntries },
    })
    onTestFinished(() => device.close())
    await provisionDevicePackage({
      device: device.device,
      options: device.environment.options,
      identity: hub.identity,
      sourceID: 'fallback',
      kind: 'last-resort',
      bundle,
    })
    Object.assign(
      device.packages,
      createDevicePackages(device.device, [{ sourceID: 'fallback', kind: 'last-resort' }]),
    )
    const installedKey = await device.registry.seed(held, { packageUse: opened.packageUse })
    const spentEpochAuthenticators = [held.state.keySchedule.epochAuthenticator.slice()]
    const oldBranchMember = randomIdentity()
    const oldBundle = await createKeyPackageBundle({ identity: oldBranchMember })
    const oldInvite = await invite(oldBranchMember.id)
    const oldEpoch = Number(group.epoch)
    const oldCommit = await commitInvite({
      group,
      keyPackage: oldBundle.publicPackage,
      invite: oldInvite,
    })
    const oldPayload = encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: encodeCommitFrame({
        commit: oldCommit.commitMessage,
        sealedEntries: sealEntries({
          key: await deriveEntryKey({ handle: group }),
          entries: encodeLedgerEntries(oldInvite.ledgerEntries),
        }),
      }),
    })
    group = oldCommit.newGroup
    await held.processMessage({ message: oldCommit.commitMessage })
    await applyManagedCommit(
      device,
      await device.registry.access(held.groupID),
      oldCommit.commitMessage,
    )
    spentEpochAuthenticators.push(held.state.keySchedule.epochAuthenticator.slice())
    const epoch = Number(held.epoch)
    const db = createMemoryHostDatabase()
    const oldPosition = asLogPosition('00000000000000000001')
    const oldApplied = {
      epoch: oldEpoch,
      digest: digestAppliedCommit(oldCommit.commitMessage),
      payloadDigest: createHash('sha256').update(oldPayload).digest('base64url'),
      sequenceID: oldPosition,
      opID: null,
      removed: false,
    }
    await db.saveState(held.groupID, encodeClientState(held.state), {
      mutationID: 'old-branch-adoption',
      changes: {
        putApplied: [oldApplied],
        putResponses: [
          { position: oldPosition, digest: oldApplied.digest, kind: 'superseded', epoch: oldEpoch },
        ],
        cursor: { position: oldPosition, epoch },
      },
    })
    expect(
      (await db.control(held.groupID, { groupID: held.groupID, incarnation: 1 }).load()).applied,
    ).toEqual([oldApplied])
    const repeated = await openWelcome([source], firstWelcome)
    if (!('joined' in repeated)) throw new Error('Last-resort repeat must reach epoch admission')
    expect(repeated.packageUse).toEqual({ sourceID: 'fallback', ref, kind: 'last-resort' })
    expect(
      judgeWelcomeAdmission({
        held: {
          incarnation: 1,
          epoch,
          deleted: false,
          forkHalted:
            (await db.control(held.groupID, { groupID: held.groupID, incarnation: 1 }).load())
              .forkHalt !== null,
        },
        spentEpochAuthenticators,
        welcome: {
          epoch: Number(repeated.joined.group.epoch),
          epochAuthenticator: repeated.joined.group.state.keySchedule.epochAuthenticator,
        },
      }),
    ).toBe('refused')
    expect(await db.loadState(held.groupID)).toEqual(encodeClientState(held.state))

    const leaf = group.findMemberLeafIndex(hub.identity.id)
    if (leaf == null) throw new Error('Missing invitee leaf')
    group = (await removeMember({ group, leafIndex: leaf })).newGroup
    const other = randomIdentity()
    const otherBundle = await createKeyPackageBundle({ identity: other })
    group = (
      await commitInvite({
        group,
        keyPackage: otherBundle.publicPackage,
        invite: await invite(other.id),
      })
    ).newGroup
    const laterInvite = await invite(hub.identity.id)
    const later = await commitInvite({
      group,
      keyPackage: bundle.publicPackage,
      invite: laterInvite,
    })
    group = later.newGroup
    const laterWelcome = {
      identity: hub.identity,
      invite: laterInvite,
      welcome: later.welcomeMessage,
      ratchetTree: group.state.ratchetTree,
      options: device.environment.options,
    }
    const readmitted = await openWelcome([source], laterWelcome)
    if (!('joined' in readmitted)) throw new Error('Last-resort Welcome must reach re-admission')
    expect(readmitted.packageUse).toEqual({ sourceID: 'fallback', ref, kind: 'last-resort' })
    const joined = readmitted.joined.group
    expect(joined.groupID).toBe(held.groupID)
    expect(Number(joined.epoch)).toBe(epoch + 3)
    const heldControl = db.control(held.groupID, { groupID: held.groupID, incarnation: 1 })
    if (halted) {
      const local = held.state.keySchedule.epochAuthenticator.slice()
      const remote = local.map((byte) => byte ^ 1)
      await heldControl.apply(
        {
          forkHalt: {
            eventID: forkEventID(heldControl.key),
            detectedAt: Date.now(),
            evidence: { kind: 'epoch-authenticator', epoch, local, remote },
          },
        },
        crypto.randomUUID(),
      )
    }
    const forkHalted = (await heldControl.load()).forkHalt !== null
    expect(forkHalted).toBe(halted)
    expect(
      judgeWelcomeAdmission({
        held: {
          incarnation: 1,
          epoch,
          deleted: false,
          forkHalted,
        },
        spentEpochAuthenticators,
        welcome: {
          epoch: Number(joined.epoch),
          epochAuthenticator: joined.state.keySchedule.epochAuthenticator,
        },
      }),
    ).toBe(halted ? 'refused' : 'replace')
    if (halted) {
      const halt = (await heldControl.load()).forkHalt
      if (halt === null) throw new Error('Missing fork halt')
      await device.device.groups
        .ports(installedKey)
        .control.apply({ forkHalt: halt }, crypto.randomUUID())
      await expect(
        device.registry.seed(joined, { replace: true, packageUse: readmitted.packageUse }),
      ).rejects.toMatchObject({ reason: 'fork-halted' })
      expect((await device.device.groups.load(held.groupID))?.activeIncarnation).toBe(1)
      expect(await db.loadState(held.groupID)).toEqual(encodeClientState(held.state))
      return
    }
    await db.control(held.groupID, { groupID: held.groupID, incarnation: 1 }).apply(
      {
        putOperations: [
          {
            id: 'open-remove',
            kind: 'remove',
            revokes: true,
            body: new Uint8Array([1]),
            seq: 1,
            enqueuedAt: Date.now(),
            deadline: Date.now() + 30_000,
            stage: 'intent',
          },
        ],
        putWelcomes: [
          { opID: 'owed-invite', welcome: first.welcomeMessage, recipients: [other.id] },
        ],
      },
      'old-work',
    )
    await db
      .anchorStore(held.groupID)
      .save({ anchor: { epoch, secret: new Uint8Array(32).fill(1) } })
    const owed = await heldControl.load()
    await device.installRows({
      key: installedKey,
      control: { putOperations: owed.operations, putWelcomes: owed.welcomes },
      anchor: { anchor: { epoch, secret: new Uint8Array(32).fill(1) } },
    })
    const destination = await device.registry.seed(joined, {
      replace: true,
      packageUse: readmitted.packageUse,
    })
    expect(destination).toEqual({ groupID: joined.groupID, incarnation: 2 })
    const retired = await device.device.groups.ports(installedKey).control.load()
    expect(retired.operations).toEqual([])
    expect(retired.outcomes).toContainEqual({
      id: 'open-remove',
      opID: 'open-remove',
      at: expect.any(Number),
      kind: 'unknown',
    })
    expect(retired.welcomes).toEqual(owed.welcomes)
    const fresh = device.device.groups.ports(destination)
    expect(await fresh.anchor.load()).toBeNull()
    expect(await fresh.control.load()).toMatchObject({
      operations: [],
      applied: [],
      responses: [],
      cursor: null,
    })
    const retained = createMemoryPackageStores({
      device: device.device,
      sourceID: 'fallback',
    }).lastResort
    expect(await retained.list(hub.identity.id)).toHaveLength(1)
    expect(await retained.receipt(ref)).toBeNull()
    const heldVersion = await db.loadVersion(joined.groupID)
    await db.seed(joined.groupID, encodeClientState(joined.state), {
      replace: true,
      expectedVersion: heldVersion,
    })
    spentEpochAuthenticators.push(joined.state.keySchedule.epochAuthenticator.slice())
    const stateBytes = await db.loadState(joined.groupID)
    const state = stateBytes == null ? undefined : decodeClientState(stateBytes)
    if (state == null) throw new Error('Missing replacement state')
    const restored = await restoreGroup({
      state,
      credential: joined.credential,
      ledgerEntries: joined.ledgerTokens,
    })
    expect(Number(restored.epoch)).toBe(epoch + 3)
    expect(restored.findMemberLeafIndex(hub.identity.id)).toBeDefined()
    const control = await db
      .control(joined.groupID, { groupID: joined.groupID, incarnation: 1 })
      .load()
    expect(control.operations).toEqual([])
    expect(control.applied).toEqual([])
    expect(control.responses).toEqual([])
    expect(control.cursor).toBeNull()
    expect(control.outcomes).toEqual([
      { id: 'open-remove', opID: 'open-remove', at: expect.any(Number), kind: 'unknown' },
    ])
    expect(control.welcomes).toEqual([
      { opID: 'owed-invite', welcome: first.welcomeMessage, recipients: [other.id] },
    ])
    expect(await db.anchorStore(joined.groupID).load()).toBeNull()
    expect(await source.receipt(ref)).toBeNull()
    expect((await store.list(hub.identity.id)).map(({ ref }) => ref)).toContain(ref)
    const again = await openWelcome([source], laterWelcome)
    if (!('joined' in again)) throw new Error('Last-resort repeat must reopen')
    expect(
      judgeWelcomeAdmission({
        held: {
          incarnation: 1,
          epoch: Number(restored.epoch),
          deleted: false,
          forkHalted:
            (await db.control(held.groupID, { groupID: held.groupID, incarnation: 1 }).load())
              .forkHalt !== null,
        },
        spentEpochAuthenticators,
        welcome: {
          epoch: Number(again.joined.group.epoch),
          epochAuthenticator: again.joined.group.state.keySchedule.epochAuthenticator,
        },
      }),
    ).toBe('refused')
  } finally {
    await hub.dispose()
  }
})

test('an unused older Welcome is alreadyJoined after removal and readmission', async () => {
  const hub = createTestHub()
  try {
    const source = createLastResortProvisioner({
      sourceID: 'fallback',
      identity: hub.identity,
      client: hub.client,
      store: createMemoryLastResortStore(),
    })
    await source.ensureProvisioned().value
    const [bundle] = await source.bundles()
    if (bundle == null) throw new Error('Missing last-resort bundle')
    const inviter = randomIdentity()
    const tokens = new Map<string, string>()
    const resolveLedgerEntries = async (ids: Array<string>) =>
      ids.map((id) => {
        const token = tokens.get(id)
        if (token == null) throw new Error(`Missing ledger entry ${id}`)
        return token
      })
    let { group } = await createGroup({
      identity: inviter,
      groupID: 'unused-welcome',
      resolveLedgerEntries,
    })
    const add = async (recipientDID: string, publicPackage: typeof bundle.publicPackage) => {
      const { invite } = await createInvite({
        group,
        identity: inviter,
        recipientDID,
        permission: 'member',
      })
      for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
      const added = await commitInvite({ group, keyPackage: publicPackage, invite })
      group = added.newGroup
      return {
        identity: hub.identity,
        invite,
        welcome: added.welcomeMessage,
        ratchetTree: group.state.ratchetTree,
      }
    }
    for (let index = 0; index < 2; index++) {
      const other = randomIdentity()
      await add(other.id, (await createKeyPackageBundle({ identity: other })).publicPackage)
    }
    // W3 is authenticated but never installed by this host.
    const w3 = await add(hub.identity.id, bundle.publicPackage)
    const unused = await openWelcome([source], w3)
    if (!('joined' in unused)) throw new Error('Expected unused Welcome to open')
    expect(Number(unused.joined.group.epoch)).toBe(3)
    const leaf = group.findMemberLeafIndex(hub.identity.id)
    if (leaf == null) throw new Error('Missing invitee leaf')
    group = (await removeMember({ group, leafIndex: leaf })).newGroup
    expect(Number(group.epoch)).toBe(4)
    const w5 = await add(hub.identity.id, bundle.publicPackage)
    const installed = await openWelcome([source], w5)
    if (!('joined' in installed)) throw new Error('Expected readmission Welcome to open')
    expect(Number(installed.joined.group.epoch)).toBe(5)
    const device = await createRegistryFixture({
      mode: 'real-mls',
      setup: 'empty',
      groupID: installed.joined.group.groupID,
      identity: hub.identity,
      options: { resolveLedgerEntries },
    })
    onTestFinished(() => device.close())
    await provisionDevicePackage({
      device: device.device,
      options: device.environment.options,
      identity: hub.identity,
      sourceID: 'fallback',
      kind: 'last-resort',
      bundle,
    })
    Object.assign(
      device.packages,
      createDevicePackages(device.device, [{ sourceID: 'fallback', kind: 'last-resort' }]),
    )
    const key = await device.registry.seed(installed.joined.group, {
      packageUse: installed.packageUse,
    })
    const before = await device.inspectRows()
    expect(
      await device.registry.seed(unused.joined.group, { packageUse: unused.packageUse }),
    ).toEqual(key)
    expect(await device.inspectRows()).toEqual(before)
    await expect(
      device.registry.seed(installed.joined.group, { packageUse: installed.packageUse }),
    ).rejects.toMatchObject({ reason: 'spent' })
    const db = createMemoryHostDatabase()
    await db.seed(installed.joined.group.groupID, encodeClientState(installed.joined.group.state))
    const spentEpochAuthenticators = [
      installed.joined.group.state.keySchedule.epochAuthenticator.slice(),
    ]
    const held = {
      incarnation: 1,
      epoch: 5,
      deleted: false,
      forkHalted:
        (
          await db
            .control(installed.joined.group.groupID, {
              groupID: installed.joined.group.groupID,
              incarnation: 1,
            })
            .load()
        ).forkHalt !== null,
    }
    expect(
      judgeWelcomeAdmission({
        held,
        spentEpochAuthenticators,
        welcome: {
          epoch: 3,
          epochAuthenticator: unused.joined.group.state.keySchedule.epochAuthenticator,
        },
      }),
    ).toBe('alreadyJoined')
    expect(
      judgeWelcomeAdmission({
        held,
        spentEpochAuthenticators,
        welcome: {
          epoch: 5,
          epochAuthenticator: installed.joined.group.state.keySchedule.epochAuthenticator.slice(),
        },
      }),
    ).toBe('refused')
  } finally {
    await hub.dispose()
  }
})
