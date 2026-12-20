import {
  commitLedgerEntries,
  createGroup,
  type GroupHandle,
  readGroupStateSummary,
  restoreGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import {
  createGroupCrypto,
  createGroupMLS,
  createLedgerEntrySlot,
  guardedReplace,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import { createGroupPeer } from '@kumiai/rpc'
import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { expect, test, vi } from 'vitest'

import {
  chat,
  createMemoryAnchorStore,
  createMemoryAppCursorStore,
  createMemoryAppOutbox,
  createMemoryCommitJournal,
  decodeJournal,
  encodeJournal,
  type Protocols,
} from './app-lane-e2e.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { deviceIdentity } from './fixtures/device.js'
import { createGapHub } from './gap-hub.js'

test('real MLS publishes paired snapshots only after an awaited adoption callback', async () => {
  const identity = await deviceIdentity()
  const created = await createGroup(
    fixtureOptions({ now: Date.now, identity, groupID: 'admission-integration' }),
  )
  let handle: GroupHandle = created.group
  const epochBefore = Number(handle.epoch)
  const access = simpleHandleAccess({
    handle: () => handle,
    adopt: async (next) => {
      handle = next
      const admissionInsideCallback = await mls.sendAdmission()
      expect(admissionInsideCallback).toEqual({ epoch: epochBefore, admissible: true })
      expect(crypto.epoch()).toBe(epochBefore)
    },
  })
  const crypto = createGroupCrypto({ access })
  const mls = createGroupMLS({ access, identity, entrySlot: createLedgerEntrySlot() })
  const token = await signLedgerEntry({
    identity,
    entry: {
      groupID: handle.groupID,
      type: 'note',
      subject: identity.id,
      value: 'admission',
    },
  })
  const result = await commitLedgerEntries({ identity, group: handle, tokens: [token] })
  await guardedReplace({ access, next: result.newGroup })
  expect(mls.sendAdmission()).toEqual({ epoch: Number(handle.epoch), admissible: true })
  expect(crypto.epoch()).toBe(mls.sendAdmission().epoch)
})

test('accepted adoption entries seal at the matching admission epoch once the delivery worker publishes them', async () => {
  const hub = createGapHub()
  const identity = await deviceIdentity()
  const appOutbox = createMemoryAppOutbox()
  let releasePut: () => void = () => {}
  let enteredPut: () => void = () => {}
  const putGate = new Promise<void>((resolve) => {
    releasePut = resolve
  })
  const putEntered = new Promise<void>((resolve) => {
    enteredPut = resolve
  })
  let handle = (
    await createGroup(
      fixtureOptions({ now: Date.now, identity, groupID: 'admission-dispatch-integration' }),
    )
  ).group
  const epochBefore = Number(handle.epoch)
  const access = simpleHandleAccess({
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
  const crypto = createGroupCrypto({ access })
  const mls = createGroupMLS({ access, identity, entrySlot: createLedgerEntrySlot() })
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
  const peer = createGroupPeer<Protocols>({
    logSource: 'loopback:test',
    hub: hub.connect(identity),
    crypto,
    mls,
    recoveryJournal: createMemoryRecoveryJournal(),
    journal: createMemoryCommitJournal(),
    anchorStore: createMemoryAnchorStore(),
    appCursorStore: createMemoryAppCursorStore(),
    appOutbox: {
      ...appOutbox,
      put: async (entry) => {
        if (entry.lastAttempt == null) {
          expect(mls.sendAdmission()).toEqual({ epoch: epochBefore, admissible: true })
          enteredPut()
          await putGate
        }
        await appOutbox.put(entry)
      },
    },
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
    adoptJournalled: async (blob) => {
      const serialized = decodeJournal(blob)
      if (readGroupStateSummary(serialized).epoch <= handle.epoch) return
      await guardedReplace({
        access,
        next: await restoreGroupState({
          resolveControllerChain: fixtureResolveControllerChain,
          serialized,
        }),
      })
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
    const result = await commitLedgerEntries({ identity, group: handle, tokens: [token] })
    let adopted = false
    const adoption = peer
      .commit({
        build: async () => ({
          commit: result.commitMessage,
          tokens: [],
          bodies: [token],
          kind: 'ledger',
          journal: encodeJournal(result.newGroup),
          hubWitness: null,
          onDiscarded: () => {},
          onAccepted: () => guardedReplace({ access, next: result.newGroup }),
        }),
      })
      .then(() => {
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
