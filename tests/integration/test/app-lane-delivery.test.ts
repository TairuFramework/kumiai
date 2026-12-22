import type { MultiKeyIdentity } from '@kokuin/token'
import {
  type ControllerBinding,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
  verifyLedgerEntry,
} from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { APP_TOPIC_LABEL, protocolTopic } from '@kumiai/rpc'
import { describe, expect, test, vi } from 'vitest'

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
  restoreMemberHandle,
} from './app-lane-e2e.js'
import { fixtureOptions, fixtureToken } from './fixtures/capability-tokens.js'
import { fixtureChain, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { deviceIdentity } from './fixtures/device.js'
import { createWireHub } from './log-hub-over-wire.js'

const flush = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms))

const lifecycle = (await import('./fixtures/lifecycle.js')) as {
  agent: (byte: number) => Promise<MultiKeyIdentity>
  timedBinding: (params: {
    identity: MultiKeyIdentity
    iat: number
    exp: number
    parent?: string
    issuer?: MultiKeyIdentity
  }) => Promise<ControllerBinding>
}

test('the app-lane invite build publishes its preservation clock and delivers the input invite', async () => {
  const hub = createWireHub({ authorize: () => true })
  const aliceID = await lifecycle.agent(41)
  const bobID = await lifecycle.agent(51)
  const carolID = await lifecycle.agent(52)
  const now = Math.floor(Date.now() / 1000)
  const creatorBinding = await lifecycle.timedBinding({
    identity: aliceID,
    iat: now - 20,
    exp: now + 1000,
  })
  const aliceSlot = createLedgerEntrySlot()
  const carolSlot = createLedgerEntrySlot()
  const bobSlot = createLedgerEntrySlot()
  const aliceReceiveEnded = vi.fn()
  const carolReceiveEnded = vi.fn()
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: aliceID,
      groupID: 'app-lane-preservation-clock',
      controller: creatorBinding,
      controllerLog: { chain: fixtureChain(creatorBinding.head), events: [] },
      resolveLedgerEntries: aliceSlot.resolve,
    }),
  )
  const staleBundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: bobID,
      controller: await lifecycle.timedBinding({ identity: bobID, iat: now - 10, exp: now + 1000 }),
    }),
  )
  const stale = await createInvite({ group, identity: aliceID, recipientDID: bobID.id })
  const withBob = await commitInvite({
    identity: aliceID,
    now: Date.now,
    group,
    keyPackage: staleBundle.publicPackage,
    invite: stale.invite,
  })
  const carolBundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: carolID,
      controller: await lifecycle.timedBinding({
        identity: carolID,
        iat: now - 20,
        exp: now + 1000,
      }),
    }),
  )
  const carolInvite = await createInvite({
    group: withBob.newGroup,
    identity: aliceID,
    recipientDID: carolID.id,
  })
  const withCarol = await commitInvite({
    identity: aliceID,
    now: Date.now,
    group: withBob.newGroup,
    keyPackage: carolBundle.publicPackage,
    invite: carolInvite.invite,
  })
  const { group: carolGroup } = await processWelcome({
    identity: carolID,
    invite: carolInvite.invite,
    welcome: withCarol.welcomeMessage,
    keyPackageBundle: carolBundle,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      resolveLedgerEntries: carolSlot.resolve,
    },
  })
  const alice = makeMember({
    hub,
    identity: aliceID,
    group: withCarol.newGroup,
    entrySlot: aliceSlot,
    onReceiveEnded: aliceReceiveEnded,
  })
  const carol = makeMember({
    hub,
    identity: carolID,
    group: carolGroup,
    entrySlot: carolSlot,
    onReceiveEnded: carolReceiveEnded,
  })
  try {
    await flush()
    const { invite } = await createInvite({
      group: alice.handle(),
      identity: aliceID,
      recipientDID: bobID.id,
    })
    const bundle = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: bobID,
        controller: await lifecycle.timedBinding({
          identity: bobID,
          iat: now - 5,
          exp: now + 1000,
          parent: fixtureToken(creatorBinding.capabilityDigest),
          issuer: aliceID,
        }),
      }),
    )
    let welcome: Uint8Array | undefined
    const pending = await buildInviteCommit({
      member: alice,
      material: { invite, bundle },
      deliverWelcome: (message) => {
        welcome = message
      },
    })()
    const result = await alice.peer.commit({ build: async () => pending })
    expect(result.lost).toBeUndefined()
    expect(pending.bodies).toEqual(alice.handle().ledgerTokens)
    const clock = pending.bodies?.at(-1)
    if (clock == null) throw new Error('Missing preservation clock')
    expect((await verifyLedgerEntry({ token: clock }))?.entry.value).toEqual({
      op: 'clock',
      time: now - 10,
    })
    await vi.waitFor(() => expect(carol.handle().epoch).toBe(alice.handle().epoch))
    expect(carol.handle().ledgerTokens).toEqual(alice.handle().ledgerTokens)
    if (welcome == null) throw new Error('Missing accepted Welcome')
    const joined = await joinFromWelcome({
      identity: bobID,
      invite,
      welcome,
      bundle,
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
    expect(aliceReceiveEnded).not.toHaveBeenCalled()
    expect(carolReceiveEnded).not.toHaveBeenCalled()
    await alice.disconnect()
    await carol.disconnect()
    await vi.waitFor(() => {
      expect(aliceReceiveEnded).toHaveBeenCalledExactlyOnceWith({})
      expect(carolReceiveEnded).toHaveBeenCalledExactlyOnceWith({})
    })
    await alice.peer.dispose()
    await carol.peer.dispose()
    await hub.dispose()
  }
})

describe('app-lane delivery across a roster rotation, end to end', () => {
  test('an absent member returns and receives every message it missed, in order, exactly once', async () => {
    const hub = createWireHub({ authorize: () => true })
    const bodies = createEntryBodies()

    const aliceID = await deviceIdentity()
    const bobID = await deviceIdentity()
    const carolID = await deviceIdentity()
    const daveID = await deviceIdentity()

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

    let aliceHandle = await createFoundingGroup({
      creator: aliceID,
      groupID: 'app-lane-e2e',
      entrySlot: aliceSlot,
    })

    const bobMaterial = await mintInvite({
      admin: aliceHandle,
      adminIdentity: aliceID,
      invitee: bobID,
      bodies,
    })
    const { commitInvite } = await import('@kumiai/mls')
    const addBob = await commitInvite({
      identity: aliceID,
      now: Date.now,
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
      entrySlot: bobSlot,
    })

    const carolMaterial = await mintInvite({
      admin: aliceHandle,
      adminIdentity: aliceID,
      invitee: carolID,
      bodies,
    })
    const addCarol = await commitInvite({
      identity: aliceID,
      now: Date.now,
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
      entrySlot: carolSlot,
    })
    await bobHandle.processMessage({ message: addCarol.commitMessage })

    expect(aliceHandle.epoch).toBe(2n)
    expect(bobHandle.epoch).toBe(2n)
    expect(carolHandle.epoch).toBe(2n)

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

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'one' } })
    await bob.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'two' } })
    await flush()

    const anchorBefore = alice.peer.anchorEpoch()

    const daveMaterial = await mintInvite({
      admin: alice.handle(),
      adminIdentity: aliceID,
      invitee: daveID,
      bodies,
    })
    let daveWelcome: Uint8Array | undefined
    const addResult = await alice.peer.commit({
      build: buildInviteCommit({
        member: alice,
        material: daveMaterial,
        deliverWelcome: (welcome) => {
          daveWelcome = welcome
        },
      }),
    })
    expect(addResult.lost).toBeUndefined()
    await flush()

    const removeResult = await alice.peer.commit({ build: buildRemoveCommit(alice, bobID.id) })
    expect(removeResult.lost).toBeUndefined()
    await flush()

    expect(alice.handle().epoch).toBe(4n)
    expect(daveWelcome).toBeDefined()

    const anchorAfter = alice.peer.anchorEpoch()
    expect(anchorAfter).not.toBe(anchorBefore)

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'three' } })
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'four' } })
    await flush()

    const carolPosted: Array<unknown> = []

    expect(carolHandle.epoch).toBe(2n)
    const carol = makeMember({
      hub,
      identity: carolID,
      group: carolHandle,
      entrySlot: carolSlot,
      handlers: { 'chat/posted': (ctx: { data: unknown }) => void carolPosted.push(ctx.data) },
    })
    await flush(400)

    expect(carol.handle().epoch).toBe(4n)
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
  })

  test('a removed member cannot derive the group topic the group rotated onto', async () => {
    const hub = createWireHub({ authorize: () => true })
    const bodies = createEntryBodies()
    const { createLedgerEntrySlot } = await import('@kumiai/mls-rpc')
    const { commitInvite } = await import('@kumiai/mls')

    const aliceID = await deviceIdentity()
    const bobID = await deviceIdentity()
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

    let aliceHandle = await createFoundingGroup({
      creator: aliceID,
      groupID: 'removed-blind-e2e',
      entrySlot: aliceSlot,
    })
    const material = await mintInvite({
      admin: aliceHandle,
      adminIdentity: aliceID,
      invitee: bobID,
      bodies,
    })
    const added = await commitInvite({
      identity: aliceID,
      now: Date.now,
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
      entrySlot: bobSlot,
    })

    const alice = makeMember({ hub, identity: aliceID, group: aliceHandle, entrySlot: aliceSlot })
    const bob = makeMember({ hub, identity: bobID, group: bobHandle, entrySlot: bobSlot })
    await flush()

    const bobSecretAsMember = await bob
      .handle()
      .exportSecret({ label: APP_TOPIC_LABEL, context: new Uint8Array() })
    const topicAsMember = protocolTopic({
      secret: bobSecretAsMember,
      epoch: Number(bob.handle().epoch),
      protocol: 'chat',
    })

    const removal = await alice.peer.commit({ build: buildRemoveCommit(alice, bobID.id) })
    expect(removal.lost).toBeUndefined()
    await flush()
    expect(alice.handle().epoch).toBe(2n)

    const groupSecret = await alice
      .handle()
      .exportSecret({ label: APP_TOPIC_LABEL, context: new Uint8Array() })
    const groupTopic = protocolTopic({
      secret: groupSecret,
      epoch: Number(alice.handle().epoch),
      protocol: 'chat',
    })
    expect(groupTopic).not.toBe(topicAsMember)

    expect(bob.handle().epoch).toBe(1n)

    const bobsGuesses = new Set<string>()
    const bobSecret = await bob
      .handle()
      .exportSecret({ label: APP_TOPIC_LABEL, context: new Uint8Array() })
    for (let epoch = 0; epoch <= 8; epoch++) {
      bobsGuesses.add(protocolTopic({ secret: bobSecret, epoch, protocol: 'chat' }))
      bobsGuesses.add(protocolTopic({ secret: bobSecretAsMember, epoch, protocol: 'chat' }))
    }
    const recovery = await (async () => {
      const { createGroupMLS, simpleHandleAccess } = await import('@kumiai/mls-rpc')
      return await createGroupMLS({
        access: simpleHandleAccess({ handle: () => bob.handle(), adopt: () => {} }),
        identity: bobID,
        entrySlot: bobSlot,
      }).exportRecoverySecret()
    })()
    for (let epoch = 0; epoch <= 8; epoch++) {
      bobsGuesses.add(protocolTopic({ secret: recovery, epoch, protocol: 'chat' }))
    }

    expect(bobsGuesses.has(topicAsMember)).toBe(true)
    expect(bobsGuesses.has(groupTopic)).toBe(false)

    await alice.peer.dispose()
    await bob.peer.dispose()
    await hub.dispose()
  })

  test('a peer restarted mid-history loses nothing and duplicates nothing', async () => {
    const hub = createWireHub({ authorize: () => true })
    const bodies = createEntryBodies()
    const { createLedgerEntrySlot } = await import('@kumiai/mls-rpc')
    const { commitInvite } = await import('@kumiai/mls')

    const aliceID = await deviceIdentity()
    const bobID = await deviceIdentity()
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

    let aliceHandle = await createFoundingGroup({
      creator: aliceID,
      groupID: 'restart-e2e',
      entrySlot: aliceSlot,
    })
    const material = await mintInvite({
      admin: aliceHandle,
      adminIdentity: aliceID,
      invitee: bobID,
      bodies,
    })
    const added = await commitInvite({
      identity: aliceID,
      now: Date.now,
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
      entrySlot: bobSlot,
    })

    const seen: Array<unknown> = []
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) }

    const alice = makeMember({ hub, identity: aliceID, group: aliceHandle, entrySlot: aliceSlot })
    let bob: Member = makeMember({
      hub,
      identity: bobID,
      group: bobHandle,
      entrySlot: bobSlot,
      handlers,
    })
    await flush()

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'before restart' } })
    await flush()
    expect(seen).toEqual([{ text: 'before restart' }])

    await bob.peer.dispose()
    await bob.disconnect()
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'while away' } })
    await flush()

    const restoredHandle = await restoreMemberHandle(bob, bobSlot)
    bob = makeMember({
      hub,
      identity: bobID,
      group: restoredHandle,
      entrySlot: bobSlot,
      handlers,
      restartOf: bob,
    })
    await flush(300)

    expect(seen).toEqual([{ text: 'before restart' }, { text: 'while away' }])

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'after restart' } })
    await flush()
    expect(seen).toEqual([
      { text: 'before restart' },
      { text: 'while away' },
      { text: 'after restart' },
    ])

    await alice.peer.dispose()
    await bob.peer.dispose()
    await hub.dispose()
  })

  test('a frame published while a peer is mid-walk is delivered, in order, exactly once', async () => {
    const hub = createWireHub({ authorize: () => true })
    const bodies = createEntryBodies()
    const { createLedgerEntrySlot } = await import('@kumiai/mls-rpc')
    const { commitInvite } = await import('@kumiai/mls')

    const aliceID = await deviceIdentity()
    const bobID = await deviceIdentity()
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

    let aliceHandle = await createFoundingGroup({
      creator: aliceID,
      groupID: 'mid-walk-e2e',
      entrySlot: aliceSlot,
    })
    const material = await mintInvite({
      admin: aliceHandle,
      adminIdentity: aliceID,
      invitee: bobID,
      bodies,
    })
    const added = await commitInvite({
      identity: aliceID,
      now: Date.now,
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
      entrySlot: bobSlot,
    })

    const alice = makeMember({ hub, identity: aliceID, group: aliceHandle, entrySlot: aliceSlot })
    await flush()

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch one' } })
    const advanced = await alice.peer.commit({
      build: buildLedgerCommit({
        member: alice,
        identity: aliceID,
        subject: `did:key:subject-${Date.now()}`,
        value: 'member',
      }),
    })
    expect(advanced.lost).toBeUndefined()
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
          await alice.peer
            .protocol('chat')
            .dispatch('chat/posted', { data: { text: 'mid-walk, at two' } })
        },
      },
    })
    await flush(500)

    expect(bob.handle().epoch).toBe(2n)
    expect(seen).toEqual([{ text: 'at epoch one' }, { text: 'mid-walk, at two' }])

    await alice.peer.dispose()
    await bob.peer.dispose()
    await hub.dispose()
  })

  test('a peer that dies mid-walk resumes over its persisted state and loses nothing', async () => {
    const hub = createWireHub({ authorize: () => true })
    const bodies = createEntryBodies()
    const { createLedgerEntrySlot } = await import('@kumiai/mls-rpc')
    const { commitInvite } = await import('@kumiai/mls')

    const aliceID = await deviceIdentity()
    const bobID = await deviceIdentity()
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

    let aliceHandle = await createFoundingGroup({
      creator: aliceID,
      groupID: 'restart-mid-walk-e2e',
      entrySlot: aliceSlot,
    })
    const material = await mintInvite({
      admin: aliceHandle,
      adminIdentity: aliceID,
      invitee: bobID,
      bodies,
    })
    const added = await commitInvite({
      identity: aliceID,
      now: Date.now,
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
      entrySlot: bobSlot,
    })

    const alice = makeMember({ hub, identity: aliceID, group: aliceHandle, entrySlot: aliceSlot })
    await flush()

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch one' } })
    for (const [index, value] of [['a', 'member'] as const, ['b', 'member'] as const].entries()) {
      const result = await alice.peer.commit({
        build: buildLedgerCommit({
          member: alice,
          identity: aliceID,
          subject: `did:key:subject-${value[0]}-${index}`,
          value: value[1],
        }),
      })
      expect(result.lost).toBeUndefined()
      await flush()
      await alice.peer
        .protocol('chat')
        .dispatch('chat/posted', { data: { text: `at epoch ${Number(alice.handle().epoch)}` } })
      await flush()
    }
    expect(alice.handle().epoch).toBe(3n)

    const seen: Array<unknown> = []
    let dying: Member | undefined
    let died = false
    const handlers = {
      'chat/posted': async (ctx: { data: unknown }) => {
        seen.push(ctx.data)
        const process = dying
        if (process == null) return
        dying = undefined
        await process.peer.dispose()
        await process.disconnect()
        died = true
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
    dying = bob
    await vi.waitFor(() => expect(died).toBe(true), { timeout: 15_000 })
    await flush()

    expect(seen).toEqual([{ text: 'at epoch one' }])

    const restoredHandle = await restoreMemberHandle(bob, bobSlot)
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
    await flush()

    expect(bob.handle().epoch).toBe(3n)
    expect(seen).toEqual([
      { text: 'at epoch one' },
      { text: 'at epoch one' },
      { text: 'at epoch 2' },
      { text: 'at epoch 3' },
    ])

    await alice.peer.dispose()
    await bob.peer.dispose()
    await hub.dispose()
  }, 30_000)

  test('a restarted admin authors its own commit and seals at the epoch it adopted', async () => {
    const hub = createWireHub({ authorize: () => true })
    const bodies = createEntryBodies()
    const { createLedgerEntrySlot } = await import('@kumiai/mls-rpc')
    const { commitInvite } = await import('@kumiai/mls')

    const aliceID = await deviceIdentity()
    const bobID = await deviceIdentity()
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

    let aliceHandle = await createFoundingGroup({
      creator: aliceID,
      groupID: 'restart-then-author-e2e',
      entrySlot: aliceSlot,
    })
    const material = await mintInvite({
      admin: aliceHandle,
      adminIdentity: aliceID,
      invitee: bobID,
      bodies,
    })
    const added = await commitInvite({
      identity: aliceID,
      now: Date.now,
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
      entrySlot: bobSlot,
    })

    const seen: Array<unknown> = []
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

    const anchorSecret = await alice
      .handle()
      .exportSecret({ label: APP_TOPIC_LABEL, context: new Uint8Array() })
    const appTopic = protocolTopic({
      secret: anchorSecret,
      epoch: alice.peer.anchorEpoch(),
      protocol: 'chat',
    })

    const result = await alice.peer.commit({
      build: buildLedgerCommit({
        member: alice,
        identity: aliceID,
        subject: 'did:key:subject-after-restart',
        value: 'member',
      }),
    })
    expect(result.lost).toBeUndefined()
    await flush()
    expect(alice.handle().epoch).toBe(2n)

    await alice.peer
      .protocol('chat')
      .dispatch('chat/posted', { data: { text: 'authored after a restart' } })

    const { readMessageEpoch } = await import('@kumiai/mls')
    const observerID = await deviceIdentity()
    const observer = hub.connect(observerID)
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

    await Promise.race([delivered, flush(3000)])
    await flush(50)

    expect(bob.handle().epoch).toBe(2n)
    expect(seen).toEqual([{ text: 'authored after a restart' }])

    await alice.peer.dispose()
    await bob.peer.dispose()
    await hub.dispose()
  })
})
