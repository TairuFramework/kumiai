import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

describe('resync() takes the commit mutex', () => {
  test('resync() does not rebuild while a commit holds the lane', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x11)
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
    await flush()

    const order: Array<string> = []
    let releaseBuild: (() => void) | undefined
    const buildGate = new Promise<void>((resolve) => {
      releaseBuild = resolve
    })

    const build = buildLedgerCommit({ member: alice, tokens: [] })
    const committing = alice.peer.commit({
      build: async () => {
        order.push('build-start')
        await buildGate
        const pending = await build()
        order.push('build-end')
        return pending
      },
    })
    await flush()

    const resyncing = alice.peer.resync().then(() => {
      order.push('resync-done')
    })
    await flush()

    expect(order).toEqual(['build-start'])

    releaseBuild?.()
    await committing
    await resyncing
    expect(order).toEqual(['build-start', 'build-end', 'resync-done'])

    await alice.peer.dispose()
  })
})
