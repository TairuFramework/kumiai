import { randomIdentity } from '@kokuin/token'
import {
  commitInvite,
  createInvite,
  createKeyPackageBundle,
  createLastResortKeyPackageBundle,
  encodeClientState,
  type GroupHandle,
  removeMember,
} from '@kumiai/mls'
import { forkEventID, type WelcomeObligation } from '@kumiai/rpc'
import { defer } from '@sozai/async'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'

import { judgeWelcomeAdmission } from '../../../packages/mls-hub/src/admission.js'
import { type BundleSource, openWelcome } from '../../../packages/mls-hub/src/join.js'
import {
  coordinatorBinding,
  entryCapability,
} from '../../../packages/mls-rpc/src/entry-capability.js'
import { createLedgerEntrySlot } from '../../../packages/mls-rpc/src/index.js'
import { createMemoryPackageStores } from '../../../packages/mls-rpc/src/memory-package-stores.js'
import {
  createDevicePackages,
  provisionDevicePackage,
} from '../../../packages/mls-rpc/test/fixtures/device-packages.js'
import { bareTestHandle } from '../../../packages/mls-rpc/test/fixtures/real-group.js'
import { createRegistryFixture } from '../../../packages/mls-rpc/test/fixtures/registry.js'
import {
  buildInviteCommit,
  createEntryBodies,
  createFoundingGroup,
  makeMember,
  mintInvite,
} from './app-lane-e2e.js'
import {
  assertReconstructedMember,
  committedMemberJournal,
  reconstructMemberState,
} from './fixtures/member-reconstruction.js'
import { createMemoryHostDatabase } from './host-db.js'
import { createWireHub } from './log-hub-over-wire.js'

afterEach(() => vi.restoreAllMocks())

async function setup(kind: 'ordinary' | 'last-resort' = 'ordinary') {
  const hub = createWireHub()
  const identity = randomIdentity()
  const invitee = randomIdentity()
  const entrySlot = createLedgerEntrySlot()
  const group = await createFoundingGroup(identity, 'welcome-crash', entrySlot)
  const member = makeMember({ hub, identity, group, entrySlot })
  await member.peer.resync()
  const material = await mintInvite({
    admin: group,
    adminIdentity: identity,
    invitee,
    bodies: createEntryBodies(),
  })
  if (kind === 'last-resort')
    material.bundle = await createLastResortKeyPackageBundle({ identity: invitee })
  const device = await createRegistryFixture({
    mode: 'real-mls',
    setup: 'empty',
    groupID: 'welcome-crash',
    identity: invitee,
    options: { resolveLedgerEntries: entrySlot.resolve },
  })
  onTestFinished(() => device.close())
  const use = await provisionDevicePackage({
    device: device.device,
    options: device.environment.options,
    identity: invitee,
    sourceID: 'invitee-pool',
    kind,
    bundle: material.bundle,
  })
  Object.assign(
    device.packages,
    createDevicePackages(device.device, [{ sourceID: 'invitee-pool', kind }]),
  )
  const source: BundleSource | undefined = device.packages.sources[0]
  if (source === undefined) throw new Error('Missing package source')
  const store = createMemoryPackageStores({
    device: device.device,
    sourceID: 'invitee-pool',
  }).ordinary
  return { hub, member, material, invitee, source, store, ref: use.ref, entrySlot, device }
}

function decodeArtifact(bytes: Uint8Array): {
  invite: Awaited<ReturnType<typeof mintInvite>>['invite']
  welcome: Uint8Array
  ratchetTree: GroupHandle['state']['ratchetTree']
} {
  return JSON.parse(new TextDecoder().decode(bytes), (_key, value) =>
    value?.bytes != null
      ? new Uint8Array(value.bytes)
      : value?.bigint != null
        ? BigInt(value.bigint)
        : value,
  )
}

async function deliverArtifact(ctx: Awaited<ReturnType<typeof setup>>) {
  let artifact: Uint8Array | undefined
  const request = buildInviteCommit(ctx.member, ctx.material, () => {})
  ctx.member.deliveries.set(request.id, (bytes) => {
    artifact = bytes
  })
  await ctx.member.peer.commit(request)
  if (artifact == null) throw new Error('No delivered invitation')
  return decodeArtifact(artifact)
}

test('Welcome after crash: restart delivers the complete invitation after installation', async () => {
  const ctx = await setup()
  let restarted: ReturnType<typeof makeMember> | undefined
  try {
    let staleDeliveries = 0
    const request = buildInviteCommit(ctx.member, ctx.material, () => {
      throw new Error('Dead process callback invoked')
    })
    ctx.member.deliveries.set(request.id, () => {
      staleDeliveries++
    })
    const stopAtInstalled = () => {
      ctx.member.stateStore.database.seam('after-save', async () => {
        if ((await ctx.member.control.load()).welcomes.length !== 0) void ctx.member.peer.dispose()
        else stopAtInstalled()
      })
    }
    stopAtInstalled()
    await ctx.member.peer.enqueue(request)
    await expect.poll(async () => (await ctx.member.control.load()).welcomes.length).toBe(1)
    await ctx.member.peer.dispose()
    await ctx.member.peer.drained()
    await ctx.member.disconnect()
    expect(staleDeliveries).toBe(0)
    restarted = makeMember({
      hub: ctx.hub,
      identity: ctx.member.identity,
      ...(await reconstructMemberState(ctx.member, ctx.entrySlot)),
      entrySlot: ctx.entrySlot,
    })
    assertReconstructedMember(ctx.member, restarted)
    await restarted.peer.resync()
    expect(staleDeliveries).toBe(0)
    const recovered = await restarted.control.load()
    expect(recovered.outcomes).toMatchObject([{ kind: 'landed' }])
    const pending = recovered.welcomes
    expect(pending).toHaveLength(1)
    await restarted.peer.dispose()
    await restarted.peer.drained()
    await restarted.disconnect()
    const inboxes = new Map<string, Array<Uint8Array>>()
    const previous = restarted
    const restartParams = {
      hub: ctx.hub,
      identity: ctx.member.identity,
      ...(await reconstructMemberState(previous, ctx.entrySlot)),
      entrySlot: ctx.entrySlot,
      deliverWelcome: async (obligation: WelcomeObligation) => {
        for (const recipient of obligation.recipients) {
          const inbox = inboxes.get(recipient) ?? []
          inbox.push(obligation.welcome.slice())
          inboxes.set(recipient, inbox)
        }
      },
    }
    restarted = makeMember(restartParams)
    assertReconstructedMember(previous, restarted)
    await restarted.peer.resync()
    expect(staleDeliveries).toBe(0)
    expect([...inboxes.keys()]).toEqual([ctx.invitee.id])
    expect(inboxes.get(ctx.invitee.id)).toHaveLength(1)
    const artifact = inboxes.get(ctx.invitee.id)?.[0]
    expect(artifact).toEqual(pending[0]?.welcome)
    expect(artifact).toBeInstanceOf(Uint8Array)
    if (artifact == null) throw new Error('No invitation after restart')
    const opened = await openWelcome([ctx.source], {
      identity: ctx.invitee,
      options: ctx.device.environment.options,
      ...decodeArtifact(artifact),
    })
    if (!('joined' in opened)) throw new Error('Expected fresh join')
    expect(opened.joined.group.groupID).toBe(ctx.member.handle().groupID)
    expect(opened.joined.group.findMemberLeafIndex(ctx.invitee.id)).not.toBeNull()
    expect((await restarted.control.load()).welcomes).toEqual([])
  } finally {
    await restarted?.peer.dispose()
    await restarted?.peer.drained()
    await ctx.member.peer.dispose()
    await ctx.member.peer.drained()
    await ctx.hub.dispose()
  }
})

test('restart after handoff acknowledgement walks the own invite before Welcome delivery', async () => {
  const ctx = await setup()
  let restarted: ReturnType<typeof makeMember> | undefined
  try {
    const request = buildInviteCommit(ctx.member, ctx.material, () => {
      throw new Error('Dead process callback invoked')
    })
    const stopAtAcknowledged = () => {
      ctx.member.stateStore.database.seam('after-apply', async () => {
        if ((await ctx.member.control.load()).commitOnce?.acceptedAs !== undefined)
          void ctx.member.peer.dispose()
        else stopAtAcknowledged()
      })
    }
    stopAtAcknowledged()
    const epochBefore = Number(ctx.member.handle().epoch)
    await ctx.member.peer.enqueue(request)
    await expect
      .poll(async () => (await ctx.member.control.load()).commitOnce?.acceptedAs)
      .toBeDefined()
    await ctx.member.peer.dispose()
    await ctx.member.peer.drained()
    await ctx.member.disconnect()
    const acknowledged = await ctx.member.control.load()
    expect(acknowledged.outcomes).toEqual([])
    expect(acknowledged.welcomes).toEqual([])
    expect(Number(ctx.member.handle().epoch)).toBe(epochBefore)
    const speculative = acknowledged.commitOnce?.welcome
    if (speculative == null) throw new Error('Missing saved invitation')
    const accepted: Array<WelcomeObligation> = []
    restarted = makeMember({
      hub: ctx.hub,
      identity: ctx.member.identity,
      ...(await reconstructMemberState(ctx.member, ctx.entrySlot)),
      entrySlot: ctx.entrySlot,
      deliverWelcome: async (row) => {
        const control = await restarted?.control.load()
        expect(control?.commitOnce).toBeNull()
        expect(control?.outcomes).toMatchObject([{ opID: request.id, kind: 'landed' }])
        expect(Number(restarted?.handle().epoch)).toBe(epochBefore + 1)
        accepted.push(structuredClone(row))
      },
    })
    assertReconstructedMember(ctx.member, restarted)
    await restarted.peer.resync()
    expect(accepted).toEqual([
      {
        opID: request.id,
        welcome: speculative.bytes,
        recipients: speculative.recipients,
      },
    ])
    expect((await restarted.control.load()).welcomes).toEqual([])
    const opened = await openWelcome([ctx.source], {
      identity: ctx.invitee,
      options: ctx.device.environment.options,
      ...decodeArtifact(speculative.bytes),
    })
    if (!('joined' in opened)) throw new Error('Expected fresh join')
    expect(opened.joined.group.findMemberLeafIndex(ctx.invitee.id)).not.toBeNull()
  } finally {
    await restarted?.peer.dispose()
    await restarted?.peer.drained()
    await ctx.member.peer.dispose()
    await ctx.member.peer.drained()
    await ctx.hub.dispose()
  }
})

test.each(['before-install', 'mid-install', 'installed-before-ack'] as const)(
  'invitee crash boundary: %s',
  async (boundary) => {
    const ctx = await setup()
    let cold: Awaited<ReturnType<typeof createRegistryFixture>> | undefined
    try {
      const artifact = await deliverArtifact(ctx)
      const opened = await openWelcome([ctx.source], {
        identity: ctx.invitee,
        options: ctx.device.environment.options,
        ...artifact,
      })
      if (!('joined' in opened)) throw new Error('Expected fresh join')
      const groupID = opened.joined.group.groupID
      if (boundary === 'mid-install') {
        ctx.device.armNextWorkFault('after-first-write')
        await expect(
          ctx.device.registry.seed(opened.joined.group, { packageUse: opened.packageUse }),
        ).rejects.toThrow('Injected after-first-write failure')
        expect(await ctx.device.device.groups.load(groupID)).toBeNull()
        expect(await ctx.source.receipt(ctx.ref)).toBeNull()
        expect(await ctx.store.list(ctx.invitee.id)).toHaveLength(1)
      }
      if (boundary === 'installed-before-ack')
        await ctx.device.registry.seed(opened.joined.group, { packageUse: opened.packageUse })
      cold = await ctx.device.reopen()
      Object.assign(
        cold.packages,
        createDevicePackages(cold.device, [{ sourceID: 'invitee-pool', kind: 'ordinary' }]),
      )
      const source = cold.packages.sources[0]
      if (source === undefined) throw new Error('Missing reopened source')
      if (boundary !== 'installed-before-ack') {
        expect(await cold.device.groups.load(groupID)).toBeNull()
        expect(await source.receipt(ctx.ref)).toBeNull()
        const retry = await openWelcome([source], {
          identity: ctx.invitee,
          options: cold.environment.options,
          ...artifact,
        })
        if (!('joined' in retry)) throw new Error('Rolled back package must remain usable')
        await cold.registry.seed(retry.joined.group, { packageUse: retry.packageUse })
      }
      expect(await cold.device.groups.load(groupID)).toMatchObject({ activeIncarnation: 1 })
      expect(await source.receipt(ctx.ref)).toEqual({ groupID })
      expect(await source.bundles()).toEqual([])
      expect((await cold.device.groups.loadTrust(groupID))?.spentEpochAuthenticators).toHaveLength(
        1,
      )
      const bundles = vi
        .spyOn(source, 'bundles')
        .mockRejectedValue(new Error('must not decrypt again'))
      expect(await openWelcome([source], { identity: ctx.invitee, ...artifact })).toEqual({
        refused: 'package-consumed',
        packageUse: { sourceID: 'invitee-pool', ref: ctx.ref, kind: 'ordinary' },
      })
      expect(bundles).not.toHaveBeenCalled()
    } finally {
      await cold?.close()
      await ctx.member.peer.dispose()
      await ctx.member.peer.drained()
      await ctx.hub.dispose()
    }
  },
)

test('invitee restart refuses a fresh later Welcome from persisted fork halt', async () => {
  const ctx = await setup()
  try {
    const artifact = await deliverArtifact(ctx)
    const opened = await openWelcome([ctx.source], { identity: ctx.invitee, ...artifact })
    if (!('joined' in opened)) throw new Error('Expected initial join')
    const joined = opened.joined.group
    const database = createMemoryHostDatabase()
    await database.seed(joined.groupID, encodeClientState(joined.state))
    const control = database.control(joined.groupID, { groupID: joined.groupID, incarnation: 1 })
    const local = joined.state.keySchedule.epochAuthenticator.slice()
    await control.apply(
      {
        forkHalt: {
          eventID: forkEventID(control.key),
          detectedAt: Date.now(),
          evidence: {
            kind: 'epoch-authenticator',
            epoch: Number(joined.epoch),
            local,
            remote: local.map((byte) => byte ^ 1),
          },
        },
      },
      crypto.randomUUID(),
    )
    const persisted = structuredClone(await control.load())
    const leaf = ctx.member.handle().findMemberLeafIndex(ctx.invitee.id)
    if (leaf == null) throw new Error('Missing invitee leaf')
    const removed = await removeMember({
      group: await bareTestHandle(ctx.member.handle()),
      leafIndex: leaf,
    })
    const offered = await createInvite({
      group: removed.newGroup,
      identity: ctx.member.identity,
      recipientDID: ctx.invitee.id,
      permission: 'member',
    })
    const freshBundle = await createKeyPackageBundle({
      identity: ctx.invitee,
      ...ctx.device.environment.options,
    })
    await provisionDevicePackage({
      device: ctx.device.device,
      options: ctx.device.environment.options,
      identity: ctx.invitee,
      sourceID: 'invitee-pool',
      kind: 'ordinary',
      bundle: freshBundle,
    })
    const later = await commitInvite({
      group: removed.newGroup,
      keyPackage: freshBundle.publicPackage,
      invite: offered.invite,
    })
    const readmitted = await openWelcome([ctx.source], {
      identity: ctx.invitee,
      options: ctx.device.environment.options,
      invite: offered.invite,
      welcome: later.welcomeMessage,
      ratchetTree: later.newGroup.state.ratchetTree,
    })
    if (!('joined' in readmitted)) throw new Error('Expected later Welcome to open')
    const admission = {
      held: {
        incarnation: 1,
        epoch: Number(joined.epoch),
        deleted: false,
        forkHalted: persisted.forkHalt !== null,
      },
      spentEpochAuthenticators: [local],
      welcome: {
        epoch: Number(readmitted.joined.group.epoch),
        epochAuthenticator: readmitted.joined.group.state.keySchedule.epochAuthenticator,
      },
    }
    expect(admission.held.forkHalted).toBe(true)
    expect(
      judgeWelcomeAdmission({ ...admission, held: { ...admission.held, forkHalted: false } }),
    ).toBe('replace')
    expect(judgeWelcomeAdmission(admission)).toBe('refused')
    expect(await database.loadState(joined.groupID)).toEqual(encodeClientState(joined.state))
  } finally {
    await ctx.member.peer.dispose()
    await ctx.member.peer.drained()
    await ctx.hub.dispose()
  }
})

test('declared backup keeps Welcome installation quarantined across restart', async () => {
  let device = await createRegistryFixture({
    mode: 'real-mls',
    setup: 'seeded',
    groupID: 'backup-welcome',
  })
  try {
    const candidate = await device.makeHandle(1)
    const packageUse = await device.packageUse()
    const registry = device.registry
    await registry.declareRestoredFromBackup()
    const work = (await device.device.load()).restoreWork
    expect(work).toEqual({
      id: expect.any(String),
      stage: 'invalidate',
      remainingGroups: ['backup-welcome'],
    })
    const before = await device.inspectRows()
    await expect(registry.seed(candidate, { replace: true, packageUse })).rejects.toMatchObject({
      reason: 'restore-pending',
    })
    expect((await device.inspectRows())['device-package']).toEqual(before['device-package'])
    await expect(registry.start()).rejects.toMatchObject({ reason: 'restore-pending' })
    expect((await device.device.groups.load('backup-welcome'))?.restorePending).toBe(true)
    device = await device.reopen()
    await expect(device.registry.start()).rejects.toMatchObject({ reason: 'restore-pending' })
    expect((await device.device.load()).restoreWork).toEqual(work)
    expect((await device.inspectRows())['device-package']).toEqual(before['device-package'])
    expect(device.restoreCount('backup-welcome')).toBe(0)
  } finally {
    await device.close()
  }
})

test.each(['ordinary', 'last-resort'] as const)(
  'accepted Welcome delivery repeats after sender reconstruction without receiver reinstall (%s)',
  async (kind) => {
    const ctx = await setup(kind)
    const accepted = defer<void>()
    const release = defer<void>()
    let receiver = ctx.device
    let sender: ReturnType<typeof makeMember> | undefined
    let committing: Promise<unknown> | undefined
    let delivered: WelcomeObligation | undefined
    try {
      await ctx.member.peer.dispose()
      await ctx.member.peer.drained()
      await ctx.member.disconnect()
      sender = makeMember({
        hub: ctx.hub,
        identity: ctx.member.identity,
        ...(await reconstructMemberState(ctx.member, ctx.entrySlot)),
        entrySlot: ctx.entrySlot,
        deliverWelcome: async (obligation) => {
          delivered = structuredClone(obligation)
          const opened = await openWelcome([ctx.source], {
            identity: ctx.invitee,
            options: receiver.environment.options,
            ...decodeArtifact(obligation.welcome),
          })
          if (!('joined' in opened)) throw new Error('Fresh transport delivery must open')
          expect(opened.joined.group.findMemberLeafIndex(ctx.invitee.id)).not.toBeNull()
          const key = await receiver.registry.seed(opened.joined.group, {
            packageUse: opened.packageUse,
          })
          expect(key).toEqual({ groupID: 'welcome-crash', incarnation: 1 })
          accepted.resolve()
          await release.promise
          throw new Error('Sender lost after transport acceptance')
        },
      })
      assertReconstructedMember(ctx.member, sender)
      await sender.peer.resync()
      const request = buildInviteCommit(sender, ctx.material, () => {})
      committing = sender.peer.commit(request).catch((error: unknown) => error)
      await accepted.promise
      expect(
        (await sender.control.load()).welcomes,
        'acceptance before deletion retains the sender obligation',
      ).toEqual([delivered])
      const disposing = sender.peer.dispose()
      release.resolve()
      await committing
      await disposing
      await sender.peer.drained()
      await sender.disconnect()
      const previousReceiver = receiver
      const previousRegistry = receiver.registry
      receiver = await receiver.reopen()
      Object.assign(
        receiver.packages,
        createDevicePackages(receiver.device, [{ sourceID: 'invitee-pool', kind }]),
      )
      expect(receiver.device, 'receiver reconstruction replaces device persistence').not.toBe(
        previousReceiver.device,
      )
      expect(receiver.device.groups).not.toBe(previousReceiver.device.groups)
      expect(coordinatorBinding(receiver.device.groups)).not.toBeNull()
      expect(coordinatorBinding(receiver.device.groups)).not.toBe(
        coordinatorBinding(previousReceiver.device.groups),
      )
      expect(entryCapability(receiver.device.groups)).not.toBe(
        entryCapability(previousReceiver.device.groups),
      )
      expect(receiver.registry).not.toBe(previousRegistry)
      expect(receiver.packages).not.toBe(previousReceiver.packages)
      expect(receiver.packages.sources[0]).not.toBe(previousReceiver.packages.sources[0])
      expect(receiver.packages.stores[0]?.store).not.toBe(
        previousReceiver.packages.stores[0]?.store,
      )
      const source = receiver.packages.sources[0]
      if (source === undefined || delivered === undefined)
        throw new Error('Missing reconstructed delivery')
      const before = await receiver.device.groups.loadState({
        groupID: 'welcome-crash',
        incarnation: 1,
      })
      const bundles = vi.spyOn(source, 'bundles')
      let repeats = 0
      const previous = sender
      sender = makeMember({
        hub: ctx.hub,
        identity: ctx.member.identity,
        ...(await reconstructMemberState(previous, ctx.entrySlot)),
        entrySlot: ctx.entrySlot,
        deliverWelcome: async (obligation) => {
          expect(obligation).toEqual(delivered)
          const opened = await openWelcome([source], {
            identity: ctx.invitee,
            options: receiver.environment.options,
            ...decodeArtifact(obligation.welcome),
          })
          if (kind === 'ordinary') {
            expect(opened).toEqual({
              refused: 'package-consumed',
              packageUse: { sourceID: 'invitee-pool', ref: ctx.ref, kind },
            })
            expect(bundles, 'ordinary receipt refuses before decrypt').not.toHaveBeenCalled()
          } else {
            if (!('joined' in opened))
              throw new Error('Last-resort delivery must reach spent admission')
            expect(opened.joined.group.findMemberLeafIndex(ctx.invitee.id)).not.toBeNull()
            await expect(
              receiver.registry.seed(opened.joined.group, { packageUse: opened.packageUse }),
            ).rejects.toMatchObject({ reason: 'spent' })
            expect(bundles).toHaveBeenCalledTimes(1)
          }
          repeats++
        },
      })
      assertReconstructedMember(previous, sender)
      await sender.peer.resync()
      expect(repeats, 'reconstructed sender retries the retained obligation').toBe(1)
      expect((await sender.control.load()).welcomes).toEqual([])
      expect(
        (await committedMemberJournal(sender)).control.welcomes,
        'fresh committed sender journal acknowledges repeated delivery',
      ).toEqual([])
      expect(
        await receiver.device.groups.loadState({ groupID: 'welcome-crash', incarnation: 1 }),
        'redelivery never reinstalls the receiver',
      ).toEqual(before)
    } finally {
      release.resolve()
      await committing
      await sender?.peer.dispose()
      await sender?.peer.drained()
      await receiver.close()
      await ctx.member.peer.dispose()
      await ctx.member.peer.drained()
      await ctx.hub.dispose()
    }
  },
)
