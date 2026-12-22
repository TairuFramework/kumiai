import { commitInvite } from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { describe, expect, test } from 'vitest'

import {
  createEntryBodies,
  createFoundingGroup,
  joinFromWelcome,
  makeMember,
  mintInvite,
} from './app-lane-e2e.js'
import { deviceIdentity } from './fixtures/device.js'
import { createWireHub } from './log-hub-over-wire.js'

const flush = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms))

describe('directed RPC over real MLS, end to end', () => {
  test('a directed request reaches the member it names and its reply comes back', async () => {
    const hub = createWireHub({ authorize: () => true })
    const bodies = createEntryBodies()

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
      groupID: 'directed-e2e',
      entrySlot: aliceSlot,
    })
    const material = await mintInvite({
      admin: aliceHandle,
      adminIdentity: aliceID,
      invitee: bobID,
      bodies,
    })
    const addBob = await commitInvite({
      identity: aliceID,
      now: Date.now,
      group: aliceHandle,
      keyPackage: material.bundle.publicPackage,
      invite: material.invite,
    })
    aliceHandle = addBob.newGroup
    const bobHandle = await joinFromWelcome({
      identity: bobID,
      invite: material.invite,
      welcome: addBob.welcomeMessage,
      bundle: material.bundle,
      entrySlot: bobSlot,
    })

    const calls: Array<number> = []
    const alice = makeMember({ hub, identity: aliceID, group: aliceHandle, entrySlot: aliceSlot })
    const bob = makeMember({
      hub,
      identity: bobID,
      group: bobHandle,
      entrySlot: bobSlot,
      handlers: {
        'chat/double': (ctx: { param: { n: number } }) => {
          calls.push(ctx.param.n)
          return { n: ctx.param.n * 2 }
        },
      },
    })
    await flush()

    const client = await alice.peer.protocol('chat').to(bobID.id)
    const reply = await client.request('chat/double', { param: { n: 21 } })
    expect(reply).toEqual({ n: 42 })
    expect(calls).toEqual([21])

    await alice.peer.dispose()
    await bob.peer.dispose()
    await alice.disconnect()
    await bob.disconnect()
    await hub.dispose()
  })

  test('a second request on the same session is answered too', async () => {
    const hub = createWireHub({ authorize: () => true })
    const bodies = createEntryBodies()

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
      groupID: 'directed-e2e-2',
      entrySlot: aliceSlot,
    })
    const material = await mintInvite({
      admin: aliceHandle,
      adminIdentity: aliceID,
      invitee: bobID,
      bodies,
    })
    const addBob = await commitInvite({
      identity: aliceID,
      now: Date.now,
      group: aliceHandle,
      keyPackage: material.bundle.publicPackage,
      invite: material.invite,
    })
    aliceHandle = addBob.newGroup
    const bobHandle = await joinFromWelcome({
      identity: bobID,
      invite: material.invite,
      welcome: addBob.welcomeMessage,
      bundle: material.bundle,
      entrySlot: bobSlot,
    })

    const alice = makeMember({ hub, identity: aliceID, group: aliceHandle, entrySlot: aliceSlot })
    const bob = makeMember({
      hub,
      identity: bobID,
      group: bobHandle,
      entrySlot: bobSlot,
      handlers: {
        'chat/double': (ctx: { param: { n: number } }) => ({ n: ctx.param.n * 2 }),
      },
    })
    await flush()

    const to = await alice.peer.protocol('chat').to(bobID.id)
    const first = await to.request('chat/double', { param: { n: 1 } })
    const second = await to.request('chat/double', { param: { n: 2 } })
    expect([first, second]).toEqual([{ n: 2 }, { n: 4 }])

    await alice.peer.dispose()
    await bob.peer.dispose()
    await alice.disconnect()
    await bob.disconnect()
    await hub.dispose()
  })
})

describe('a member that reconnects while its old connection is still up', () => {
  test('takes over the push lane and receives what is published after it', async () => {
    const hub = createWireHub({ authorize: () => true })
    const bodies = createEntryBodies()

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
      groupID: 'reconnect-e2e',
      entrySlot: aliceSlot,
    })
    const material = await mintInvite({
      admin: aliceHandle,
      adminIdentity: aliceID,
      invitee: bobID,
      bodies,
    })
    const addBob = await commitInvite({
      identity: aliceID,
      now: Date.now,
      group: aliceHandle,
      keyPackage: material.bundle.publicPackage,
      invite: material.invite,
    })
    aliceHandle = addBob.newGroup
    const bobHandle = await joinFromWelcome({
      identity: bobID,
      invite: material.invite,
      welcome: addBob.welcomeMessage,
      bundle: material.bundle,
      entrySlot: bobSlot,
    })

    const alice = makeMember({ hub, identity: aliceID, group: aliceHandle, entrySlot: aliceSlot })
    const first: Array<unknown> = []
    const bob = makeMember({
      hub,
      identity: bobID,
      group: bobHandle,
      entrySlot: bobSlot,
      handlers: { 'chat/posted': (ctx: { data: unknown }) => void first.push(ctx.data) },
    })
    await flush()

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'before' } })
    await flush()
    expect(first).toEqual([{ text: 'before' }])

    await bob.peer.dispose()

    const second: Array<unknown> = []
    const reconnected = makeMember({
      hub,
      identity: bobID,
      group: bobHandle,
      entrySlot: bobSlot,
      restartOf: bob,
      handlers: { 'chat/posted': (ctx: { data: unknown }) => void second.push(ctx.data) },
    })
    await flush()

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'after' } })
    await flush()

    expect(second).toEqual([{ text: 'after' }])
    expect(first).toEqual([{ text: 'before' }])

    await alice.peer.dispose()
    await reconnected.peer.dispose()
    await alice.disconnect()
    await bob.disconnect()
    await reconnected.disconnect()
    await hub.dispose()
  })
})
