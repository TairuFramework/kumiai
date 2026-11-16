import type { OwnIdentity } from '@kokuin/token'
import { encodeEventFrame } from '@kumiai/broadcast'
import {
  type ControllerBinding,
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
  signLedgerEntry,
  verifyLedgerEntry,
} from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import {
  APP_TOPIC_LABEL,
  encodeAppAAD,
  type GroupHandlerMetadata,
  protocolTopic,
} from '@kumiai/rpc'
import { describe, expect, test, vi } from 'vitest'

import { sealDeliveredEntries } from '../../../packages/mls-rpc/test/fixtures/delivered-entries.js'
import { createRealGroup } from '../../../packages/mls-rpc/test/fixtures/real-group.js'
import {
  buildInviteCommit,
  buildLedgerCommit,
  buildRemoveCommit,
  createEntryBodies,
  createFoundingGroup,
  joinFromWelcome,
  type Member,
  makeMember,
  mintInvite,
  newIdentity,
  restoreMemberHandle,
} from './app-lane-e2e.js'
import { createWireHub } from './log-hub-over-wire.js'

const APP_DELIVERY_TIMEOUT_MS = 60_000

test('a restarted member preserves newly adopted ledger bodies when opening durable app data', async () => {
  const group = await createRealGroup(1, 'restarted-member-ledger')
  const local = group.members[0]
  if (local === undefined) throw new Error('Missing local member')
  const hub = createWireHub()
  const member = makeMember({
    hub,
    identity: local.identity,
    group: local.handle,
    entrySlot: local.slot,
  })
  let restarted: Member | undefined
  try {
    await member.peer.replay()
    await member.peer.dispose()
    await member.disconnect()
    restarted = makeMember({
      hub,
      identity: local.identity,
      group: await restoreMemberHandle(member, local.slot),
      entrySlot: local.slot,
      restartOf: member,
    })
    await restarted.peer.replay()
    const token = await signLedgerEntry({
      identity: group.committer.identity,
      entry: {
        type: 'note',
        groupID: local.handle.groupID,
        subject: local.identity.id,
        value: 'after restart',
      },
    })
    const committed = await commitLedgerEntries({ group: group.committer.handle, tokens: [token] })
    const ledger = [...local.handle.ledgerTokens, token]
    await expect(
      restarted.mls.processCommit({
        commit: committed.commitMessage,
        context: {
          sealedEntries: await sealDeliveredEntries(local.handle, [token]),
        },
      }),
    ).resolves.toMatchObject({ applied: true })
    const saved = await restarted.stateStore.saved()
    expect(saved?.ledger).toEqual(ledger)
    const anchor = restarted.anchorStore.stored()
    if (anchor === null) throw new Error('Missing anchor')
    const topicID = protocolTopic({ secret: anchor.secret, epoch: anchor.epoch, protocol: 'chat' })
    const aad = encodeAppAAD({ topicID, intent: 'log' })
    const plaintext = encodeEventFrame({ prc: 'chat/posted', data: { afterRestart: true } })
    const sealed = await committed.newGroup.encrypt({ plaintext, aad })
    await expect(
      restarted.crypto.unwrap({
        bytes: sealed,
        expectedAAD: aad,
        frame: {
          ...restarted.control.key,
          id: 'after-restart',
          topicID,
          protocol: 'chat',
          segment: anchor.epoch,
          position: '000000000001',
        },
      }),
    ).resolves.toMatchObject({ payload: plaintext })
    expect((await restarted.stateStore.saved())?.ledger).toEqual(ledger)
    expect((await restoreMemberHandle(restarted, local.slot)).ledgerTokens).toEqual(ledger)
  } finally {
    await restarted?.peer.dispose()
    await member.peer.dispose()
    await hub.dispose()
  }
})

test('an ambiguous open save retains plaintext with the consumed MLS key across restart', async () => {
  const group = await createRealGroup(1, 'ambiguous-member-open')
  const local = group.members[0]
  if (local === undefined) throw new Error('Missing local member')
  const hub = createWireHub()
  const member = makeMember({
    hub,
    identity: local.identity,
    group: local.handle,
    entrySlot: local.slot,
  })
  let restarted: Member | undefined
  try {
    await member.peer.replay()
    const anchor = member.anchorStore.stored()
    if (anchor === null) throw new Error('Missing anchor')
    const topicID = protocolTopic({ secret: anchor.secret, epoch: anchor.epoch, protocol: 'chat' })
    const aad = encodeAppAAD({ topicID, intent: 'log' })
    const sealed = await group.committer.handle.encrypt({
      plaintext: encodeEventFrame({ prc: 'chat/posted', data: { saved: true } }),
      aad,
    })
    const frame = {
      ...member.control.key,
      id: 'ambiguous-open',
      topicID,
      protocol: 'chat',
      segment: anchor.epoch,
      position: '000000000001',
    }
    member.stateStore.database.commitThenRejectNext('save')
    await Promise.resolve(member.crypto.unwrap({ bytes: sealed, expectedAAD: aad, frame })).catch(
      () => {},
    )
    expect(await member.crypto.pending?.list()).toHaveLength(1)
    await member.peer.dispose()
    await member.disconnect()
    const seen: Array<unknown> = []
    restarted = makeMember({
      hub,
      identity: local.identity,
      group: await restoreMemberHandle(member, local.slot),
      entrySlot: local.slot,
      restartOf: member,
      handlers: {
        'chat/posted': async (event: { data: unknown }) => {
          seen.push(event.data)
        },
      },
    })
    await restarted.peer.replay()
    await vi.waitFor(() => expect(seen).toEqual([{ saved: true }]))
    await vi.waitFor(async () => expect(await restarted?.crypto.pending?.list()).toEqual([]))
  } finally {
    await restarted?.peer.dispose()
    await member.peer.dispose()
    await hub.dispose()
  }
})

const flush = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms))

const lifecycle = (await import(
  new URL('../../../packages/mls/test/fixtures/lifecycle-pipeline.ts', import.meta.url).href
)) as {
  agent: (byte: number) => OwnIdentity
  timedBinding: (params: {
    identity: OwnIdentity
    iat: number
    exp: number
    parent?: string
    issuer?: OwnIdentity
  }) => Promise<ControllerBinding>
}

test('the app-lane invite build publishes its preservation clock and delivers the input invite', async () => {
  const hub = createWireHub()
  const aliceID = lifecycle.agent(41)
  const bobID = lifecycle.agent(51)
  const carolID = lifecycle.agent(52)
  const now = Math.floor(Date.now() / 1000)
  const creatorBinding = await lifecycle.timedBinding({
    identity: aliceID,
    iat: now - 20,
    exp: now + 1000,
  })
  const aliceSlot = createLedgerEntrySlot()
  const carolSlot = createLedgerEntrySlot()
  const bobSlot = createLedgerEntrySlot()
  const { group } = await createGroup({
    identity: aliceID,
    groupID: 'app-lane-preservation-clock',
    controller: creatorBinding,
    controllerLog: { chain: creatorBinding.prefix, events: [] },
    resolveLedgerEntries: aliceSlot.resolve,
  })
  const staleBundle = await createKeyPackageBundle({
    identity: bobID,
    controller: await lifecycle.timedBinding({ identity: bobID, iat: now - 10, exp: now + 1000 }),
  })
  const stale = await createInvite({ group, identity: aliceID, recipientDID: bobID.id })
  const withBob = await commitInvite({
    group,
    keyPackage: staleBundle.publicPackage,
    invite: stale.invite,
  })
  const carolBundle = await createKeyPackageBundle({
    identity: carolID,
    controller: await lifecycle.timedBinding({ identity: carolID, iat: now - 20, exp: now + 1000 }),
  })
  const carolInvite = await createInvite({
    group: withBob.newGroup,
    identity: aliceID,
    recipientDID: carolID.id,
  })
  const withCarol = await commitInvite({
    group: withBob.newGroup,
    keyPackage: carolBundle.publicPackage,
    invite: carolInvite.invite,
  })
  const { group: carolGroup } = await processWelcome({
    identity: carolID,
    invite: carolInvite.invite,
    welcome: withCarol.welcomeMessage,
    keyPackageBundle: carolBundle,
    options: { resolveLedgerEntries: carolSlot.resolve },
  })
  const alice = makeMember({
    hub,
    identity: aliceID,
    group: withCarol.newGroup,
    entrySlot: aliceSlot,
  })
  const carol = makeMember({
    hub,
    identity: carolID,
    group: carolGroup,
    entrySlot: carolSlot,
  })
  try {
    await flush()
    const { invite } = await createInvite({
      group: alice.handle(),
      identity: aliceID,
      recipientDID: bobID.id,
    })
    const bundle = await createKeyPackageBundle({
      identity: bobID,
      controller: await lifecycle.timedBinding({
        identity: bobID,
        iat: now - 5,
        exp: now + 1000,
        parent: creatorBinding.capability,
        issuer: aliceID,
      }),
    })
    let welcome: Uint8Array | undefined
    let deliveredInvite: typeof invite | undefined
    const request = buildInviteCommit(alice, { invite, bundle }, (message, acceptedInvite) => {
      welcome = message
      deliveredInvite = acceptedInvite
    })
    await alice.peer.commit(request)
    const clock = alice.handle().ledgerTokens.at(-1)
    if (clock == null) throw new Error('Missing preservation clock')
    expect((await verifyLedgerEntry({ token: clock }))?.entry.value).toEqual({
      op: 'clock',
      time: now - 10,
    })
    await vi.waitFor(() => expect(carol.handle().epoch).toBe(alice.handle().epoch))
    expect(carol.handle().ledgerTokens).toEqual(alice.handle().ledgerTokens)
    expect(deliveredInvite?.ledgerEntries).toEqual(alice.handle().ledgerTokens)
    if (welcome == null || deliveredInvite == null) throw new Error('Missing accepted Welcome')
    const joined = await joinFromWelcome({
      identity: bobID,
      invite: deliveredInvite,
      welcome,
      bundle,
      ratchetTree: alice.handle().state.ratchetTree,
      entrySlot: bobSlot,
    })
    expect(joined.ledgerTokens).toEqual(alice.handle().ledgerTokens)
    expect(joined.registry.controllers.get(creatorBinding.id)?.timeFloor).toBe(now - 10)
    const payload = new TextEncoder().encode('app-lane preserved time')
    await expect(
      carol.handle().decrypt({ message: await joined.encrypt({ plaintext: payload }) }),
    ).resolves.toMatchObject({
      payload,
      senderDID: bobID.id,
    })
  } finally {
    await alice.disconnect()
    await carol.disconnect()
  }
})

/**
 * The branch's thesis, end to end, with nothing substituted: the real `hub-server` reached
 * over the real Enkaku wire, real `@kumiai/mls` handles doing real MLS, and the real
 * `GroupCrypto` / `GroupMLS` from `@kumiai/mls-rpc`.
 *
 * Every other test of this behaviour in the repo runs against a fake crypto whose
 * `exportSecret` is an XOR of a fixed base — a value any member can compute at any epoch. The
 * one claim that fake structurally could not carry is the one that matters most: that a
 * removed member cannot NAME the group's next topic. Here it can be real.
 */
describe('app-lane delivery across a roster rotation, end to end', () => {
  test('honest app history beyond two epochs delivers before catch-up completes', async () => {
    const hub = createWireHub()
    const bodies = createEntryBodies()
    const { createLedgerEntrySlot } = await import('@kumiai/mls-rpc')
    const { commitInvite } = await import('@kumiai/mls')
    const aliceID = newIdentity()
    const bobID = newIdentity()
    const aliceSlot = createLedgerEntrySlot()
    const bobSlot = createLedgerEntrySlot()
    for (const slot of [aliceSlot, bobSlot]) {
      slot.install(async (ids) =>
        ids.map((id) => {
          const token = bodies.get(id)
          if (token == null) throw new Error(`unknown ledger entry ${id}`)
          return token
        }),
      )
    }
    const founding = await createFoundingGroup(aliceID, 'honest-app-lag', aliceSlot)
    const invite = await mintInvite({
      admin: founding,
      adminIdentity: aliceID,
      invitee: bobID,
      bodies,
    })
    const added = await commitInvite({
      group: founding,
      keyPackage: invite.bundle.publicPackage,
      invite: invite.invite,
    })
    const bobHandle = await joinFromWelcome({
      identity: bobID,
      invite: invite.invite,
      welcome: added.welcomeMessage,
      bundle: invite.bundle,
      ratchetTree: added.newGroup.state.ratchetTree,
      entrySlot: bobSlot,
    })
    const alice = makeMember({
      hub,
      identity: aliceID,
      group: added.newGroup,
      entrySlot: aliceSlot,
    })
    await alice.peer.replay()
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'epoch one' } })
    for (let index = 0; index < 3; index++) {
      await alice.peer.commit(buildLedgerCommit(alice, aliceID, `did:key:lag-${index}`, 'member'))
    }
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'epoch four' } })
    const observerID = newIdentity()
    const observer = hub.connect(observerID)
    const anchor = (await alice.anchorStore.load())?.anchor
    if (anchor == null) throw new Error('missing saved anchor')
    const topicID = protocolTopic({ secret: anchor.secret, epoch: anchor.epoch, protocol: 'chat' })
    await observer.subscribe({ subscriberDID: observerID.id, topicID })
    await vi.waitFor(async () => {
      const result = await observer.fetchTopic({ subscriberDID: observerID.id, topicID })
      expect(result.messages).toHaveLength(2)
    })
    const seen: Array<unknown> = []
    const bob = makeMember({
      hub,
      identity: bobID,
      group: bobHandle,
      entrySlot: bobSlot,
      durablePending: true,
      handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
    })
    try {
      await bob.peer.replay()
      await vi.waitFor(() => expect(seen).toEqual([{ text: 'epoch one' }, { text: 'epoch four' }]))
      expect(bob.handle().epoch).toBe(4n)
      const result = await observer.fetchTopic({ subscriberDID: observerID.id, topicID })
      await vi.waitFor(async () =>
        expect(await bob.appCursorStore.stored(topicID)).toBe(result.messages.at(-1)?.sequenceID),
      )
    } finally {
      await alice.peer.dispose()
      await bob.peer.dispose()
      await hub.dispose()
    }
  })

  test('a live unsupported MLS app version completes its cursor without decrypting', async () => {
    const hub = createWireHub()
    const { createLedgerEntrySlot } = await import('@kumiai/mls-rpc')
    const { readMessageEpoch } = await import('@kumiai/mls')
    const identity = newIdentity()
    const slot = createLedgerEntrySlot()
    const handle = await createFoundingGroup(identity, 'unknown-app-version', slot)
    const seen = vi.fn()
    const member = makeMember({
      hub,
      identity,
      group: handle,
      entrySlot: slot,
      durablePending: true,
      handlers: { 'chat/posted': seen },
    })
    try {
      await member.peer.replay()
      const anchor = (await member.anchorStore.load())?.anchor
      if (anchor == null) throw new Error('missing saved anchor')
      const topicID = protocolTopic({
        secret: anchor.secret,
        epoch: anchor.epoch,
        protocol: 'chat',
      })
      const sealed = await member.crypto.wrap({
        bytes: encodeEventFrame({ prc: 'chat/posted', data: {} }),
        aad: encodeAppAAD({ topicID, intent: 'log' }),
      })
      expect(readMessageEpoch(sealed)).toBe(0n)
      sealed[0] = 255
      sealed[1] = 255
      expect(readMessageEpoch(sealed)).toBeUndefined()
      const opens = vi.spyOn(member.crypto, 'unwrap')
      const observerID = newIdentity()
      const observer = hub.connect(observerID)
      await observer.subscribe({ subscriberDID: observerID.id, topicID })
      const sent = await observer.publish({
        senderDID: observerID.id,
        topicID,
        payload: sealed,
        retain: 'log',
      })
      await vi.waitFor(async () =>
        expect(await member.appCursorStore.stored(topicID)).toBe(sent.sequenceID),
      )
      expect(opens).not.toHaveBeenCalled()
      expect((await member.crypto.pending?.list())?.length).toBe(0)
      expect(seen).not.toHaveBeenCalled()
      expect((await member.control.load()).controlHold).toBeNull()
      expect((await member.control.load()).forkHalt).toBeNull()
    } finally {
      await member.peer.dispose()
      await hub.dispose()
    }
  })

  /**
   * The whole thesis in one scenario: a member is away while the group both talks and changes
   * its roster twice — an add AND a remove, so the anchor rotates for both reasons — and comes
   * back to find every message it missed, in order, exactly once, across the rotation.
   *
   * Two invariants carry it here that no fake can express, and both are about opening:
   *
   * - A live frame is opened ONCE. Opening consumes the frame's ratchet key on a real handle,
   *   so the two consumers this lane puts on one topic share a single open.
   * - A commit's entry blob is opened with a DERIVED key, not as an application message. The MLS
   *   port opens it from inside the apply of the very commit that carries it, where an open that
   *   spends a ratchet generation or touches handle state is unsound however it is scheduled.
   */
  test(
    'an absent member returns and receives every message it missed, in order, exactly once',
    async () => {
      const hub = createWireHub()
      const bodies = createEntryBodies()

      const aliceID = newIdentity()
      const bobID = newIdentity()
      const carolID = newIdentity()
      const daveID = newIdentity()

      // --- The founding group, built out of band: three members at epoch 2. -----------------
      // These commits predate the peers, so the hub's commit log starts empty and every frame
      // on it below is one a peer actually published.
      const aliceSlot = (await import('@kumiai/mls-rpc')).createLedgerEntrySlot()
      const bobSlot = (await import('@kumiai/mls-rpc')).createLedgerEntrySlot()
      const carolSlot = (await import('@kumiai/mls-rpc')).createLedgerEntrySlot()
      const daveSlot = (await import('@kumiai/mls-rpc')).createLedgerEntrySlot()
      for (const slot of [aliceSlot, bobSlot, carolSlot, daveSlot]) {
        slot.install(async (ids) =>
          ids.map((id) => {
            const token = bodies.get(id)
            if (token == null) throw new Error(`unknown ledger entry ${id}`)
            return token
          }),
        )
      }

      let aliceHandle = await createFoundingGroup(aliceID, 'app-lane-e2e', aliceSlot)

      const bobMaterial = await mintInvite({
        admin: aliceHandle,
        adminIdentity: aliceID,
        invitee: bobID,
        bodies,
      })
      const { commitInvite } = await import('@kumiai/mls')
      const addBob = await commitInvite({
        group: aliceHandle,
        keyPackage: bobMaterial.bundle.publicPackage,
        invite: bobMaterial.invite,
      })
      aliceHandle = addBob.newGroup
      const bobHandle = await joinFromWelcome({
        identity: bobID,
        invite: bobMaterial.invite,
        welcome: addBob.welcomeMessage,
        bundle: bobMaterial.bundle,
        ratchetTree: aliceHandle.state.ratchetTree,
        entrySlot: bobSlot,
      })

      const carolMaterial = await mintInvite({
        admin: aliceHandle,
        adminIdentity: aliceID,
        invitee: carolID,
        bodies,
      })
      const addCarol = await commitInvite({
        group: aliceHandle,
        keyPackage: carolMaterial.bundle.publicPackage,
        invite: carolMaterial.invite,
      })
      aliceHandle = addCarol.newGroup
      const carolHandle = await joinFromWelcome({
        identity: carolID,
        invite: carolMaterial.invite,
        welcome: addCarol.welcomeMessage,
        bundle: carolMaterial.bundle,
        ratchetTree: aliceHandle.state.ratchetTree,
        entrySlot: carolSlot,
      })
      await bobHandle.processMessage({ message: addCarol.commitMessage })

      expect(aliceHandle.epoch).toBe(2n)
      expect(bobHandle.epoch).toBe(2n)
      expect(carolHandle.epoch).toBe(2n)

      // --- Peers. Carol's is NOT started: she is the member who is away. ---------------------
      const alicePosted: Array<unknown> = []
      const bobPosted: Array<unknown> = []
      const alice = makeMember({
        hub,
        identity: aliceID,
        group: aliceHandle,
        entrySlot: aliceSlot,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void alicePosted.push(ctx.data) },
      })
      const bob = makeMember({
        hub,
        identity: bobID,
        group: bobHandle,
        entrySlot: bobSlot,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void bobPosted.push(ctx.data) },
      })
      await flush()

      // --- Messages on the first segment. ----------------------------------------------------
      await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'one' } })
      // Dispatch accepts locally. The other sender must observe publication before sending.
      await vi.waitFor(() => expect(bobPosted).toEqual([{ text: 'one' }]), {
        timeout: APP_DELIVERY_TIMEOUT_MS,
      })
      await bob.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'two' } })
      await vi.waitFor(() => expect(alicePosted).toEqual([{ text: 'two' }]), {
        timeout: APP_DELIVERY_TIMEOUT_MS,
      })

      const anchorBefore = alice.peer.anchorEpoch()

      // --- The roster changes twice: an ADD and a REMOVE. Both rotate the anchor, for
      //     different reasons — the add because the member set grew, the remove because a leaf
      //     was dropped and the evicted member must not follow the group onto its next topic.
      const daveMaterial = await mintInvite({
        admin: alice.handle(),
        adminIdentity: aliceID,
        invitee: daveID,
        bodies,
      })
      let daveWelcome: Uint8Array | undefined
      const addResult = await alice.peer.commit(
        buildInviteCommit(alice, daveMaterial, (welcome) => {
          daveWelcome = welcome
        }),
      )
      // `lost` is how the lane reports a commit that did not land. Absent means accepted.
      expect(addResult.position).toBeTypeOf('string')
      await flush()

      const removeResult = await alice.peer.commit(buildRemoveCommit(alice, bobID.id))
      expect(removeResult.position).toBeTypeOf('string')
      await flush()

      expect(alice.handle().epoch).toBe(4n)
      expect(daveWelcome).toBeDefined()

      // The anchor moved: the group is on a different topic than it was.
      const anchorAfter = alice.peer.anchorEpoch()
      expect(anchorAfter).not.toBe(anchorBefore)

      // --- Messages on the new segment. ------------------------------------------------------
      await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'three' } })
      await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'four' } })
      await flush()

      // Nothing reached Carol: she was never online, and a subscription back-fills nothing.
      const carolPosted: Array<unknown> = []
      const delivered = Promise.withResolvers<void>()

      // --- Carol comes back. Her handle is still at epoch 2. ---------------------------------
      expect(carolHandle.epoch).toBe(2n)
      const carol = makeMember({
        hub,
        identity: carolID,
        group: carolHandle,
        entrySlot: carolSlot,
        handlers: {
          'chat/posted': (ctx: { data: unknown }) => {
            carolPosted.push(ctx.data)
            if (carolPosted.length === 4) delivered.resolve()
          },
        },
      })
      await delivered.promise

      // She walked the commit log to the head...
      expect(carol.handle().epoch).toBe(4n)
      // ...and every message she missed arrived, in order, exactly once — across the rotation,
      // each opened at the epoch it was sealed at.
      expect(carolPosted).toEqual([
        { text: 'one' },
        { text: 'two' },
        { text: 'three' },
        { text: 'four' },
      ])

      await alice.peer.dispose()
      await bob.peer.dispose()
      await carol.peer.dispose()
      await hub.dispose()
    },
    3 * APP_DELIVERY_TIMEOUT_MS,
  )

  /**
   * The claim the XOR fake structurally could not carry. Bob was removed at epoch 4. He keeps,
   * for life, every exporter secret he ever held and every topic he ever derived from them —
   * and epoch numbers are a counter he can enumerate. The group's protection is that the
   * post-removal epoch's exporter secret is not among them and cannot be reached from what he
   * holds, which is true only against real MLS.
   */
  test('a removed member cannot derive the group topic the group rotated onto', async () => {
    const hub = createWireHub()
    const bodies = createEntryBodies()
    const { createLedgerEntrySlot } = await import('@kumiai/mls-rpc')
    const { commitInvite } = await import('@kumiai/mls')

    const aliceID = newIdentity()
    const bobID = newIdentity()
    const aliceSlot = createLedgerEntrySlot()
    const bobSlot = createLedgerEntrySlot()
    for (const slot of [aliceSlot, bobSlot]) {
      slot.install(async (ids) =>
        ids.map((id) => {
          const token = bodies.get(id)
          if (token == null) throw new Error(`unknown ledger entry ${id}`)
          return token
        }),
      )
    }

    let aliceHandle = await createFoundingGroup(aliceID, 'removed-blind-e2e', aliceSlot)
    const material = await mintInvite({
      admin: aliceHandle,
      adminIdentity: aliceID,
      invitee: bobID,
      bodies,
    })
    const added = await commitInvite({
      group: aliceHandle,
      keyPackage: material.bundle.publicPackage,
      invite: material.invite,
    })
    aliceHandle = added.newGroup
    const bobHandle = await joinFromWelcome({
      identity: bobID,
      invite: material.invite,
      welcome: added.welcomeMessage,
      bundle: material.bundle,
      ratchetTree: aliceHandle.state.ratchetTree,
      entrySlot: bobSlot,
    })

    const alice = makeMember({ hub, identity: aliceID, group: aliceHandle, entrySlot: aliceSlot })
    const bob = makeMember({ hub, identity: bobID, group: bobHandle, entrySlot: bobSlot })
    await flush()

    // Everything Bob holds while he is still a member — including the exact topic the group
    // is on, which he can name because he is on it.
    const bobSecretAsMember = await bob
      .handle()
      .exportSecret({ label: APP_TOPIC_LABEL, context: new Uint8Array() })
    const topicAsMember = protocolTopic({
      secret: bobSecretAsMember,
      epoch: Number(bob.handle().epoch),
      protocol: 'chat',
    })

    const removal = await alice.peer.commit(buildRemoveCommit(alice, bobID.id))
    expect(removal.position).toBeTypeOf('string')
    await flush()
    expect(alice.handle().epoch).toBe(2n)

    // The group's topic after the rotation.
    const groupSecret = await alice
      .handle()
      .exportSecret({ label: APP_TOPIC_LABEL, context: new Uint8Array() })
    const groupTopic = protocolTopic({
      secret: groupSecret,
      epoch: Number(alice.handle().epoch),
      protocol: 'chat',
    })
    expect(groupTopic).not.toBe(topicAsMember)

    // Bob's handle never advanced — the remove commit's UpdatePath excludes his leaf, so
    // there is no message that could have carried him forward.
    expect(bob.handle().epoch).toBe(1n)

    // Nothing Bob holds names the group's new topic. Not his own secret, at any epoch number
    // he cares to try — and enumerating them is free.
    const bobsGuesses = new Set<string>()
    const bobSecret = await bob
      .handle()
      .exportSecret({ label: APP_TOPIC_LABEL, context: new Uint8Array() })
    for (let epoch = 0; epoch <= 8; epoch++) {
      bobsGuesses.add(protocolTopic({ secret: bobSecret, epoch, protocol: 'chat' }))
      bobsGuesses.add(protocolTopic({ secret: bobSecretAsMember, epoch, protocol: 'chat' }))
    }
    // ...nor the lifelong recovery secret, which really is his for life.
    const recovery = await bob.mls.exportRecoverySecret()
    for (let epoch = 0; epoch <= 8; epoch++) {
      bobsGuesses.add(protocolTopic({ secret: recovery, epoch, protocol: 'chat' }))
    }

    expect(bobsGuesses.has(topicAsMember)).toBe(true) // the enumeration is real: it finds the old one
    expect(bobsGuesses.has(groupTopic)).toBe(false) // and it cannot reach the new one

    await alice.peer.dispose()
    await bob.peer.dispose()
    await hub.dispose()
  })

  /**
   * The durable cursor survives a restart: nothing lost, nothing duplicated.
   *
   * No roster change here, so nothing rotates: what is under test is the read position alone,
   * and the two deliverers that write it — the pull that hands over the backlog and the live
   * push that resumes behind it — agreeing about where the member had got to.
   */
  test(
    'a peer restarted mid-history loses nothing and duplicates nothing',
    async () => {
      const hub = createWireHub()
      const bodies = createEntryBodies()
      const { createLedgerEntrySlot } = await import('@kumiai/mls-rpc')
      const { commitInvite } = await import('@kumiai/mls')

      const aliceID = newIdentity()
      const bobID = newIdentity()
      const aliceSlot = createLedgerEntrySlot()
      const bobSlot = createLedgerEntrySlot()
      for (const slot of [aliceSlot, bobSlot]) {
        slot.install(async (ids) =>
          ids.map((id) => {
            const token = bodies.get(id)
            if (token == null) throw new Error(`unknown ledger entry ${id}`)
            return token
          }),
        )
      }

      let aliceHandle = await createFoundingGroup(aliceID, 'restart-e2e', aliceSlot)
      const material = await mintInvite({
        admin: aliceHandle,
        adminIdentity: aliceID,
        invitee: bobID,
        bodies,
      })
      const added = await commitInvite({
        group: aliceHandle,
        keyPackage: material.bundle.publicPackage,
        invite: material.invite,
      })
      aliceHandle = added.newGroup
      const bobHandle = await joinFromWelcome({
        identity: bobID,
        invite: material.invite,
        welcome: added.welcomeMessage,
        bundle: material.bundle,
        ratchetTree: aliceHandle.state.ratchetTree,
        entrySlot: bobSlot,
      })

      const seen: Array<unknown> = []
      let delivered = Promise.withResolvers<NonNullable<GroupHandlerMetadata['frame']>>()
      const handlers = {
        'chat/posted': (ctx: { data: unknown } & GroupHandlerMetadata) => {
          if (ctx.frame === undefined) throw new Error('Missing durable frame')
          seen.push(ctx.data)
          delivered.resolve(ctx.frame)
        },
      }

      const alice = makeMember({ hub, identity: aliceID, group: aliceHandle, entrySlot: aliceSlot })
      let bob: Member = makeMember({
        hub,
        identity: bobID,
        group: bobHandle,
        entrySlot: bobSlot,
        handlers,
      })
      await flush()

      await alice.peer
        .protocol('chat')
        .dispatch('chat/posted', { data: { text: 'before restart' } })
      const waitForDelivery = async (expected: Array<unknown>) => {
        const frame = await delivered.promise
        expect(seen).toEqual(expected)
        await vi.waitFor(
          async () => {
            expect(seen).toEqual(expected)
            expect(await bob.crypto.pending?.list()).toEqual([])
            expect(await bob.appCursorStore.stored(frame.topicID)).toBe(frame.position)
          },
          { timeout: APP_DELIVERY_TIMEOUT_MS },
        )
      }
      // A callback can precede its completion transaction. Restart only after durable proof.
      await waitForDelivery([{ text: 'before restart' }])

      // Bob's process dies and comes back over everything it persisted — its handle, its
      // anchor store, its cursor store, its journal. The connection goes with the process: the
      // hub holds one receive writer per member, so a restart onto a socket that never closed is
      // refused its push channel and reads by pull alone.
      await bob.peer.dispose()
      await bob.disconnect()
      await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'while away' } })
      await flush()

      const restoredHandle = await restoreMemberHandle(bob, bobSlot)
      delivered = Promise.withResolvers<NonNullable<GroupHandlerMetadata['frame']>>()
      bob = makeMember({
        hub,
        identity: bobID,
        group: restoredHandle,
        entrySlot: bobSlot,
        handlers,
        restartOf: bob,
      })
      await waitForDelivery([{ text: 'before restart' }, { text: 'while away' }])
      await flush(300) // Keep a bounded window for a late duplicate after proven completion.

      // The message sent while he was gone arrived; the one he had already read did not
      // arrive twice. That second half is the durable cursor, and nothing else.
      expect(seen).toEqual([{ text: 'before restart' }, { text: 'while away' }])

      // And a frame published after he is back is delivered live.
      delivered = Promise.withResolvers<NonNullable<GroupHandlerMetadata['frame']>>()
      await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'after restart' } })
      await waitForDelivery([
        { text: 'before restart' },
        { text: 'while away' },
        { text: 'after restart' },
      ])
      await flush()
      expect(seen).toEqual([
        { text: 'before restart' },
        { text: 'while away' },
        { text: 'after restart' },
      ])

      await alice.peer.dispose()
      await bob.peer.dispose()
      await hub.dispose()
    },
    4 * APP_DELIVERY_TIMEOUT_MS,
  )

  /**
   * A frame published while a returning peer is INSIDE its commit walk, over real MLS and a real
   * hub — the branch's load-bearing claim that had only ever run against the fakes.
   *
   * The walk pulls the app segment once and then dispenses it epoch by epoch as it ratchets. A
   * frame that reaches the log AFTER that pull is one no later read of the same pull asks for, and
   * here it is also one the live push is racing to deliver: both deliverers see it, and there is
   * ONE durable read position between them. The publish is hung off the delivery of the first
   * frame, so it lands strictly after the pull and strictly before the walk ends — a timer would
   * race the walk and pass by luck.
   *
   * Roster-neutral commits throughout, so the anchor never moves and there is one app topic for
   * the whole run: what separates the mid-walk frame from the others is WHEN it was published,
   * never which segment it landed on. And it is sealed at the epoch alice is at when she sends it,
   * which is an epoch bob has not reached at the moment it arrives — so it can only be opened once
   * his walk gets there, which is the whole ordering under test.
   */
  test('a frame published while a peer is mid-walk is delivered, in order, exactly once', async () => {
    const hub = createWireHub()
    const bodies = createEntryBodies()
    const { createLedgerEntrySlot } = await import('@kumiai/mls-rpc')
    const { commitInvite } = await import('@kumiai/mls')

    const aliceID = newIdentity()
    const bobID = newIdentity()
    const aliceSlot = createLedgerEntrySlot()
    const bobSlot = createLedgerEntrySlot()
    for (const slot of [aliceSlot, bobSlot]) {
      slot.install(async (ids) =>
        ids.map((id) => {
          const token = bodies.get(id)
          if (token == null) throw new Error(`unknown ledger entry ${id}`)
          return token
        }),
      )
    }

    let aliceHandle = await createFoundingGroup(aliceID, 'mid-walk-e2e', aliceSlot)
    const material = await mintInvite({
      admin: aliceHandle,
      adminIdentity: aliceID,
      invitee: bobID,
      bodies,
    })
    const added = await commitInvite({
      group: aliceHandle,
      keyPackage: material.bundle.publicPackage,
      invite: material.invite,
    })
    aliceHandle = added.newGroup
    const bobHandle = await joinFromWelcome({
      identity: bobID,
      invite: material.invite,
      welcome: added.welcomeMessage,
      bundle: material.bundle,
      ratchetTree: aliceHandle.state.ratchetTree,
      entrySlot: bobSlot,
    })

    const alice = makeMember({ hub, identity: aliceID, group: aliceHandle, entrySlot: aliceSlot })
    await flush()

    // Bob is away. One frame at epoch 1, then a roster-neutral commit carrying the group to
    // epoch 2 — the anchor does not move, so both frames live on one topic.
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch one' } })
    const advanced = await alice.peer.commit(
      buildLedgerCommit(alice, aliceID, `did:key:subject-${Date.now()}`, 'member'),
    )
    expect(advanced.position).toBeTypeOf('string')
    await flush()
    expect(alice.handle().epoch).toBe(2n)

    const seen: Array<unknown> = []
    let injected = false
    const bob = makeMember({
      hub,
      identity: bobID,
      group: bobHandle,
      entrySlot: bobSlot,
      handlers: {
        'chat/posted': async (ctx: { data: unknown }) => {
          seen.push(ctx.data)
          if (injected) return
          injected = true
          // Bob's walk has pulled the segment and has not yet applied the commit that leaves
          // epoch 1. Alice publishes at epoch 2 — an epoch bob is not at yet.
          await alice.peer
            .protocol('chat')
            .dispatch('chat/posted', { data: { text: 'mid-walk, at two' } })
        },
      },
    })
    await expect
      .poll(() => seen, { timeout: APP_DELIVERY_TIMEOUT_MS })
      .toEqual([{ text: 'at epoch one' }, { text: 'mid-walk, at two' }])

    expect(bob.handle().epoch).toBe(2n)
    expect(seen).toEqual([{ text: 'at epoch one' }, { text: 'mid-walk, at two' }])

    await alice.peer.dispose()
    await bob.peer.dispose()
    await hub.dispose()
  })

  /**
   * A RESTART MID-WALK, over real MLS and a real hub: the process dies partway through the walk
   * that is catching it up, and comes back over everything it persisted.
   *
   * The first handler suspends without completing. The walk applies one commit, then suspends
   * before processing the next. The test body kills the peer and socket at that boundary.
   * Restart must replay the unfinished delivery and resume from the persisted MLS state,
   * without reopening a frame whose ratchet key was already consumed.
   */
  test('a peer that dies mid-walk resumes over its persisted state and loses nothing', async () => {
    const hub = createWireHub()
    const bodies = createEntryBodies()
    const { createLedgerEntrySlot } = await import('@kumiai/mls-rpc')
    const { commitInvite } = await import('@kumiai/mls')

    const aliceID = newIdentity()
    const bobID = newIdentity()
    const aliceSlot = createLedgerEntrySlot()
    const bobSlot = createLedgerEntrySlot()
    for (const slot of [aliceSlot, bobSlot]) {
      slot.install(async (ids) =>
        ids.map((id) => {
          const token = bodies.get(id)
          if (token == null) throw new Error(`unknown ledger entry ${id}`)
          return token
        }),
      )
    }

    let aliceHandle = await createFoundingGroup(aliceID, 'restart-mid-walk-e2e', aliceSlot)
    const material = await mintInvite({
      admin: aliceHandle,
      adminIdentity: aliceID,
      invitee: bobID,
      bodies,
    })
    const added = await commitInvite({
      group: aliceHandle,
      keyPackage: material.bundle.publicPackage,
      invite: material.invite,
    })
    aliceHandle = added.newGroup
    const bobHandle = await joinFromWelcome({
      identity: bobID,
      invite: material.invite,
      welcome: added.welcomeMessage,
      bundle: material.bundle,
      ratchetTree: aliceHandle.state.ratchetTree,
      entrySlot: bobSlot,
    })

    const alice = makeMember({ hub, identity: aliceID, group: aliceHandle, entrySlot: aliceSlot })
    await flush()

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch one' } })
    const seen: Array<unknown> = []
    const firstDelivery = Promise.withResolvers<void>()
    const walkSuspended = Promise.withResolvers<void>()
    const abandoned = new Promise<never>(() => {})
    let crashOnDelivery = true
    const deliveries: Array<GroupHandlerMetadata & { data: unknown }> = []
    const handlers = {
      'chat/posted': async (ctx: { data: unknown } & GroupHandlerMetadata) => {
        deliveries.push({
          data: ctx.data,
          epoch: ctx.epoch,
          incarnation: ctx.incarnation,
          frame: ctx.frame,
          idempotencyKey: ctx.idempotencyKey,
        })
        seen.push(ctx.data)
        if (!crashOnDelivery) return
        crashOnDelivery = false
        firstDelivery.resolve()
        // A killed process never completes its in-flight handler.
        await abandoned
      },
    }

    let bob: Member = makeMember({
      hub,
      identity: bobID,
      group: bobHandle,
      entrySlot: bobSlot,
      handlers,
      durablePending: true,
    })
    await firstDelivery.promise
    expect(bob.handle().epoch).toBe(1n)
    const processCommit = bob.mls.processCommit.bind(bob.mls)
    bob.mls.processCommit = async (...args) => {
      if (bob.handle().epoch === 2n) {
        walkSuspended.resolve()
        await abandoned
      }
      return await processCommit(...args)
    }

    // One topic, three seal epochs. Stop the walk after its first persisted ratchet.
    for (const [index, value] of [['a', 'member'] as const, ['b', 'member'] as const].entries()) {
      const result = await alice.peer.commit(
        buildLedgerCommit(alice, aliceID, `did:key:subject-${value[0]}-${index}`, value[1]),
      )
      expect(result.position).toBeTypeOf('string')
      await flush()
      await alice.peer
        .protocol('chat')
        .dispatch('chat/posted', { data: { text: `at epoch ${Number(alice.handle().epoch)}` } })
      await flush()
    }
    expect(alice.handle().epoch).toBe(3n)
    await walkSuspended.promise
    expect(bob.handle().epoch).toBe(2n)
    // Stop both peer and socket outside the handler, which cannot await its own disposal.
    await bob.peer.dispose()
    await bob.disconnect()

    // It died partway: the first frame reached the host and the walk did not finish.
    expect(seen).toEqual([{ text: 'at epoch one' }])
    expect(bob.handle().epoch).toBe(2n)
    expect((await bob.crypto.pending?.list())?.length).toBeGreaterThanOrEqual(1)

    const restoredHandle = await restoreMemberHandle(bob, bobSlot)
    expect(restoredHandle.epoch).toBe(2n)
    bob = makeMember({
      hub,
      identity: bobID,
      group: restoredHandle,
      entrySlot: bobSlot,
      handlers,
      restartOf: bob,
    })
    await vi.waitFor(
      () => {
        expect(bob.handle().epoch).toBe(3n)
        expect(seen).toHaveLength(4)
      },
      { timeout: 15_000 },
    )
    // Room for a duplicate to show up before the exact check below.
    await flush()

    // The second process finished the walk, in order, and lost nothing.
    //
    // The first process persisted the opened record with the consumed ratchet state, then died
    // before its handler completed. The restart replays it because the cursor was not advanced.
    expect(bob.handle().epoch).toBe(3n)
    expect(deliveries[1]).toEqual(deliveries[0])
    expect(deliveries[0]).toMatchObject({ epoch: 1, incarnation: bob.control.key.incarnation })
    expect(deliveries[0]?.frame).toBeDefined()
    expect(deliveries[0]?.idempotencyKey).toBeTypeOf('string')
    expect(seen).toEqual([
      { text: 'at epoch one' },
      { text: 'at epoch one' },
      { text: 'at epoch 2' },
      { text: 'at epoch 3' },
    ])
    expect((await bob.crypto.pending?.list())?.length).toBe(0)

    await alice.peer.dispose()
    await bob.peer.dispose()
    await hub.dispose()
  }, 30_000)

  /**
   * A RESTARTED member that AUTHORS, over real MLS: the admin dies, comes back over its persisted
   * state, and the first thing the second process does is commit — rather than only catching up on
   * somebody else's commits, which is every other restart test in this file.
   *
   * The distinction is not cosmetic. A received commit is applied by `processMessage`, which
   * mutates the handle IN PLACE; an authored one produces a NEW handle object that the peer swaps
   * in from `onAccepted`. Only the second path replaces the reference `createGroupCrypto` reads,
   * which is the event the shared access instance must survive. Nothing else in the
   * repo reaches it against a real ratchet.
   *
   * A LEDGER commit, so the roster does not change and the app-lane anchor does not rotate: the
   * group stays on one topic across the epoch change, and what is under test is the seal, not the
   * topic derivation (which `peer-anchor-*` already covers).
   */
  test('a restarted admin authors its own commit and seals at the epoch it adopted', async () => {
    const hub = createWireHub()
    const bodies = createEntryBodies()
    const { createLedgerEntrySlot } = await import('@kumiai/mls-rpc')
    const { commitInvite } = await import('@kumiai/mls')

    const aliceID = newIdentity()
    const bobID = newIdentity()
    const aliceSlot = createLedgerEntrySlot()
    const bobSlot = createLedgerEntrySlot()
    for (const slot of [aliceSlot, bobSlot]) {
      slot.install(async (ids) =>
        ids.map((id) => {
          const token = bodies.get(id)
          if (token == null) throw new Error(`unknown ledger entry ${id}`)
          return token
        }),
      )
    }

    let aliceHandle = await createFoundingGroup(aliceID, 'restart-then-author-e2e', aliceSlot)
    const material = await mintInvite({
      admin: aliceHandle,
      adminIdentity: aliceID,
      invitee: bobID,
      bodies,
    })
    const added = await commitInvite({
      group: aliceHandle,
      keyPackage: material.bundle.publicPackage,
      invite: material.invite,
    })
    aliceHandle = added.newGroup
    const bobHandle = await joinFromWelcome({
      identity: bobID,
      invite: material.invite,
      welcome: added.welcomeMessage,
      bundle: material.bundle,
      ratchetTree: aliceHandle.state.ratchetTree,
      entrySlot: bobSlot,
    })

    const seen: Array<unknown> = []
    // Event-driven rather than a fixed sleep: the exposed wait below must cover Bob applying the
    // commit AND opening the frame, and on slow CI a fixed sleep's failure mode is `seen` empty.
    let deliverSeen = () => {}
    const delivered = new Promise<void>((resolve) => {
      deliverSeen = resolve
    })
    const bob = makeMember({
      hub,
      identity: bobID,
      group: bobHandle,
      entrySlot: bobSlot,
      handlers: {
        'chat/posted': (ctx: { data: unknown }) => {
          seen.push(ctx.data)
          deliverSeen()
        },
      },
    })
    let alice: Member = makeMember({
      hub,
      identity: aliceID,
      group: aliceHandle,
      entrySlot: aliceSlot,
    })
    await flush()
    expect(alice.handle().epoch).toBe(1n)

    // The process dies: the peer stops and the socket goes with it.
    await alice.peer.dispose()
    await alice.disconnect()

    const restoredHandle = await restoreMemberHandle(alice, aliceSlot)
    alice = makeMember({
      hub,
      identity: aliceID,
      group: restoredHandle,
      entrySlot: aliceSlot,
      restartOf: alice,
    })
    await flush()
    expect(alice.handle().epoch).toBe(1n)

    // Captured BEFORE the commit — a ledger commit does not rotate the anchor, but it does
    // rotate the live exporter secret, so this must be read at epoch 1.
    const anchorSecret = await alice
      .handle()
      .exportSecret({ label: APP_TOPIC_LABEL, context: new Uint8Array() })
    const appTopic = protocolTopic({
      secret: anchorSecret,
      epoch: alice.peer.anchorEpoch(),
      protocol: 'chat',
    })

    // The second process's FIRST act is to author, not to catch up.
    const result = await alice.peer.commit(
      buildLedgerCommit(alice, aliceID, 'did:key:subject-after-restart', 'member'),
    )
    expect(result.position).toBeTypeOf('string')
    await flush()
    expect(alice.handle().epoch).toBe(2n)

    // Dispatch resolves after the durable outbox put. The delivery worker publishes afterwards,
    // so the observer waits for the frame before checking its sealing epoch.
    await alice.peer
      .protocol('chat')
      .dispatch('chat/posted', { data: { text: 'authored after a restart' } })

    // The test's name promises the seal landed at the epoch the commit adopted, not merely that
    // a frame arrived: read the epoch off the frame as it sits on the wire, in the clear, from an
    // observer that never touched the group's crypto — the anchor did not rotate (a ledger commit
    // adds/removes no leaf), so the topic is still `appTopic`, but the live exporter secret did,
    // and that is what the frame's cleartext epoch must show.
    const { readMessageEpoch } = await import('@kumiai/mls')
    const observerID = newIdentity()
    const observer = hub.connect(observerID)
    // `fetchTopic` requires a subscription — the store refuses a non-subscriber outright — so the
    // observer joins first. It still reads the frame published before it joined: `fetchTopic`
    // serves the topic's retained LOG (`chat/posted` is `retain: 'log'`, see the `chat` protocol
    // definition in `app-lane-e2e.ts`), which subscribing does not gate.
    await observer.subscribe({ subscriberDID: observerID.id, topicID: appTopic })
    const observed = await vi.waitFor(
      async () => {
        const result = await observer.fetchTopic({
          subscriberDID: observerID.id,
          topicID: appTopic,
        })
        expect(result.messages.length).toBeGreaterThan(0)
        return result
      },
      { timeout: 3000 },
    )
    expect(observed.messages.map((message) => readMessageEpoch(message.payload))).toEqual([2n])

    // And Bob, who applied the same commit, actually opens it.
    await Promise.race([delivered, flush(3000)])
    await flush(50) // let a duplicate, if any, land before the exact toEqual

    expect(bob.handle().epoch).toBe(2n)
    expect(seen).toEqual([{ text: 'authored after a restart' }])

    await alice.peer.dispose()
    await bob.peer.dispose()
    await hub.dispose()
  })
})
