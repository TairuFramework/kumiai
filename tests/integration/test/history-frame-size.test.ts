import { randomIdentity } from '@kokuin/token'
import { commitLedgerEntries, createGroup, signLedgerEntry } from '@kumiai/mls'
import { createGroupMLS, createLedgerEntrySlot } from '@kumiai/mls-rpc'
import {
  assertFrameFits,
  bindDurableClock,
  commitTopic,
  digestAppliedCommit,
  durableClockOf,
  OperationOutcomeError,
} from '@kumiai/rpc'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { expect, test, vi } from 'vitest'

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
import { createWireHub } from './log-hub-over-wire.js'

test('horizon history and a 64 KiB consumer entry fit the real hub with the final recovery seal', async () => {
  const fixturePath = new URL(
    '../../../packages/mls/test/fixtures/history-probe.ts',
    import.meta.url,
  ).href
  const probe = (await import(fixturePath)) as {
    frameMeasurements: (options: {
      onlyHorizon: boolean
      onHorizonFrames: (frames: Record<string, Uint8Array>, delta: number) => Promise<void>
    }) => Promise<boolean>
  }
  const hub = createWireHub()
  const identity = randomIdentity()
  const connection = hub.connect(identity)
  const topicID = commitTopic(new Uint8Array(32).fill(53))
  const seen: Array<number> = []
  try {
    await connection.subscribe({ subscriberDID: identity.id, topicID, retention: 3600 })
    expect(
      await probe.frameMeasurements({
        onlyHorizon: true,
        onHorizonFrames: async (frames, delta) => {
          seen.push(delta)
          for (const name of ['commit', 'Welcome', 'sealed GroupInfo + ledger']) {
            const frame = frames[name]
            if (frame == null) throw new Error('Missing horizon frame')
            assertFrameFits(frame)
            await connection.publish({
              senderDID: identity.id,
              topicID,
              payload: frame,
              retain: 'log',
            })
          }
        },
      }),
    ).toBe(true)
    expect(seen).toEqual([85, 85])
    const stored = await connection.fetchTopic({ subscriberDID: identity.id, topicID, limit: 10 })
    expect(stored.messages).toHaveLength(6)
  } finally {
    await hub.dispose()
  }
}, 600_000)

test('a final frame one byte above the hub cap settles rejected before publishing', async () => {
  const hub = createWireHub()
  const identity = randomIdentity()
  let group = (await createGroup({ identity, groupID: 'frame-cap-side-effects' })).group
  const access = await createDurableHandleAccess({
    handle: () => group,
    adopt: (next) => {
      group = next
    },
  })
  const crypto = createDurableGroupCrypto(access)
  const mls = createGroupMLS({
    ...groupMLSDependencies(access),
    identity,
    entrySlot: createLedgerEntrySlot(),
  })
  const connection = hub.connect(identity)
  const publish = vi.spyOn(connection, 'publish')
  const host = createOperationHost(access, identity)
  const put = vi.spyOn(host.control, 'apply')
  const peer = createGroupPeer<Protocols>({
    sourceWire: createMemorySourceWire(),
    openedDeliveryContext,
    appOutboxLimit: 128,
    hub: connection,
    crypto,
    mls,
    localDID: identity.id,
    ...host,
    prepareBuild: bindDurableClock(Reflect.get(mls, durableClockOf), (op, frame) =>
      host.prepareBuild(op, (built, entries) => {
        const sealed = new Uint8Array(786433 - built.commit.length - 9)
        sealed.set(entries.sealed)
        return frame(built, { ...entries, sealed })
      }),
    ),
    protocols: { chat },
    handlers: {
      chat: { 'chat/changed': () => {}, 'chat/posted': () => {}, 'chat/double': () => ({}) },
    },
  })
  try {
    await peer.resync()
    const token = await signLedgerEntry({
      identity,
      entry: {
        groupID: group.groupID,
        type: 'note',
        subject: identity.id,
        value: 'cap',
      },
    })
    const before = publish.mock.calls.length
    const request = operationRequest('ledger', { tokens: [token] })
    host.builders.set(request.id, async (_op, supplied) => {
      const built = await commitLedgerEntries({ group: supplied, tokens: [token] })
      return {
        commit: built.commitMessage,
        bodies: [token],
        journal: encodeJournal(built.newGroup),
        welcome: null,
        epoch: Number(group.epoch),
        authenticatorBefore: group.state.keySchedule.epochAuthenticator.slice(),
        incarnation: 1,
        digest: digestAppliedCommit(built.commitMessage),
      }
    })
    await expect(peer.commit(request)).rejects.toMatchObject({
      name: OperationOutcomeError.name,
      outcome: { opID: request.id, kind: 'rejected', reason: expect.stringContaining('exceeds') },
    })
    expect(put).toHaveBeenCalledTimes(2)
    expect((await host.control.load()).operations).toEqual([])
    expect((await host.control.load()).outcomes).toEqual([
      expect.objectContaining({ opID: request.id, kind: 'rejected' }),
    ])
    expect(publish.mock.calls.length).toBe(before)
    const fetched = await connection.fetchTopic({
      subscriberDID: identity.id,
      topicID: commitTopic(await mls.exportRecoverySecret()),
    })
    expect(fetched.messages).toHaveLength(0)
    expect(group.epoch).toBe(0n)
  } finally {
    await peer.dispose()
    await hub.dispose()
  }
})
