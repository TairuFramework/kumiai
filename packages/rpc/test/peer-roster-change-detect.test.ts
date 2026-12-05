import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { detectLeafAdmission, detectRosterChange } from '../src/roster.js'
import { publishCommit } from './fixtures/commits.js'
import { makeMLSPeer } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

describe('a commit that changes the roster or rejoins a member rotates the app-lane anchor', () => {
  test('a remove-only commit is detected: the anchor advances', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x21)
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { members: ['bob', 'carol'] },
    })
    await flush()
    expect(bob.peer.anchorEpoch()).toBe(1)

    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1, removes: ['carol'] })
    await flush()

    expect(bob.mls.epoch()).toBe(2)
    expect(bob.mls.leaves()).not.toContain('carol')
    expect(bob.peer.anchorEpoch()).toBe(2)

    await bob.peer.dispose()
  })

  test('an Add and a Remove in one commit is detected — the case a count check misses', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x22)
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { members: ['bob', 'carol'] },
    })
    await flush()
    expect(bob.peer.anchorEpoch()).toBe(1)

    await publishCommit({
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 1,
      adds: ['dave'],
      removes: ['carol'],
    })
    await flush()

    expect(bob.mls.leaves()).toEqual(['bob', 'dave'])
    expect(bob.peer.anchorEpoch()).toBe(2)

    await bob.peer.dispose()
  })

  test("an add-only commit is detected: the anchor advances to the joiner's add epoch", async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x23)
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret, options: { members: ['bob'] } })
    await flush()

    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1, adds: ['dave'] })
    await flush()

    expect(bob.mls.epoch()).toBe(2)
    expect(bob.mls.leaves()).toContain('dave')
    expect(bob.peer.anchorEpoch()).toBe(2)

    await bob.peer.dispose()
  })

  test('an update / no-op commit is NOT detected, even as it advances the epoch', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x24)
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { members: ['bob', 'carol'] },
    })
    await flush()

    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1 })
    await flush()

    expect(bob.mls.epoch()).toBe(2)
    expect(bob.mls.leaves()).toEqual(['bob', 'carol'])
    expect(bob.peer.anchorEpoch()).toBe(1)

    await bob.peer.dispose()
  })

  test('an external-commit rejoin by a member the roster lost is detected: it brings a DID back', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x25)
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret, options: { members: ['bob'] } })
    await flush()

    await publishCommit({
      hub,
      senderDID: 'alice',
      committerDID: 'dave',
      recoverySecret,
      epoch: 1,
      external: true,
    })
    await flush()

    expect(bob.mls.epoch()).toBe(2)
    expect(bob.mls.leaves()).toContain('dave')
    expect(bob.peer.anchorEpoch()).toBe(2)

    await bob.peer.dispose()
  })

  test('an external-commit rejoin by a member still IN the roster is invisible to a DID diff, and rotates anyway', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x26)
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { members: ['bob', 'dave'] },
    })
    await flush()

    await publishCommit({
      hub,
      senderDID: 'alice',
      committerDID: 'dave',
      recoverySecret,
      epoch: 1,
      external: true,
    })
    await flush()

    expect(bob.mls.epoch()).toBe(2)
    expect(bob.mls.leaves()).toEqual(['bob', 'dave'])
    expect(detectRosterChange({ before: ['bob', 'dave'], after: bob.mls.leaves() })).toBe(false)
    expect(bob.peer.anchorEpoch()).toBe(2)

    await bob.peer.dispose()
  })

  test('a same-DID leaf replacement is invisible to a DID diff, and rotates on the fresh leaf', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x27)
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { members: ['bob', 'carol'] },
    })
    await flush()

    await publishCommit({
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 1,
      adds: ['carol'],
      removes: ['carol'],
    })
    await flush()

    expect(bob.mls.epoch()).toBe(2)
    expect(bob.mls.leaves()).toEqual(['bob', 'carol'])
    expect(detectRosterChange({ before: ['bob', 'carol'], after: bob.mls.leaves() })).toBe(false)
    expect(bob.peer.anchorEpoch()).toBe(2)

    await bob.peer.dispose()
  })

  test("the re-added member's own first commit is a path, not an Add: no rotation", async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x28)
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { members: ['bob', 'carol'] },
    })
    await flush()

    await publishCommit({
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 1,
      adds: ['carol'],
      removes: ['carol'],
    })
    await flush()
    expect(bob.peer.anchorEpoch()).toBe(2)

    await publishCommit({ hub, senderDID: 'carol', recoverySecret, epoch: 2 })
    await flush()

    expect(bob.mls.epoch()).toBe(3)
    expect(bob.peer.anchorEpoch()).toBe(2)

    await bob.peer.dispose()
  })
})

describe('detectRosterChange — set-inequality semantics', () => {
  test('a DID present before and absent after is a change', () => {
    expect(detectRosterChange({ before: ['a', 'b', 'c'], after: ['a', 'c'] })).toBe(true)
  })

  test('a self-removal — the leaf gone for everyone — is a change', () => {
    expect(detectRosterChange({ before: ['a', 'b'], after: ['a'] })).toBe(true)
  })

  test('an Add and a Remove together is a change, though the count is unchanged', () => {
    expect(detectRosterChange({ before: ['a', 'b'], after: ['a', 'c'] })).toBe(true)
  })

  test('an add-only is a change: the set-difference predicate missed exactly this', () => {
    expect(detectRosterChange({ before: ['a'], after: ['a', 'b'] })).toBe(true)
  })

  test('an unchanged roster is not a change', () => {
    expect(detectRosterChange({ before: ['a', 'b'], after: ['a', 'b'] })).toBe(false)
  })

  test('order and duplicates do not matter', () => {
    expect(detectRosterChange({ before: ['a', 'b', 'a'], after: ['b', 'a'] })).toBe(false)
    expect(detectRosterChange({ before: ['b', 'a'], after: ['a'] })).toBe(true)
    expect(detectRosterChange({ before: ['a'], after: ['a', 'a'] })).toBe(false)
  })

  test('an empty before roster gaining a DID is a change', () => {
    expect(detectRosterChange({ before: [], after: ['a', 'b'] })).toBe(true)
    expect(detectRosterChange({ before: [], after: [] })).toBe(false)
  })
})

describe('detectLeafAdmission — a value that appears is an Add', () => {
  test('a fresh admission is an Add, even for a DID the roster held', () => {
    expect(detectLeafAdmission({ before: ['carol#1'], after: ['carol#2'] })).toBe(true)
    expect(detectLeafAdmission({ before: [], after: ['dave#2'] })).toBe(true)
  })

  test('an admission that only disappears is a path, an Update or a Remove', () => {
    expect(detectLeafAdmission({ before: ['carol#1'], after: [] })).toBe(false)
    expect(detectLeafAdmission({ before: ['carol#1', 'dave#1'], after: ['dave#1'] })).toBe(false)
    expect(detectLeafAdmission({ before: [], after: [] })).toBe(false)
  })
})
