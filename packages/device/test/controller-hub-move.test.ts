import * as mls from '@kumiai/mls'
import { commitLedgerEntries, HUB_ENTRY_TYPE, isManagementDevice } from '@kumiai/mls'
import { expect, test, vi } from 'vitest'

import { controllerFixture, createControllerTeam } from './fixtures/controller-team.js'
import {
  active,
  createTeamHub,
  groupOf,
  nextURL,
  teamURL,
  together,
  waitFor,
} from './fixtures/team.js'

const team = () => createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
const arrived = (...groups: Array<ReturnType<typeof groupOf>>) =>
  waitFor(() => {
    for (const group of groups) {
      expect(group.hubURL).toBe(nextURL)
      expect(group.health().move).toBeNull()
    }
  })

for (const kind of ['membership', 'controller', 'management'] as const) {
  test(`a local ${kind} binding moves only for a recorded management device`, async () => {
    const f = await controllerFixture()
    const member = kind === 'membership' ? f.first.member : await f.addMember()
    const controller = await f.bindingFor({ member, kind })
    const device = await member.open()
    const group = await device.createGroup({ controller: { ...controller, log: f.log } })
    await active(group)
    const before = await group.snapshot()
    const requests = f.next.count(member.did)
    if (kind === 'membership') {
      await group.setHub({ hub: nextURL })
      await arrived(group)
      await active(group)
      expect((await group.snapshot()).ledger).toEqual(before.ledger)
    } else {
      await expect(group.setHub({ hub: nextURL })).rejects.toMatchObject({
        reason: 'HUB_CHANGE_DENIED',
      })
      expect(f.next.count(member.did)).toBe(requests)
      expect(group.hubURL).toBeNull()
    }
  })
}

test('an ordinary bound device is denied before hub I/O', async () => {
  const f = await createControllerTeam({ kinds: ['controller', 'management'] })
  const group = f.groups[0]
  const own = f.members[0]
  if (group == null || own == null) throw new Error('Missing caller')
  const requests = f.next.count(own.did)
  await expect(group.setHub({ hub: nextURL })).rejects.toMatchObject({
    reason: 'HUB_CHANGE_DENIED',
  })
  expect(f.next.count(own.did)).toBe(requests)
})

for (const local of [false, true]) {
  test(`authority lost during hub checking is refused ${local ? 'in the switch transaction' : 'at build'}`, async () => {
    const f = await team()
    const own = f.members[0]
    const prior = f.devices[0]
    const helper = f.groups[1]
    if (own == null || prior == null || helper == null) throw new Error('Missing manager')
    const group = local
      ? await prior.createGroup({
          controller: { ...(await f.bindingFor({ member: own, kind: 'membership' })), log: f.log },
        })
      : f.groups[0]
    if (group == null) throw new Error('Missing group')
    await active(group)
    await group.renewBinding(await f.bindingFor({ member: own, kind: 'controller' }))
    if (!local)
      await helper.renewBinding(await f.bindingFor({ member: f.second.member, kind: 'controller' }))
    const checking = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    f.next.beforeInfo = async () => {
      checking.resolve()
      await release.promise
    }
    const moving = group.setHub({ hub: nextURL })
    moving.catch(() => {})
    await checking.promise
    const log = await f.resetLog(2, false)
    await group.renewBinding(await f.bindingFor({ member: own, kind: 'controller' }))
    if (local) await group.applyReset({ log })
    else {
      await helper.renewBinding(await f.bindingFor({ member: f.second.member, kind: 'controller' }))
      await helper.applyReset({ log })
      await together(group, helper)
    }
    release.resolve()
    await expect(moving).rejects.toMatchObject({ reason: 'HUB_CHANGE_DENIED' })
    expect(group.hubURL).toBe(local ? null : teamURL)
  })
}

test('two management devices racing different targets follow the accepted move', async () => {
  const f = await team()
  const [loser, winner] = f.groups
  if (loser == null || winner == null) throw new Error('Missing groups')
  const thirdURL = 'https://third.example/'
  const third = await createTeamHub(f.hub.serverDID)
  f.hub.targets.set(thirdURL, third)
  const built = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let first = true
  f.hub.beforeCommit = async () => {
    if (!first) return
    first = false
    built.resolve()
    await release.promise
  }
  const losing = loser.setHub({ hub: thirdURL })
  losing.catch(() => {})
  await built.promise
  await winner.setHub({ hub: nextURL })
  release.resolve()
  await expect(losing).rejects.toBeInstanceOf(Error)
  await arrived(loser, winner)
  await active(loser, winner)
  await together(loser, winner)
  expect(third.commits).toEqual([])
  for (const member of f.members) {
    expect((await member.read(f.groupID)).receipts).toEqual([])
    expect(await (await member.ports(f.groupID)).commitJournal.get()).toBeNull()
  }
  expect(
    (await loser.snapshot()).ledger.filter(
      ({ verified }) => verified.entry.type === HUB_ENTRY_TYPE,
    ),
  ).toHaveLength(1)
})

test('offline members follow the move after return and later signer removal keeps the destination', async () => {
  const f = await team()
  const [moving, offline] = f.groups
  const member = f.members[1]
  const device = f.devices[1]
  if (moving == null || offline == null || member == null || device == null)
    throw new Error('Missing member')
  await device.dispose()
  await moving.setHub({ hub: nextURL })
  const reopened = await member.open()
  const returning = groupOf(reopened, f.groupID)
  await arrived(moving, returning)
  await active(moving, returning)
  await returning.revoke(await f.removeManager())
  await waitFor(async () => expect((await moving.snapshot()).members).toHaveLength(1))
  expect(returning.hubURL).toBe(nextURL)
  const handle = await member.handle(f.groupID)
  expect(
    await isManagementDevice({
      registry: handle.registry,
      controller: f.controllerID,
      did: f.first.member.did,
    }),
  ).toBe(false)
  expect(handle.hub?.hubURL).toBe(nextURL)
})

for (const method of ['ledger', 'custom', 'custom-true'] as const) {
  for (const path of ['live', 'restart'] as const) {
    test(`a losing ${method} move leaves no owed hub entry ${path}`, async () => {
      const f = await team()
      const [loser, winner] = f.groups
      const own = f.members[0]
      const device = f.devices[0]
      if (loser == null || winner == null || own == null || device == null)
        throw new Error('Missing caller')
      const thirdURL = 'https://third.example/'
      const third = await createTeamHub(f.hub.serverDID)
      f.hub.targets.set(thirdURL, third)
      const hub = await own.sign(f.groupID, {
        type: HUB_ENTRY_TYPE,
        subject: f.groupID,
        value: { hubURL: thirdURL, hubStoreID: third.storeID, serverDID: third.serverDID },
      })
      const app = await own.sign(f.groupID, { type: 'app.value', subject: own.did, value: 'lost' })
      const tokens = [app, hub]
      const built = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      let first = true
      f.hub.beforeCommit = async () => {
        if (!first) return
        first = false
        built.resolve()
        await release.promise
        if (path === 'restart') throw new TypeError('connection interrupted')
      }
      const changing =
        method === 'ledger'
          ? loser.commitLedger({ tokens })
          : loser.commit({
              build: async ({ group }) => ({
                kind: 'ledger',
                ...(method === 'custom-true' ? { replay: true } : {}),
                result: await commitLedgerEntries({ group, identity: own.identity, tokens }),
              }),
            })
      changing.catch(() => {})
      await Promise.race([built.promise, changing])
      if (path === 'restart') {
        release.resolve()
        await changing.catch(() => {})
        await device.dispose()
      }
      await winner.setHub({ hub: nextURL })
      release.resolve()
      await expect(changing).rejects.toThrow()
      const current = path === 'restart' ? groupOf(await own.open(), f.groupID) : loser
      await arrived(current, winner)
      await active(current, winner)
      if (path === 'restart')
        await waitFor(() => expect(own.lost).toMatchObject([{ droppedTokens: tokens }]))
      else expect(own.lost).toEqual([])
      expect((await own.read(f.groupID)).receipts).toEqual([])
      expect(await (await own.ports(f.groupID)).commitJournal.get()).toBeNull()
      expect((await current.snapshot()).ledger.some(({ token }) => tokens.includes(token))).toBe(
        false,
      )
      expect(third.commits).toEqual([])
    })
  }
}

test('a management device can move a group back to a hub it chose before', async () => {
  const f = await team()
  const [group, other] = f.groups
  if (group == null || other == null) throw new Error('Missing caller')
  for (const hub of [nextURL, teamURL, nextURL, teamURL]) {
    await group.setHub({ hub })
    await waitFor(() => {
      for (const item of [group, other]) {
        expect(item.hubURL).toBe(hub)
        expect(item.health().move).toBeNull()
      }
    })
    await active(group, other)
  }
})

test('a move that loses a race to an ordinary commit is rebuilt without a loss notice', async () => {
  const f = await team()
  const [group, other] = f.groups
  const own = f.members[0]
  if (group == null || other == null || own == null) throw new Error('Missing caller')
  const built = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let attempts = 0
  f.hub.beforeCommit = async () => {
    if (++attempts > 1) return
    built.resolve()
    await release.promise
  }
  const changing = group.setHub({ hub: nextURL })
  changing.catch(() => {})
  await Promise.race([built.promise, changing])
  await other.attestTime({ ifOlderThanMs: 0 })
  release.resolve()
  await changing
  await arrived(group, other)
  expect(attempts).toBe(3)
  expect(own.lost).toEqual([])
  expect((await own.read(f.groupID)).receipts).toEqual([])
})

test('the winner survives an unknown publication outcome and adopts the accepted journal', async () => {
  const f = await team()
  const own = f.members[0]
  const device = f.devices[0]
  const group = f.groups[0]
  if (own == null || device == null || group == null) throw new Error('Missing caller')
  const { HubClientErrors } = await import('@kumiai/hub-client')
  const failure = HubClientErrors.create('HUB_REQUEST_INTERRUPTED')
  let published = false
  f.hub.afterCommit = async () => {
    published = true
    throw failure
  }
  f.hub.beforeFetch = async (did) => {
    if (did === own.did && published) throw failure
  }
  await expect(group.setHub({ hub: nextURL })).rejects.toBeInstanceOf(Error)
  const journal = await (await own.ports(f.groupID)).commitJournal.get()
  expect(journal?.replay).toBe(false)
  const count = f.hub.commits.length
  await device.dispose()
  f.hub.afterCommit = async () => {}
  f.hub.beforeFetch = async () => {}
  const reopened = await own.open({
    hooks: {
      admitCommit: async () => {
        throw new Error('accepted journal was readmitted')
      },
    },
  })
  const restored = groupOf(reopened, f.groupID)
  await arrived(restored)
  await active(restored)
  expect((await own.read(f.groupID)).installedPublishID).toBe(journal?.publishID)
  expect(f.hub.commits).toHaveLength(count)
  expect(own.lost).toEqual([])
})

for (const mismatch of ['store', 'DID', 'unreachable'] as const) {
  test(`a controller move stays pending while the target has a wrong ${mismatch}`, async () => {
    const f = await team()
    const own = f.members[0]
    const group = f.groups[0]
    const device = f.devices[0]
    if (own == null || group == null || device == null) throw new Error('Missing caller')
    const value = {
      hubURL: nextURL,
      hubStoreID: mismatch === 'store' ? 'wrong-store' : f.next.storeID,
      serverDID: mismatch === 'DID' ? f.controllerID : f.next.serverDID,
    }
    const token = await own.sign(f.groupID, { type: HUB_ENTRY_TYPE, subject: f.groupID, value })
    if (mismatch === 'unreachable') {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      f.next.down.add(own.did)
    }
    await group.commitLedger({ tokens: [token] })
    if (mismatch === 'unreachable') {
      await waitFor(() => expect(group.health().move?.step).toBe('checking'))
      await vi.advanceTimersByTimeAsync(30_000)
      vi.useRealTimers()
    }
    await waitFor(() => expect(group.health().move?.error).toBeDefined())
    expect(group.hubURL).toBe(teamURL)
    expect((await own.read(f.groupID)).hubChange).not.toBeNull()
    expect(f.next.commits).toEqual([])
    if (mismatch === 'unreachable') {
      f.next.down.delete(own.did)
      await device.networkChanged()
      await arrived(group)
    } else await group.forget()
  })
}

test('same-store aliases keep the controller commit position', async () => {
  const f = await team()
  const group = f.groups[0]
  const own = f.members[0]
  if (group == null || own == null) throw new Error('Missing caller')
  f.hub.targets.set(nextURL, f.hub)
  const before = await own.cursor(f.groupID)
  await group.setHub({ hub: nextURL })
  await active(group)
  const record = await own.read(f.groupID)
  expect(record.source).toEqual({
    hubURL: nextURL,
    hubStoreID: f.hub.storeID,
    logSource: `hub:${f.hub.storeID}`,
  })
  const after = await own.cursor(f.groupID)
  expect(after?.source).toBe(before?.source)
  expect(after?.position).not.toBeNull()
  expect(after?.epoch).toBe((await group.snapshot()).epoch)
})

test('setHub builds once without a no-op preview', async () => {
  const f = await team()
  const group = f.groups[0]
  if (group == null) throw new Error('Missing caller')
  const builds = vi.spyOn(mls, 'commitLedgerEntries')
  await group.setHub({ hub: nextURL })
  expect(builds).toHaveBeenCalledOnce()
})

for (const removeSigner of [false, true]) {
  test(`a combined move and removal follows only for retained members: signer removed=${removeSigner}`, async () => {
    const f = await team()
    const [signer, committer] = f.members
    const [signerGroup, committerGroup] = f.groups
    if (signer == null || committer == null || signerGroup == null || committerGroup == null)
      throw new Error('Missing managers')
    const target = removeSigner ? f.first : f.second
    const { log } = await f.removeManager(target)
    const removal = log.events.at(-1)
    if (removal == null) throw new Error('Missing proof')
    const { digestOf } = await import('@kokuin/controller')
    const { DEVICE_ENTRY_TYPE, removeMember } = await import('@kumiai/mls')
    const proof = await (removeSigner ? committer : signer).sign(f.groupID, {
      type: DEVICE_ENTRY_TYPE,
      subject: f.controllerID,
      value: {
        op: 'revoke',
        proof: { chain: [], events: log.events },
        effects: [
          {
            kind: 'remove',
            member: { did: target.member.did, add: target.add },
            ref: { event: digestOf(removal.event) },
          },
        ],
        revoked: [],
        removed: [{ did: target.member.did, cascadedFrom: target.member.did }],
      },
    })
    const hub = await signer.sign(f.groupID, {
      type: HUB_ENTRY_TYPE,
      subject: f.groupID,
      value: { hubURL: nextURL, hubStoreID: f.next.storeID, serverDID: f.next.serverDID },
    })
    const group = removeSigner ? committerGroup : signerGroup
    const member = removeSigner ? committer : signer
    const count = f.hub.commits.length
    const changing = group.commit({
      build: async ({ group }) => {
        const leafIndex = group.findMemberLeafIndex(target.member.did)
        if (leafIndex == null) throw new Error('Missing target')
        return {
          kind: 'remove',
          result: await removeMember({
            group,
            identity: member.identity,
            leafIndex,
            ledgerEntries: [hub, proof],
          }),
        }
      },
    })
    if (removeSigner) {
      await expect(changing).rejects.toBeInstanceOf(Error)
      expect(f.hub.commits).toHaveLength(count)
      for (const held of f.members) expect((await held.read(f.groupID)).hubChange).toBeNull()
    } else {
      await changing
      await arrived(signerGroup)
      await waitFor(async () => expect((await committer.read(f.groupID)).status).toBe('removed'))
      expect(await committer.read(f.groupID)).toMatchObject({
        designatedHubURL: teamURL,
        hubChange: null,
      })
      expect(f.next.receiving.get(committer.did) ?? 0).toBe(0)
    }
  })
}

test('a leaving manager moves hubs and a returning offline leaver keeps its wish', async () => {
  const f = await createControllerTeam({
    kinds: ['membership', 'membership', 'management'],
    managers: true,
  })
  const [manager, other, child] = f.groups
  const own = f.members[0]
  if (manager == null || other == null || child == null || own == null)
    throw new Error('Missing members')
  await manager.leave()
  await together(...f.groups)
  await f.devices[0]?.dispose()
  await other.setHub({ hub: nextURL })
  await arrived(other, child)
  const returning = groupOf(await own.open(), f.groupID)
  await arrived(returning)
  await active(returning)
  expect((await returning.snapshot()).leaving).toEqual([own.did])
  const thirdURL = 'https://third.example/'
  const third = await createTeamHub(f.hub.serverDID)
  f.hub.targets.set(thirdURL, third)
  await returning.setHub({ hub: thirdURL })
  await waitFor(() => expect(returning.hubURL).toBe(thirdURL))
  await active(returning, other, child)
  await other.removeLeaving()
  await waitFor(() => expect(returning.status).toBe('removed'))
  expect((await child.snapshot()).members.map(({ id }) => id)).toContain(f.members[2]?.did)
  expect((await other.snapshot()).leaving).toEqual([])
  expect(other.hubURL).toBe(thirdURL)
  expect(
    await isManagementDevice({
      registry: (await other.snapshot()).registry,
      controller: f.controllerID,
      did: own.did,
    }),
  ).toBe(true)
})

test('a leaving ordinary device cannot sign a hub entry', async () => {
  const f = await createControllerTeam({
    kinds: ['membership', 'membership', 'management'],
    managers: true,
  })
  const group = f.groups[2]
  if (group == null) throw new Error('Missing member')
  await group.leave()
  await together(...f.groups)
  await expect(group.setHub({ hub: nextURL })).rejects.toMatchObject({
    reason: 'HUB_CHANGE_DENIED',
  })
})

test('concurrent leave, removal and move preserve the winning hub and wish', async () => {
  const f = await createControllerTeam({
    kinds: ['membership', 'membership', 'management'],
    managers: true,
  })
  const [first, second, child] = f.groups
  const own = f.members[0]
  if (first == null || second == null || child == null || own == null)
    throw new Error('Missing members')
  await child.leave()
  await together(...f.groups)
  const outcomes = await Promise.allSettled([
    first.leave(),
    first.removeLeaving(),
    second.setHub({ hub: nextURL }),
  ])
  expect(outcomes[2]?.status).toBe('fulfilled')
  await arrived(first, second)
  await active(first, second)
  await together(first, second)
  await first.leave()
  await first.removeLeaving()
  await together(first, second)
  expect((await first.snapshot()).leaving).toEqual([own.did])
  expect((await second.snapshot()).members).toHaveLength(2)
  expect(f.members.flatMap(({ lost }) => lost)).toEqual([])
})
