import { encodeEventFrame } from '@kumiai/broadcast'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import {
  appFrameIdempotencyKey,
  asLogPosition,
  commitTopic,
  controlBatch,
  digestAppliedCommit,
  encodeAppAAD,
  frameID,
  type GroupHandlerMetadata,
  PeerRemovedError,
  protocolTopic,
} from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import { createHandlerCompletion } from '../../../packages/mls-rpc/src/handler-completion.js'
import { createLedgerEntrySlot } from '../../../packages/mls-rpc/src/mls.js'
import { createRegistryGroupMLS } from '../../../packages/mls-rpc/src/registry-group-mls.js'
import { testAdmission } from '../../../packages/mls-rpc/test/fixtures/admission.js'
import { createDevicePackages } from '../../../packages/mls-rpc/test/fixtures/device-packages.js'
import { createRealGroup } from '../../../packages/mls-rpc/test/fixtures/real-group.js'
import { createRegistryCryptoGroup } from '../../../packages/mls-rpc/test/fixtures/registry-crypto.js'
import { createFixtureRegistry } from '../../../packages/mls-rpc/test/fixtures/registry-restoration.js'
import { keys, restoreFixture } from '../../../packages/mls-rpc/test/fixtures/restore-quarantine.js'
import { flushReady } from '../../../packages/mls-rpc/test/fixtures/source-executor.js'
import { createHubMux } from '../../../packages/rpc/src/hub-mux.js'
import { buildRemoveCommit, type Member, makeMember } from './app-lane-e2e.js'
import {
  assertReconstructedMember,
  committedMemberJournal,
  reconstructMemberState,
} from './fixtures/member-reconstruction.js'
import { createWireHub } from './log-hub-over-wire.js'

test('declared backup retains terminal plaintext for reconstructed canonical completion', async () => {
  const f = await restoreFixture(true, undefined, false, 'real-mls', {
    'terminal-host-effect': new Map(),
  })
  const construct = () =>
    createFixtureRegistry({
      persistence: f.device,
      providerID: f.device.providerID,
      packages: createDevicePackages(f.device),
      recovery: { identity: f.identity, options: {} },
    })
  let registry = construct()
  try {
    await registry.declareRestoredFromBackup()
    await expect(registry.start()).rejects.toMatchObject({ reason: 'restore-pending' })
    expect(await f.capability().read(keys[0].groupID, (reads) => reads.pendingFrames(1))).toEqual([
      f.pending,
    ])
    await registry.dispose()
    f.reopen()
    registry = construct()
    const completion = createHandlerCompletion({ persistence: f.device.groups, key: keys[0] })
    await expect(registry.start()).rejects.toMatchObject({ reason: 'restore-pending' })
    await completion.transact([f.pending.frame.id], async (tx, records) => {
      expect(records).toEqual([f.pending])
      const rows = tx.rows['terminal-host-effect']
      if (rows === undefined) throw new Error('Missing host namespace')
      rows.set(f.pending.idempotencyKey, new Uint8Array(f.pending.payload))
    })
    expect(f.db.snapshot()['terminal-host-effect']?.get(f.pending.idempotencyKey)).toEqual(
      f.pending.payload,
    )
    expect(await f.capability().read(keys[0].groupID, (reads) => reads.pendingFrames(1))).toEqual(
      [],
    )
    expect(f.privateOpens()).toBe(0)
    expect(f.sourceRestore).not.toHaveBeenCalled()
    expect(f.network).not.toHaveBeenCalled()
  } finally {
    await registry.dispose()
    vi.restoreAllMocks()
  }
})

test('abandon releases a real MLS revoke blocked on an application submission', async () => {
  const group = await createRealGroup(1, 'abandon-submission-drain')
  const recipient = group.members[0]
  if (recipient === undefined) throw new Error('Missing recipient')
  const wire = createWireHub()
  const release = Promise.withResolvers<void>()
  const submitting = Promise.withResolvers<void>()
  let topicID: string | undefined
  let controlHandoffs = 0
  let appAcceptances = 0
  const hub: typeof wire = {
    ...wire,
    connect: (identity) => {
      const connection = wire.connect(identity)
      return {
        ...connection,
        publish: async (request: HubPublishParams) => {
          if (request.topicID === topicID) controlHandoffs++
          else if (request.retain === 'log') {
            submitting.resolve()
            await release.promise
          }
          const accepted = await connection.publish(request)
          if (request.topicID !== topicID && request.retain === 'log') appAcceptances++
          return accepted
        },
      }
    },
  }
  const member = makeMember({
    hub,
    identity: group.committer.identity,
    group: group.committer.handle,
    entrySlot: group.committer.slot,
  })
  let abandoning: Promise<void> | undefined
  try {
    await member.peer.replay()
    topicID = commitTopic(await member.mls.exportRecoverySecret())
    await member.peer.protocol('chat').dispatch('chat/posted', { data: { beforeRevoke: true } })
    await submitting.promise
    const request = buildRemoveCommit(member, recipient.identity.id)
    await member.peer.enqueue(request)
    await vi.waitFor(async () =>
      expect((await member.control.load()).commitOnce?.opID).toBe(request.id),
    )
    let closed = false
    abandoning = member.peer.abandon().then(() => {
      closed = true
    })
    await vi.waitFor(() => expect(closed).toBe(true))
    expect((await member.control.load()).commitOnce).toBeNull()
    expect(await member.peer.outcomes()).toMatchObject([{ opID: request.id, kind: 'unknown' }])
    expect(appAcceptances).toBe(0)
    await member.peer.protocol('chat').dispatch('chat/posted', { data: { afterAbandon: true } })
    expect(await member.appOutbox.list()).toHaveLength(2)
    release.resolve()
    await vi.waitFor(async () => expect(await member.appOutbox.list()).toEqual([]), {
      timeout: 5000,
    })
    expect(appAcceptances).toBe(2)
    expect(controlHandoffs).toBe(0)
  } finally {
    release.resolve()
    await abandoning
    await member.peer.dispose()
    await member.peer.drained()
    await hub.dispose()
  }
})

test('terminal restart retains the outbox until real MLS plaintext delivery completes', async () => {
  const group = await createRealGroup(1, 'terminal-plaintext-drain')
  const recipient = group.members[0]
  if (recipient === undefined) throw new Error('Missing recipient')
  const hub = createWireHub()
  const alice = makeMember({
    hub,
    identity: group.committer.identity,
    group: group.committer.handle,
    entrySlot: group.committer.slot,
  })
  const bob = makeMember({
    hub,
    identity: recipient.identity,
    group: recipient.handle,
    entrySlot: recipient.slot,
    durablePending: true,
  })
  const handler = Promise.withResolvers<void>()
  let again: Member | undefined
  try {
    await Promise.all([alice.peer.replay(), bob.peer.replay()])
    const anchor = bob.anchorStore.stored()
    if (anchor === null) throw new Error('Missing anchor')
    const topicID = protocolTopic({ secret: anchor.secret, epoch: anchor.epoch, protocol: 'chat' })
    const aad = encodeAppAAD({ topicID, intent: 'log' })
    const openedEpoch = Number(alice.handle().epoch)
    const plaintext = encodeEventFrame({
      prc: 'chat/posted',
      data: { text: 'opened before removal' },
    })
    const sealed = await alice.crypto.wrap({ bytes: plaintext, aad })
    const frame = {
      ...bob.control.key,
      id: 'opened-before-removal',
      topicID,
      protocol: 'chat',
      segment: anchor.epoch,
      position: '000000000001',
    }
    await bob.crypto.unwrap({ bytes: sealed, expectedAAD: aad, frame })
    expect((await bob.crypto.pending?.list())?.length).toBe(1)
    bob.stateStore.database.seam('after-save', () => {
      void bob.peer.dispose()
    })
    await alice.peer.commit(buildRemoveCommit(alice, bob.identity.id))
    await vi.waitFor(async () => expect((await bob.stateStore.readEvidence()).terminal).toBe(true))
    await bob.peer.dispose()
    await bob.peer.drained()
    await bob.disconnect()
    await bob.appOutbox.put({
      seq: 1,
      protocol: 'chat',
      prc: 'chat/posted',
      data: encodeEventFrame({ prc: 'chat/posted', data: { text: 'retained' } }),
      lastAttempt: null,
      status: 'accepted',
    })
    const retained = await bob.appOutbox.list()
    const seen: Array<unknown> = []
    const restored = await reconstructMemberState(bob, recipient.slot)
    const restartedHandle = restored.group
    const cryptoCalls = (['encrypt', 'decrypt', 'decryptStaged', 'exportSecret'] as const).map(
      (name) => vi.spyOn(restartedHandle, name),
    )
    again = makeMember({
      hub,
      identity: recipient.identity,
      ...restored,
      entrySlot: recipient.slot,
      handlers: {
        'chat/posted': async (event: { data: unknown } & GroupHandlerMetadata) => {
          expect(event).toMatchObject({
            epoch: openedEpoch,
            incarnation: bob.control.key.incarnation,
            frame: { ...frame, procedure: 'chat/posted' },
            idempotencyKey: appFrameIdempotencyKey({ ...frame, procedure: 'chat/posted' }),
          })
          expect(event).not.toHaveProperty('tx')
          seen.push(event.data)
          await handler.promise
        },
      },
    })
    assertReconstructedMember(bob, again)
    await again.peer.outcomes()
    await vi.waitFor(() => expect(seen).toEqual([{ text: 'opened before removal' }]))
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(await again.appOutbox.list()).toEqual(retained)
    expect((await again.crypto.pending?.list())?.length).toBe(1)
    handler.resolve()
    await vi.waitFor(async () => expect(await again?.appOutbox.list()).toEqual([]))
    expect((await again.crypto.pending?.list())?.length).toBe(0)
    expect(
      (await committedMemberJournal(again)).appEntries.size,
      'fresh terminal journal persists outbox clearing',
    ).toBe(0)
    for (const call of cryptoCalls) expect(call).not.toHaveBeenCalled()
  } finally {
    handler.resolve()
    await again?.peer.dispose()
    await again?.peer.drained()
    await bob.peer.dispose()
    await bob.peer.drained()
    await alice.peer.dispose()
    await alice.peer.drained()
    await hub.dispose()
  }
})

test('delayed terminal proof excludes source wire and queues saved completion', async () => {
  const group = await createRegistryCryptoGroup('real-mls', crypto.randomUUID(), 2, {
    backgroundMaintenance: 'gated',
  })
  const f = group.fixture()
  const wire = createWireHub()
  const connection = wire.connect(f.identity)
  const gate = await f.registry.sourceWire(group.key)
  const mux = createHubMux({ hub: connection, localDID: f.identity.id, sourceWire: gate })
  const mls = await createRegistryGroupMLS({
    registry: f.registry,
    key: group.key,
    recovery: f.environment,
    identity: f.identity,
    entrySlot: createLedgerEntrySlot(),
    target: { targetID: 'hub', topicID: 'removal' },
  })
  const batch = controlBatch(mls)
  if (batch === undefined) throw new Error('Missing managed batch')
  const { secret } = await group.receiver().exportSecret({ label: 'proof-topic' })
  const topicID = protocolTopic({ secret, epoch: group.access().epoch(), protocol: 'chat' })
  const aad = encodeAppAAD({ topicID, intent: 'log' })
  const ciphertext = await group.sender.handle.encrypt({
    plaintext: encodeEventFrame({ prc: 'posted', data: {} }),
    aad,
  })
  const frame = {
    ...group.key,
    id: frameID(topicID, ciphertext),
    topicID,
    protocol: 'chat',
    segment: group.access().epoch(),
    position: '01',
  }
  await group.receiver().unwrap({ bytes: ciphertext, expectedAAD: aad, frame })
  mux.start()
  mux.retainTopic(topicID)
  await mux.publish({ topicID, payload: new Uint8Array([1]) })
  await mux.fetchTopic({ topicID })
  const publish = vi.spyOn(connection, 'publish')
  const fetch = vi.spyOn(connection, 'fetchTopic')
  const commit = await group.prepareCommit(0)
  const mutationID = crypto.randomUUID()
  const proof = f.holdProof(mutationID)
  f.armWorkFault(mutationID, 'commit-then-reject')
  const removal = batch
    .run({
      source: 'remove',
      prepare: async (scope) => {
        const epoch = await scope.readEpoch()
        return scope.prepareCommit({
          admission: testAdmission,
          commit,
          context: {
            adoption: (staged) => ({
              mutationID,
              changes: {
                commitOnce: null,
                cursor: { position: asLogPosition('01'), epoch: staged.epochAfter },
                putApplied: [
                  {
                    epoch,
                    digest: digestAppliedCommit(commit),
                    payloadDigest: 'remove',
                    sequenceID: asLogPosition('01'),
                    opID: null,
                    removed: staged.removed,
                  },
                ],
              },
            }),
          },
        })
      },
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    )
  let completing: Promise<void> | undefined
  try {
    await Promise.race([
      proof.started,
      removal.then((error) => {
        throw error ?? new Error('Proof not retained')
      }),
    ])
    expect(group.access().admission().admissible, 'terminal observation is still delayed').toBe(
      true,
    )
    const attempts = await Promise.all(
      [
        () => mux.publish({ topicID, payload: new Uint8Array([2]) }),
        () => mux.fetchTopic({ topicID }),
      ].map((invoke) =>
        Promise.resolve()
          .then<unknown>(() => invoke())
          .catch((error: unknown) => error),
      ),
    )
    for (const result of attempts) expect(result).toBeInstanceOf(PeerRemovedError)
    expect(publish, 'actual publish invocation stays zero before proof').not.toHaveBeenCalled()
    expect(fetch, 'actual fetch invocation stays zero before proof').not.toHaveBeenCalled()
    const restores = f.restores()
    const recoveryAttempt = Promise.resolve()
      .then(() => mls.createRecoveryRequest({ requestID: 'closed' }))
      .catch((error: unknown) => error)
    let completed = false
    completing = createHandlerCompletion({ persistence: f.device.groups, key: group.key })
      .complete([frame.id])
      .then(() => {
        completed = true
      })
    await flushReady()
    expect(completed, 'unknown terminal outcome retains the owner ahead of completion').toBe(false)
    expect(f.restores(), 'queued recovery starts no private restoration before proof').toBe(
      restores,
    )
    proof.release()
    expect(await removal).toBeUndefined()
    await completing
    expect(await recoveryAttempt).toBeInstanceOf(PeerRemovedError)
    expect(completed).toBe(true)
    expect(await group.access().pending.list()).toEqual([])
  } finally {
    proof.release()
    await removal
    await completing
    await mux.dispose()
    await connection.disconnect()
    await wire.dispose()
    await group.close()
  }
})
