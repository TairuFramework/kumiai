import { randomIdentity } from '@kokuin/token'
import { commitLedgerEntries, createGroup, type GroupHandle, signLedgerEntry } from '@kumiai/mls'
import { createGroupMLS, createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { bindDurableClock, digestAppliedCommit, durableClockOf } from '@kumiai/rpc'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { expect, test, vi } from 'vitest'

import { testAdmission } from '../../../packages/mls-rpc/test/fixtures/admission.js'
import {
  chat,
  createDurableGroupCrypto,
  createDurableHandleAccess,
  createOperationHost,
  encodeJournal,
  groupMLSDependencies,
  operationRequest,
  type Protocols,
} from './app-lane-e2e.js'
import { openedDeliveryContext } from './fixtures/opened-delivery.js'
import { createVersionedGroupPeer as createGroupPeer } from './fixtures/versioned-peer.js'
import { createGapHub } from './gap-hub.js'

test('real MLS publishes paired snapshots only after an awaited adoption callback', async () => {
  const identity = randomIdentity()
  const created = await createGroup({ identity, groupID: 'admission-integration' })
  let handle: GroupHandle = created.group
  const epochBefore = Number(handle.epoch)
  const access = await createDurableHandleAccess({
    handle: () => handle,
    adopt: async (next) => {
      handle = next
      const admissionInsideCallback = await mls.sendAdmission()
      expect(admissionInsideCallback).toEqual({ epoch: epochBefore, admissible: true })
      expect(crypto.epoch()).toBe(epochBefore)
    },
  })
  const crypto = createDurableGroupCrypto(access)
  const mls = createGroupMLS({
    ...groupMLSDependencies(access),
    identity,
    entrySlot: createLedgerEntrySlot(),
  })
  const token = await signLedgerEntry({
    identity,
    entry: {
      groupID: handle.groupID,
      type: 'note',
      subject: identity.id,
      value: 'admission',
    },
  })
  const result = await commitLedgerEntries({ group: handle, tokens: [token] })
  await expect(
    access.replace(result.newGroup, undefined, undefined, testAdmission),
  ).resolves.toBeUndefined()
  expect(mls.sendAdmission()).toEqual({ epoch: Number(handle.epoch), admissible: true })
  expect(crypto.epoch()).toBe(mls.sendAdmission().epoch)
})

test('accepted adoption entries seal at the matching admission epoch once the delivery worker publishes them', async () => {
  const hub = createGapHub()
  const identity = randomIdentity()
  let appOutbox: ReturnType<typeof createOperationHost>['appOutbox']
  let releasePut: () => void = () => {}
  let enteredPut: () => void = () => {}
  const putGate = new Promise<void>((resolve) => {
    releasePut = resolve
  })
  const putEntered = new Promise<void>((resolve) => {
    enteredPut = resolve
  })
  let handle = (await createGroup({ identity, groupID: 'admission-dispatch-integration' })).group
  const epochBefore = Number(handle.epoch)
  const access = await createDurableHandleAccess({
    handle: () => handle,
    adopt: async (next) => {
      handle = next
      expect(await mls.sendAdmission()).toEqual({ epoch: epochBefore, admissible: true })
      await peer.protocol('chat').dispatch('chat/posted', { data: { text: 'during adoption' } })
      expect(await appOutbox.list()).toHaveLength(1)
      expect((await appOutbox.list())[0]).toMatchObject({
        protocol: 'chat',
        prc: 'chat/posted',
        lastAttempt: null,
      })
      expect(mls.sendAdmission()).toEqual({ epoch: epochBefore, admissible: true })
      expect(access.epoch()).toBe(epochBefore)
      expect(seals).toHaveLength(0)
    },
  })
  const crypto = createDurableGroupCrypto(access)
  const mls = createGroupMLS({
    ...groupMLSDependencies(access),
    identity,
    entrySlot: createLedgerEntrySlot(),
  })
  const seals: Array<number> = []
  const wrap = crypto.wrap.bind(crypto)
  vi.spyOn(crypto, 'wrap').mockImplementation(async ({ bytes, ...opts }) => {
    const sealed = await wrap({ bytes, ...opts })
    const admission = mls.sendAdmission()
    expect(admission.admissible).toBe(true)
    expect(crypto.frameEpoch(sealed)).toBe(admission.epoch)
    seals.push(admission.epoch)
    return sealed
  })
  const host = createOperationHost(access, identity)
  const prepare = host.appPublication.prepare.bind(host.appPublication)
  vi.spyOn(host.appPublication, 'prepare').mockImplementation(async (...args) => {
    const frame = await prepare(...args)
    const admission = mls.sendAdmission()
    expect(admission.admissible).toBe(true)
    expect(crypto.frameEpoch(frame.payload)).toBe(admission.epoch)
    seals.push(admission.epoch)
    return frame
  })
  appOutbox = host.appOutbox
  const peer = createGroupPeer<Protocols>({
    sourceWire: createMemorySourceWire(),
    openedDeliveryContext,
    hub: hub.connect(identity),
    crypto,
    mls,
    ...host,
    appOutbox: bindDurableClock(Reflect.get(appOutbox, durableClockOf), {
      ...appOutbox,
      put: async (entry) => {
        if (entry.lastAttempt == null) {
          expect(mls.sendAdmission()).toEqual({ epoch: epochBefore, admissible: true })
          enteredPut()
          await putGate
        }
        await appOutbox.put(entry)
      },
    }),
    appOutboxLimit: 16,
    localDID: identity.id,
    protocols: { chat },
    handlers: {
      chat: {
        'chat/changed': () => {},
        'chat/posted': () => {},
        'chat/double': () => ({}),
      },
    },
  })
  try {
    await peer.resync()
    const token = await signLedgerEntry({
      identity,
      entry: {
        groupID: handle.groupID,
        type: 'note',
        subject: identity.id,
        value: 'adoption',
      },
    })
    let adopted = false
    const request = operationRequest('ledger', { tokens: [token] })
    host.builders.set(request.id, async (_op, supplied) => {
      const result = await commitLedgerEntries({ group: supplied, tokens: [token] })
      return {
        commit: result.commitMessage,
        bodies: [token],
        journal: encodeJournal(result.newGroup),
        welcome: null,
        epoch: Number(handle.epoch),
        authenticatorBefore: handle.state.keySchedule.epochAuthenticator.slice(),
        incarnation: 1,
        digest: digestAppliedCommit(result.commitMessage),
      }
    })
    const adoption = peer.commit(request).then(() => {
      adopted = true
    })
    await putEntered
    expect(adopted).toBe(false)
    expect(await appOutbox.list()).toEqual([])
    expect(seals).toEqual([])
    releasePut()
    await adoption
    expect(mls.sendAdmission()).toEqual({ epoch: epochBefore + 1, admissible: true })
    expect(seals).toEqual([])
    expect(await appOutbox.list()).toHaveLength(1)
    expect((await appOutbox.list())[0]?.lastAttempt).toBeNull()
    await vi.waitFor(() => expect(seals).toEqual([epochBefore + 1]))
    await vi.waitFor(async () => expect(await appOutbox.list()).toEqual([]))
  } finally {
    await peer.dispose()
    await hub.dispose()
  }
})
