import { encodeEventFrame } from '@kumiai/broadcast'
import { decodeClientState, encodeClientState, restoreGroup } from '@kumiai/mls'
import type { PendingAppFrame } from '@kumiai/rpc'
import { createPendingDrainDouble } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { describe, expect, test } from 'vitest'

import { createGroupCrypto } from '../src/crypto.js'
import { createRealGroup, testHandleAccess } from './fixtures/real-group.js'

const utf8 = new TextEncoder()

function deferred() {
  const { promise, resolve } = defer<void>()
  return { promise, resolve }
}

describe('real MLS durable host save ordering', () => {
  test('a delayed pre-open save finishes before the atomic open, and a stale same-epoch save cannot replace it', async () => {
    const group = await createRealGroup(1, 'real-port-save-order')
    const receiver = group.members[0]
    if (receiver == null) throw new Error('missing receiver')
    const before = encodeClientState(receiver.handle.state)
    const records = new Map<string, PendingAppFrame>()
    let savedState = before
    let savedVersion = 0
    const order: Array<string> = []
    const gate = deferred()
    const entered = deferred()
    const persistEntered = deferred()
    let tail = Promise.resolve()
    const serialized = async <T>(work: () => Promise<T>): Promise<T> => {
      const previous = tail
      const next = deferred()
      tail = next.promise
      await previous
      try {
        return await work()
      } finally {
        next.resolve()
      }
    }
    const saveHandle = async (state: Uint8Array, version: number, wait?: Promise<void>) => {
      return serialized(async () => {
        entered.resolve()
        await wait
        if (version <= savedVersion) return false
        savedState = state.slice()
        savedVersion = version
        order.push('earlier')
        return true
      })
    }
    const completed = new Set<string>()
    const pending = {
      ...createPendingDrainDouble(),
      persistOpened: async (state: Uint8Array, record: PendingAppFrame) => {
        persistEntered.resolve()
        await serialized(async () => {
          if (completed.has(record.frame.id)) throw new Error('Completed app frame ID reused')
          savedState = state.slice()
          savedVersion = 2
          records.set(record.frame.id, record)
          order.push('opened')
        })
      },
      list: async () => [...records.values()],
      complete: async (id: string) => {
        records.delete(id)
        completed.add(id)
      },
    }
    const sender = createGroupCrypto({
      access: testHandleAccess({ handle: () => group.committer.handle, adopt: () => {} }),
    })
    const receiverAccess = testHandleAccess({
      handle: () => receiver.handle,
      adopt: () => {},
      stateVersion: () => savedVersion,
    })
    const receiverPort = createGroupCrypto({
      access: receiverAccess,
      pending,
    })
    const aad = utf8.encode('topic')
    const sealed = await sender.wrap({
      bytes: encodeEventFrame({ prc: 'posted', data: { text: 'hello' } }),
      aad,
    })
    const frame = {
      groupID: receiver.handle.groupID,
      incarnation: 1,
      id: 'real-port-frame',
      topicID: 'topic',
      protocol: 'chat',
      segment: Number(receiver.handle.epoch),
      position: '1',
    }

    const earlierSave = saveHandle(before, 1, gate.promise)
    await entered.promise
    const opening = receiverPort.unwrap({ bytes: sealed, expectedAAD: aad, frame })
    await persistEntered.promise
    expect(records.size).toBe(0)
    gate.resolve()
    await earlierSave
    await expect(opening).resolves.toMatchObject({
      payload: encodeEventFrame({ prc: 'posted', data: { text: 'hello' } }),
      senderDID: group.committer.identity.id,
    })
    expect(order).toEqual(['earlier', 'opened'])
    expect(savedVersion).toBe(2)
    expect((await receiverAccess.readControl(async (scope) => scope.source)).stateVersion).toBe(
      savedVersion,
    )
    expect(savedState).toEqual(encodeClientState(receiver.handle.state))
    expect(await pending.list()).toHaveLength(1)

    expect(await saveHandle(before, 1)).toBe(false)
    expect(savedState).toEqual(encodeClientState(receiver.handle.state))
    const restoredState = decodeClientState(savedState)
    if (restoredState == null) throw new Error('invalid saved state')
    const restored = await restoreGroup({
      state: restoredState,
      credential: receiver.handle.credential,
    })
    await expect(restored.decrypt({ message: sealed, expectedAAD: aad })).rejects.toThrow()
    expect(await pending.list()).toHaveLength(1)
  })
})
