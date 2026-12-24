import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { defineErrors } from '@sozai/error'
import { expect, onTestFinished, test, vi } from 'vitest'

import { decodeOwedIntent, encodeOwedIntent } from '../src/recovery-record.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { makeMLSPeer } from './fixtures/peer.js'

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
