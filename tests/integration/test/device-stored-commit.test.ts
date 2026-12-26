import { RequestError } from '@enkaku/client'
import { EnkakuErrors } from '@enkaku/protocol'
import {
  createDevice,
  type DeviceCommitNotice,
  type DeviceGroup,
  type DeviceProtocols,
  type DeviceStorage,
} from '@kumiai/device'
import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import { decodeHubStatement, decodeSignedHubStatement, hubKeyPairFromSeed } from '@kumiai/hub-chain'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import { signLedgerEntry } from '@kumiai/mls'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import {
  createAdoptionCoordinator,
  decodeOwedIntent,
  encodeOwedIntent,
  type SecurityNotice,
} from '@kumiai/rpc'
import { toB64U } from '@sozai/codec'
import { defineErrors } from '@sozai/error'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { hostileAncestorAdoption } from './fixtures/activation-peer.js'
import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity, unpacedHubs } from './fixtures/device.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

const AppErrors = defineErrors('AP', { NOT_READY: 'unavailable' })
const key = hubKeyPairFromSeed(new Uint8Array(32).fill(91))
const settled = { timeout: 30_000 }

type Storage = DeviceStorage<MemoryScope>
type Link = 'online' | 'offline' | 'lost publication' | 'late publication' | 'lost reply'
type OpenOptions = {
  storage?: Storage
  link?: Link
  admit?: (tx: MemoryScope, notice: DeviceCommitNotice) => Promise<void>
  installed?: (tx: MemoryScope) => Promise<void>
}
type FixtureOptions = { anchored?: boolean; followers?: number }

const accept = async () => {}
const refuse = async () => {
  throw new RangeError('The app changed its mind')
}
const noAnswer = () =>
  new RequestError(EnkakuErrors.params('HANDLER_FAILED', { message: 'No answer from the hub' }))

async function fixture({ anchored = false, followers = 1 }: FixtureOptions = {}) {
  const wire = wireFixture(cleanup, { chains: anchored, authorize: () => true })
  const identity = await deviceIdentity()
  const world = createMemoryDeviceWorld()
  const storage = await world.open()
  const common = {
    runtime: createRuntime({
      fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
    }),
    protocols: {},
    handlers: () => ({}),
    createHubTransport: () => wire.openTransport(),
    controllerSigner: {
      controllerKey: async () => ({ alg: 'Ed25519' as const, bytes: key.publicKey }),
      signController: async () => null,
    },
  }
  const notices: Array<DeviceCommitNotice> = []
  const held = { publishID: '', entered: Promise.withResolvers<void>() }
  const accepted: Array<string> = []
  const arrival = Promise.withResolvers<void>()
  const store = wire.store.publish.bind(wire.store)
  wire.store.publish = async (params) => {
    if (params.publishID === held.publishID) {
      held.entered.resolve()
      await arrival.promise
    }
    const result = await store(params)
    if (params.publishID != null) accepted.push(params.publishID)
    return result
  }
  const open = async ({
    storage: used = storage,
    link = 'online',
    admit,
    installed: onInstalled,
  }: OpenOptions = {}) => {
    const { adapter } = wire.connect(identity)
    const state = { link }
    const admitted: Array<string> = []
    const installed: Array<string | undefined> = []
    const publications: Array<string> = []
    const hooks = { admit: admit ?? accept }
    const publish = adapter.publish.bind(adapter)
    vi.spyOn(adapter, 'publish').mockImplementation(async (params: HubPublishParams) => {
      if (params.publishID == null) return await publish(params)
      if (state.link === 'online') {
        publications.push(params.publishID)
        return await publish(params)
      }
      const { link } = state
      state.link = 'offline'
      if (link === 'late publication') {
        held.publishID = params.publishID
        void publish(params).catch(() => {})
        await held.entered.promise
      }
      if (link === 'lost reply') await publish(params)
      throw noAnswer()
    })
    const fetchTopic = adapter.fetchTopic.bind(adapter)
    vi.spyOn(adapter, 'fetchTopic').mockImplementation(async (params) => {
      if (state.link === 'offline') throw noAnswer()
      return await fetchTopic(params)
    })
    const close = async () => {
      await device.dispose().catch(() => {})
      await adapter.dispose()
    }
    const device = await createDevice({
      ...common,
      identity,
      storage: used,
      hubs: { acquire: () => adapter },
      hooks: {
        admitCommit: async (tx, notice) => {
          admitted.push(notice.publishID)
          await hooks.admit(tx, notice)
        },
        commitLost: async (tx, notice) => {
          const hubs = (await storage.device(tx)).hubs
          const prior = await hubs.getServerDID('lost-effect')
          expect(
            await hubs.setServerDID({
              hubURL: 'lost-effect',
              expected: prior,
              serverDID: String(Number(prior ?? '0') + 1),
            }),
          ).toBe(true)
          notices.push(notice)
        },
        stateChanged: async (tx, { cause, publishID }) => {
          if (cause === 'ownCommit') {
            installed.push(publishID)
            await onInstalled?.(tx)
          }
        },
      },
    }).catch(async (error) => {
      await adapter.dispose()
      throw error
    })
    cleanup.push(close)
    return {
      device,
      state,
      hooks,
      admitted,
      installed,
      publications,
      close,
    }
  }
  const first = await open()
  const created = await first.device.createGroup({ hub: 'https://hub.example/', anchored })
  const others: Array<DeviceGroup<DeviceProtocols>> = []
  for (let index = 0; index < followers; index++) {
    const device = await createDevice({
      ...common,
      identity: await deviceIdentity(),
      storage: await createMemoryDeviceWorld().open(),
      hubs: unpacedHubs(),
    })
    cleanup.push(() => device.dispose())
    others.push(await device.join(await created.invite((await device.prepareJoin()).request)))
  }
  const epoch = async (group: { snapshot(): Promise<{ epoch: number }> }) =>
    (await group.snapshot()).epoch
  await vi.waitFor(async () => {
    const expected = await epoch(created)
    for (const other of others) {
      expect(await epoch(other)).toBe(expected)
      expect(other.health()).toMatchObject({ activation: 'active', running: true })
    }
  }, settled)
  const token = (value: string) =>
    signLedgerEntry({
      identity,
      entry: { type: 'app.value', groupID: created.id, subject: identity.id, value },
    })
  const ports = await storage.group(storage.base, created.id)
  const readRecord = async () => {
    const record = await (await storage.device(storage.base)).groups.get(created.id)
    if (record == null) throw new Error('Missing group record')
    return record
  }
  const groupOf = (opened: Awaited<ReturnType<typeof open>>) => {
    const group = opened.device.group(created.id)
    if (group == null) throw new Error('Missing group')
    return group
  }
  return {
    wire,
    world,
    storage,
    first,
    created,
    others,
    epoch,
    token,
    ports,
    open,
    notices,
    accepted,
    arrive: arrival.resolve,
    readRecord,
    groupOf,
    readEffect: async () =>
      await (await storage.device(storage.base)).hubs.getServerDID('lost-effect'),
    readOwed: async () => {
      const intent = await ports.recoveryJournal.getIntent()
      return intent == null ? [] : decodeOwedIntent(intent).owed
    },
    storeCommit: async (link: Link = 'lost publication') => {
      const stored = await token('stored')
      first.state.link = link
      await expect(created.commitLedger({ tokens: [stored] })).rejects.toThrow()
      const entry = await ports.commitJournal.get()
      if (entry == null) throw new Error('Missing stored commit')
      await first.close()
      return { stored, entry }
    },
    untilSettled: () =>
      vi.waitFor(async () => {
        expect(await ports.commitJournal.get()).toBeNull()
        expect((await readRecord()).receipts).toEqual([])
      }, settled),
  }
}

for (const anchored of [false, true]) {
  test(`an app that refuses a stored commit after a restart gets one loss, anchored ${anchored}`, async () => {
    const f = await fixture({ anchored })
    const [other] = f.others
    if (other == null) throw new Error('Missing member')
    const epoch = await f.epoch(other)
    const { stored, entry } = await f.storeCommit()
    const reopened = await f.open({ admit: refuse })
    await f.untilSettled()
    expect(reopened.admitted).toEqual([entry.publishID])
    expect(f.notices).toHaveLength(1)
    expect(f.notices[0]).toMatchObject({
      publishID: entry.publishID,
      kind: 'ledger',
      droppedTokens: [stored],
    })
    expect(reopened.publications).toEqual([])
    expect(await f.epoch(other)).toBe(epoch)
    expect(await f.ports.commitJournal.listRefused()).toEqual([{ ...entry, refused: true }])
    reopened.hooks.admit = accept
    const next = await f.token('next')
    await f.groupOf(reopened).commitLedger({ tokens: [next] })
    await vi.waitFor(async () => {
      const { epoch: reached, ledger } = await other.snapshot()
      expect(reached).toBe(epoch + 1)
      const tokens = ledger.map((held) => held.token)
      expect(tokens).toContain(next)
      expect(tokens).not.toContain(stored)
    }, settled)
    expect(f.notices).toHaveLength(1)
    expect(await f.ports.commitJournal.listRefused()).toEqual([])
  }, 60_000)

  test(`an app cannot drop a stored commit that the hub has, anchored ${anchored}`, async () => {
    const f = await fixture({ anchored })
    const epoch = await f.epoch(f.created)
    const { entry } = await f.storeCommit('lost reply')
    const reopened = await f.open({ admit: refuse })
    await f.untilSettled()
    expect(await f.epoch(f.groupOf(reopened))).toBe(epoch + 1)
    expect(reopened.installed).toEqual([entry.publishID])
    expect(reopened.admitted).toEqual([])
    expect(f.notices).toEqual([])
  }, 60_000)

  test(`a sole member applies a refused commit that arrives late, anchored ${anchored}`, async () => {
    const f = await fixture({ anchored, followers: 0 })
    const epoch = await f.epoch(f.created)
    const { stored, entry } = await f.storeCommit('late publication')
    const reopened = await f.open({ admit: refuse })
    await f.untilSettled()
    reopened.hooks.admit = accept
    await vi.waitFor(() => {
      expect(f.groupOf(reopened).health()).toMatchObject({ activation: 'active', running: true })
    }, settled)
    f.arrive()
    await vi.waitFor(() => expect(f.accepted).toContain(entry.publishID), settled)
    const next = await f.token('next')
    const group = f.groupOf(reopened)
    await group.commitLedger({ tokens: [next] })
    const { epoch: reached, ledger } = await group.snapshot()
    expect(reached).toBe(epoch + 2)
    const tokens = ledger.map((held) => held.token)
    expect(tokens.filter((held) => held === stored)).toHaveLength(1)
    expect(tokens.filter((held) => held === next)).toHaveLength(1)
    expect(f.notices.map(({ publishID }) => publishID)).toEqual([entry.publishID])
    expect(reopened.admitted.filter((publishID) => publishID === entry.publishID)).toHaveLength(1)
    expect(reopened.publications).not.toContain(entry.publishID)
    expect(reopened.installed[0]).toBe(entry.publishID)
    expect(await f.ports.commitJournal.listRefused()).toEqual([])
  }, 60_000)

  test(`a refused commit that arrives late wins over a newer one, anchored ${anchored}`, async () => {
    const f = await fixture({ anchored, followers: 0 })
    const epoch = await f.epoch(f.created)
    const { stored, entry } = await f.storeCommit('late publication')
    const second = await f.open({ admit: refuse })
    await f.untilSettled()
    second.hooks.admit = accept
    const next = await f.token('next')
    second.state.link = 'lost publication'
    await expect(f.groupOf(second).commitLedger({ tokens: [next] })).rejects.toThrow()
    const newer = await f.ports.commitJournal.get()
    expect(newer?.bodies).toEqual([next])
    await second.close()
    f.arrive()
    await vi.waitFor(() => expect(f.accepted).toContain(entry.publishID), settled)
    const reopened = await f.open()
    await vi.waitFor(async () => {
      const { epoch: reached, ledger } = await f.groupOf(reopened).snapshot()
      expect(reached).toBe(epoch + 2)
      const tokens = ledger.map((held) => held.token)
      expect(tokens.filter((held) => [stored, next].includes(held))).toEqual([stored, next])
    }, settled)
    await f.untilSettled()
    expect(reopened.installed[0]).toBe(entry.publishID)
    expect(f.notices.map(({ publishID }) => publishID)).toEqual([entry.publishID])
    expect(await f.ports.commitJournal.listRefused()).toEqual([])
  }, 90_000)

  test(`every crash between a late refused commit and its installation, anchored ${anchored}`, async () => {
    let boundaries = 0
    for (let boundary = 0; boundary <= boundaries; boundary++) {
      const f = await fixture({ anchored, followers: 0 })
      const epoch = await f.epoch(f.created)
      const { stored, entry } = await f.storeCommit('late publication')
      const refusing = await f.open({ admit: refuse })
      await f.untilSettled()
      await refusing.close()
      f.arrive()
      await vi.waitFor(() => expect(f.accepted).toContain(entry.publishID), settled)
      const crash = createCrashingStorage(await f.world.open())
      if (boundary > 0) crash.crashAfter(boundary)
      const isApplied = async () => {
        expect(await f.ports.commitJournal.listRefused()).toEqual([])
        expect(await f.ports.commitJournal.get()).toBeNull()
      }
      const crashing = await f.open({ storage: crash.storage }).catch(() => undefined)
      if (boundary === 0) {
        await vi.waitFor(isApplied, settled)
        boundaries = crash.writes()
      } else
        await vi.waitFor(() => expect(crash.writes()).toBeGreaterThanOrEqual(boundary), settled)
      await crashing?.close()
      const reopened = await f.open()
      await vi.waitFor(isApplied, settled)
      const { epoch: reached, ledger } = await f.groupOf(reopened).snapshot()
      expect(reached, `boundary ${boundary}`).toBe(epoch + 1)
      expect(ledger.filter(({ token }) => token === stored)).toHaveLength(1)
      expect(f.notices.map(({ publishID }) => publishID)).toEqual([entry.publishID])
      expect(crashing?.publications ?? []).not.toContain(entry.publishID)
      expect(reopened.publications).not.toContain(entry.publishID)
      await reopened.close()
    }
    expect(boundaries).toBeGreaterThan(2)
  }, 180_000)

  test(`a refused commit that arrives late does not block the group, anchored ${anchored}`, async () => {
    const f = await fixture({ anchored, followers: 2 })
    const epoch = await f.epoch(f.created)
    const { stored, entry } = await f.storeCommit('late publication')
    const reopened = await f.open({ admit: refuse })
    await f.untilSettled()
    expect(f.notices.map(({ publishID }) => publishID)).toEqual([entry.publishID])
    reopened.hooks.admit = accept
    f.arrive()
    await vi.waitFor(async () => {
      for (const other of f.others) expect(await f.epoch(other)).toBe(epoch + 1)
    }, settled)
    const group = f.groupOf(reopened)
    const next = await f.token('next')
    await vi.waitFor(() => group.commitLedger({ tokens: [next] }), {
      timeout: 60_000,
      interval: 500,
    })
    await vi.waitFor(async () => {
      const expected = await f.epoch(group)
      for (const member of [group, ...f.others]) {
        const { epoch: reached, ledger } = await member.snapshot()
        expect(reached).toBe(expected)
        const tokens = ledger.map((held) => held.token)
        expect(tokens.filter((held) => held === stored)).toHaveLength(1)
        expect(tokens.filter((held) => held === next)).toHaveLength(1)
      }
    }, settled)
    expect(f.notices).toHaveLength(1)
    expect(reopened.device.failedGroups()).toEqual([])
  }, 120_000)
}

test('an app that cannot answer after a restart keeps the stored commit', async () => {
  const f = await fixture()
  const { entry } = await f.storeCommit()
  const reopened = await f.open({
    admit: async () => {
      throw AppErrors.create('NOT_READY')
    },
  })
  await vi.waitFor(() => expect(reopened.admitted.length).toBeGreaterThanOrEqual(2), settled)
  const command = await f.token('meanwhile')
  await expect(f.groupOf(reopened).commitLedger({ tokens: [command] })).rejects.toMatchObject({
    category: 'unavailable',
  })
  expect(new Set(reopened.admitted)).toEqual(new Set([entry.publishID]))
  expect(reopened.publications).toEqual([])
  expect(await f.ports.commitJournal.get()).toEqual(entry)
  expect((await f.readRecord()).receipts).toEqual([])
  reopened.hooks.admit = accept
  await f.untilSettled()
  expect(reopened.publications).toEqual([entry.publishID])
  expect(reopened.installed).toEqual([entry.publishID])
  expect(f.notices).toEqual([])
}, 90_000)

test('a crash at every write between the refusal and the loss notice', async () => {
  let boundaries = 0
  for (let boundary = 0; boundary <= boundaries; boundary++) {
    const f = await fixture()
    const { entry } = await f.storeCommit()
    const crash = createCrashingStorage(await f.world.open())
    if (boundary > 0) crash.crashAfter(boundary)
    const crashing = await f.open({ storage: crash.storage, admit: refuse }).catch(() => undefined)
    if (boundary === 0) {
      await f.untilSettled()
      boundaries = crash.writes()
    } else await vi.waitFor(() => expect(crash.writes()).toBeGreaterThanOrEqual(boundary), settled)
    await crashing?.close()
    const reopened = await f.open({ admit: refuse })
    await f.untilSettled()
    expect(await f.readEffect(), `boundary ${boundary}`).toBe('1')
    expect(new Set(f.notices.map(({ publishID }) => publishID))).toEqual(new Set([entry.publishID]))
    expect(crashing?.publications ?? []).toEqual([])
    expect(reopened.publications).toEqual([])
    await reopened.close()
  }
  expect(boundaries).toBeGreaterThan(2)
}, 180_000)

type OwedRetry = Awaited<ReturnType<typeof storeOwedRetry>>

async function storeOwedRetry() {
  const f = await fixture()
  await f.first.close()
  const owed = await f.token('owed')
  await f.ports.recoveryJournal.putIntent(
    encodeOwedIntent({ owed: [owed], awaitingBootstrap: null }),
  )
  const receiptIDs = new Set<string>()
  const record = (storage: Storage): Storage => ({
    ...storage,
    device: async (scope) => {
      const ports = await storage.device(scope)
      return {
        ...ports,
        groups: {
          ...ports.groups,
          replace: async (group) => {
            for (const { publishID } of group.receipts) receiptIDs.add(publishID)
            return await ports.groups.replace(group)
          },
        },
      }
    },
  })
  const retrying = await f.open({ storage: record(f.storage), link: 'lost publication' })
  await vi.waitFor(async () => expect(await f.ports.commitJournal.get()).not.toBeNull(), settled)
  await vi.waitFor(() => expect(retrying.state.link).toBe('offline'), settled)
  const { receipts } = await f.readRecord()
  expect(receipts).toHaveLength(1)
  expect(receipts[0]).toMatchObject({ outcome: 'recovered', bodies: [owed] })
  expect(await f.readOwed()).toEqual([owed])
  const receiptID = receipts[0]?.publishID
  if (receiptID == null) throw new Error('Missing receipt')
  return { ...f, owed, retrying, receiptID, receiptIDs, record }
}

async function expectOneNotice(f: OwedRetry) {
  await f.untilSettled()
  expect(await f.readOwed()).toEqual([])
  expect(await f.readEffect()).toBe('1')
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]).toMatchObject({ publishID: f.receiptID, droppedTokens: [f.owed] })
  expect(f.receiptIDs).toEqual(new Set([f.receiptID]))
}

test('a refused retry of a recovered entry stays refused through a crash', async () => {
  const f = await storeOwedRetry()
  await f.retrying.close()
  const crashAt = async (step: 'clear' | 'release') => {
    const crash = createCrashingStorage(await f.world.open())
    let armed = true
    const arm = () => {
      if (!armed) return
      armed = false
      crash.crashAfter(1)
    }
    const recorded = f.record(crash.storage)
    const opened = await f.open({
      storage: {
        ...recorded,
        group: async (scope, groupID) => {
          const ports = await recorded.group(scope, groupID)
          return {
            ...ports,
            commitJournal: {
              ...ports.commitJournal,
              clear: async (params) => {
                if (step === 'clear') arm()
                await ports.commitJournal.clear(params)
              },
            },
            recoveryJournal: {
              ...ports.recoveryJournal,
              putIntent: async (intent) => {
                if (step === 'release') arm()
                await ports.recoveryJournal.putIntent(intent)
              },
              clearIntent: async () => {
                if (step === 'release') arm()
                await ports.recoveryJournal.clearIntent()
              },
            },
          }
        },
      },
      admit: refuse,
    })
    await vi.waitFor(() => expect(armed).toBe(false), settled)
    await opened.close()
    expect(opened.publications).toEqual([])
    expect(await f.ports.commitJournal.get()).toBeNull()
    expect((await f.readRecord()).receipts).toMatchObject([
      { publishID: f.receiptID, outcome: 'refused' },
    ])
    expect(await f.readOwed()).toEqual(step === 'clear' ? [f.owed] : [])
    expect(f.notices).toEqual([])
  }
  await crashAt('clear')
  await crashAt('release')
  const reopened = await f.open({ storage: f.record(f.storage) })
  await expectOneNotice(f)
  expect(reopened.admitted).toEqual([])
  expect(reopened.publications).toEqual([])
}, 90_000)

test('a stored retry refused while settlement builds the next one', async () => {
  const f = await storeOwedRetry()
  const entry = await f.ports.commitJournal.get()
  f.retrying.hooks.admit = refuse
  f.retrying.state.link = 'online'
  await expectOneNotice(f)
  expect(new Set(f.retrying.admitted)).toEqual(new Set([entry?.publishID]))
  expect(f.retrying.publications).toEqual([])
}, 90_000)

for (const crashAfterInstall of [false, true]) {
  test(`a refused removal duty is settled with its winning sibling, crash ${crashAfterInstall}`, async () => {
    const f = await fixture({ anchored: true })
    const other = f.others[0]
    if (other == null) throw new Error('Missing member')
    const memberDID = (await other.snapshot()).ownDID
    if (memberDID == null) throw new Error('Missing member DID')
    const epoch = await f.epoch(f.created)
    f.first.state.link = 'lost publication'
    await expect(f.created.remove(memberDID)).rejects.toThrow()
    const entry = await f.ports.commitJournal.get()
    const duty = (await f.ports.adoptionObligations.list()).find(
      (record) => record.publishID === entry?.publishID,
    )
    if (entry == null || duty == null) throw new Error('Missing removal evidence')
    expect(duty.publishID).toBe(entry.publishID)
    expect(f.accepted).not.toContain(entry.publishID)
    await f.first.close()
    const refusing = await f.open({ admit: refuse })
    await f.untilSettled()
    expect(await f.ports.adoptionObligations.list()).toContainEqual(duty)
    await refusing.close()
    if (entry.transition == null) throw new Error('Missing refused rotation')
    const refusedRotation = decodeHubStatement(
      decodeSignedHubStatement(entry.transition.rotation).statement,
    )
    if (refusedRotation.kind !== 'rotation') throw new Error('Missing rotation')
    const chainID = toB64U(refusedRotation.chainID)
    const crash = createCrashingStorage(await f.world.open())
    let installed = false
    const competing = await f.open({
      storage: crashAfterInstall ? crash.storage : f.storage,
      installed: async (tx) => {
        installed = true
        await vi.waitFor(async () => {
          expect((await f.wire.store.getNode({ chainID, nodeID: duty.parentNodeID }))?.state).toBe(
            'superseded',
          )
        }, settled)
        expect(
          await (await f.storage.group(tx, f.created.id)).adoptionObligations.list(),
        ).not.toContainEqual(duty)
        if (crashAfterInstall) crash.crashAfter(1)
      },
    })
    const token = await f.token('winning sibling')
    const committing = f.groupOf(competing).commitLedger({ tokens: [token] })
    if (crashAfterInstall)
      await committing.catch((error: unknown) => {
        expect(error).toBeInstanceOf(Error)
      })
    else await committing
    expect(installed).toBe(true)
    if (crashAfterInstall)
      await expect(crash.storage.device(crash.storage.base)).rejects.toThrow('crash')
    await vi.waitFor(async () => expect(await f.epoch(other)).toBe(epoch + 1), settled)
    const transition = f.wire.publicationAttempts.find(
      (attempt) =>
        attempt.publishID !== entry.publishID && attempt.publishID === competing.installed[0],
    )?.chain
    expect(transition?.kind).toBe('rotation')
    if (transition?.kind !== 'rotation') throw new Error('Missing winning rotation')
    expect(transition.child.key).not.toEqual(refusedRotation.childKey)
    const parent = await f.wire.store.getNode({ chainID, nodeID: duty.parentNodeID })
    expect(parent?.state).toBe('superseded')
    expect(parent?.adoptedChild).not.toBe(duty.childNodeID)
    expect(await f.wire.store.getNode({ chainID, nodeID: duty.childNodeID })).toBeNull()
    expect(await f.ports.commitJournal.listRefused()).toEqual([])
    expect(await f.ports.adoptionObligations.list()).not.toContainEqual(duty)
    await competing.close()
    const reopened = await f.open()
    await f.untilSettled()
    expect(await f.epoch(f.groupOf(reopened))).toBe(epoch + 1)
    await vi.waitFor(() => expect(f.groupOf(reopened).health().activation).toBe('active'), settled)
    expect(await f.ports.adoptionObligations.list()).not.toContainEqual(duty)
    expect(f.notices.map(({ publishID }) => publishID)).toEqual([entry.publishID])
  }, 90_000)
}

test('a published losing child still reports a real fork after a sibling is adopted', async () => {
  const f = await hostileAncestorAdoption({ variant: 'registry', cleanup })
  const chain = f.creator.connection.adapter.chain
  const info = await f.wire.store.getChain({ chainID: f.root.chainID })
  const child = await f.wire.store.getNode({ chainID: f.root.chainID, nodeID: f.installed.nodeID })
  if (chain == null || info == null || child?.publishID == null)
    throw new Error('Missing published fork')
  expect(child.parentID).toBe(f.root.nodeID)
  expect(f.winner.nodeID).not.toBe(child.nodeID)
  await f.creator.peer.dispose()
  await f.creator.peer.drained()
  await f.adopt()
  await f.creator.obligations.put({
    publishID: child.publishID,
    audience: chain.audience,
    parentNodeID: f.root.nodeID,
    childNodeID: child.nodeID,
    parentEpoch: f.root.epoch,
    signerKey: { alg: 'Ed25519', bytes: f.controller.publicKey },
    signerIndex: 0,
    handover: null,
  })
  const notices: Array<SecurityNotice> = []
  const coordinator = createAdoptionCoordinator({
    groupID: info.chain.commitTopicID,
    genesisKey: { alg: 'Ed25519', bytes: info.chain.genesisKey },
    obligations: f.creator.obligations,
    journal: f.creator.journal,
    mls: {
      hubController: async () => ({
        key: f.controller.publicKey,
        index: 0,
        history: [f.controller.publicKey],
      }),
    },
    chain: () => chain,
    runInLane: (run) => run(),
    replayJournal: async () => {},
    catchUp: async () => 'complete',
    readProved: async () => f.installed,
    onSecurityNotice: (notice) => {
      notices.push(notice)
    },
  })
  try {
    await coordinator.reconcile({ trigger: 'hostRequest' })
    await coordinator.drained()
    expect(notices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'forkDetected',
          childNodeID: child.nodeID,
          adoptedChildNodeID: f.winner.nodeID,
        }),
        expect.objectContaining({ kind: 'superseded', nodeID: f.root.nodeID }),
      ]),
    )
  } finally {
    coordinator.dispose()
    await coordinator.drained()
  }
}, 90_000)
