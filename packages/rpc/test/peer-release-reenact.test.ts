import { createMemoryRecoveryJournal, type MemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { defineErrors } from '@sozai/error'
import { expect, onTestFinished, test, vi } from 'vitest'

import { decodeOwedIntent, encodeOwedIntent } from '../src/recovery-record.js'
import { createAnchoredApplyFixture, disposeAnchoredApply } from './fixtures/anchored-apply.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { makeMLSPeer, type TestPeer } from './fixtures/peer.js'

const StorageErrors = defineErrors('ST', { CONNECTION_DOWN: 'unavailable' })
const recoverySecret = new Uint8Array(32).fill(0x5e)
const members = ['alice', 'bob']

async function setup(owed: Array<string>) {
  const hub = new DurableFakeHub()
  const recoveryJournal = createMemoryRecoveryJournal()
  await recoveryJournal.putIntent(encodeOwedIntent({ owed, awaitingBootstrap: null }))
  const bob = makeMLSPeer({
    hub,
    localDID: 'bob',
    recoverySecret,
    options: { members, recoveryJournal },
  })
  onTestFinished(() => bob.peer.dispose())
  expect(await bob.peer.replay()).toEqual({ reenact: owed })
  const restart = () => {
    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, members },
    })
    onTestFinished(() => restarted.peer.dispose())
    return restarted.peer
  }
  const stored = async () => {
    const bytes = await recoveryJournal.getIntent()
    return bytes == null ? null : decodeOwedIntent(bytes)
  }
  return { bob, recoveryJournal, restart, stored }
}

test('a released entry does not come back after a restart and the others do', async () => {
  const f = await setup(['first', 'second'])
  await f.bob.peer.releaseReenact(['first', 'unknown'])
  await f.bob.peer.dispose()
  expect(await f.restart().replay()).toEqual({ reenact: ['second'] })
})

test('releasing the last entry clears the stored intent', async () => {
  const f = await setup(['first'])
  await f.bob.peer.releaseReenact(['first'])
  expect(await f.stored()).toBeNull()
})

test.each(['before', 'after'] as const)(
  'a release that fails %s its write rejects and works when it is called again',
  async (moment) => {
    const f = await setup(['first', 'second'])
    const put = f.recoveryJournal.putIntent.bind(f.recoveryJournal)
    vi.spyOn(f.recoveryJournal, 'putIntent').mockImplementationOnce(async (intent) => {
      if (moment === 'after') await put(intent)
      throw StorageErrors.create('CONNECTION_DOWN')
    })
    await expect(f.bob.peer.releaseReenact(['first'])).rejects.toMatchObject({
      category: 'unavailable',
    })
    await f.bob.peer.releaseReenact(['first'])
    expect((await f.stored())?.owed).toEqual(['second'])
  },
)

type OpenPeer = (recoveryJournal: MemoryRecoveryJournal) => Promise<TestPeer>
const openers: Record<string, OpenPeer> = {
  unanchored: async (recoveryJournal) => {
    const bob = makeMLSPeer({
      hub: new DurableFakeHub(),
      localDID: 'bob',
      recoverySecret,
      options: { members, recoveryJournal },
    })
    onTestFinished(() => bob.peer.dispose())
    return bob
  },
  anchored: async (recoveryJournal) => {
    onTestFinished(disposeAnchoredApply)
    const f = await createAnchoredApplyFixture()
    await f.member.peer.dispose()
    Object.assign(f.member, { recoveryJournal })
    return f.restart()
  },
}

test.each(Object.keys(openers))(
  'a slow read of the intent does not undo a release, %s',
  async (kind) => {
    const recoveryJournal = createMemoryRecoveryJournal()
    await recoveryJournal.putIntent(
      encodeOwedIntent({ owed: ['first', 'second'], awaitingBootstrap: null }),
    )
    const { peer } = (await openers[kind]?.(recoveryJournal)) ?? {}
    if (peer == null) throw new Error('Missing peer')
    await peer.replay()
    vi.spyOn(recoveryJournal, 'putIntent').mockRejectedValueOnce(
      StorageErrors.create('CONNECTION_DOWN'),
    )
    await expect(peer.releaseReenact(['first'])).rejects.toMatchObject({ category: 'unavailable' })
    const read = recoveryJournal.getIntent.bind(recoveryJournal)
    const entered = Promise.withResolvers<void>()
    const delivered = Promise.withResolvers<void>()
    vi.spyOn(recoveryJournal, 'getIntent').mockImplementationOnce(async () => {
      const bytes = await read()
      entered.resolve()
      await delivered.promise
      return bytes
    })
    const replay = peer.replay()
    await entered.promise
    const release = peer.releaseReenact(['first'])
    await new Promise((resolve) => setImmediate(resolve))
    delivered.resolve()
    await Promise.all([replay, release])
    await peer.releaseReenact(['second'])
    expect(await recoveryJournal.getIntent()).toBeNull()
  },
)

test('an intent that cannot be read is left as it is', async () => {
  const f = await setup(['first'])
  await f.bob.peer.dispose()
  const broken = new Uint8Array([1, 2, 3])
  await f.recoveryJournal.putIntent(broken)
  const peer = f.restart()
  await peer.replay()
  await peer.releaseReenact(['first'])
  expect(await f.recoveryJournal.getIntent()).toEqual(broken)
})

test('a disposed peer refuses a release and keeps the entry', async () => {
  const f = await setup(['first'])
  await f.bob.peer.dispose()
  await expect(f.bob.peer.releaseReenact(['first'])).rejects.toThrow()
  expect((await f.stored())?.owed).toEqual(['first'])
})
