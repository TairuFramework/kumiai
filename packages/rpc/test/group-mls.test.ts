import { describe, expect, test } from 'vitest'

import { createMemoryGroupMLS, memoryEntryID } from './fixtures/memory-group-mls.js'

describe('GroupMLS port', () => {
  test('processCommit advances the epoch and reports it', async () => {
    const mls = createMemoryGroupMLS({ recoverySecret: new Uint8Array(32).fill(1) })
    expect(
      await mls.processCommit({ commit: mls.buildCommit(), context: { senderDID: 'did:key:zA' } }),
    ).toMatchObject({
      advanced: true,
    })
    expect(mls.epoch()).toBe(1)
    expect(mls.lastSender()).toBe('did:key:zA')
  })

  test('a no-op commit does not advance', async () => {
    const mls = createMemoryGroupMLS({ recoverySecret: new Uint8Array(32).fill(1) })
    expect(await mls.processCommit({ commit: new Uint8Array(), context: {} })).toMatchObject({
      advanced: false,
    })
    expect(mls.epoch()).toBe(0)
  })

  test('a commit framed at another epoch is read, and not applied', async () => {
    const mls = createMemoryGroupMLS({ recoverySecret: new Uint8Array(32).fill(1), epoch: 2 })
    const older = createMemoryGroupMLS({ recoverySecret: new Uint8Array(32).fill(1), epoch: 1 })
    expect(await mls.processCommit({ commit: older.buildCommit(), context: {} })).toMatchObject({
      advanced: false,
    })
    expect(mls.epoch()).toBe(2)
    expect(mls.seen()).toBe(1)
  })

  test('a commit says who wrote it, and at what epoch, without being applied', async () => {
    const admin = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      epoch: 4,
      localDID: 'admin',
    })
    const commit = admin.buildCommit()
    const reader = createMemoryGroupMLS({ recoverySecret: new Uint8Array(32).fill(1), epoch: 4 })

    expect(await reader.readCommitHeader(commit)).toEqual({ epoch: 4, committerDID: 'admin' })
    expect(await reader.readCommitHeader(new Uint8Array([0xff, 0xff]))).toBeNull()
    expect(await reader.readCommitHeader(new Uint8Array())).toBeNull()
  })

  test('a member cannot apply the frame that is its own commit', async () => {
    const mls = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      epoch: 1,
      localDID: 'self',
    })
    expect(
      await mls.processCommit({ commit: mls.buildCommit(), context: { senderDID: 'self' } }),
    ).toMatchObject({
      advanced: false,
    })
    expect(mls.epoch()).toBe(1)
  })

  test('a commit from a committer the policy refuses is well-formed, and not applied', async () => {
    const removed = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      epoch: 1,
      localDID: 'mallory',
    })
    const bob = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      epoch: 1,
      localDID: 'bob',
      acceptsCommitter: (did) => did !== 'mallory',
    })
    expect(
      await bob.processCommit({ commit: removed.buildCommit(), context: { senderDID: 'mallory' } }),
    ).toMatchObject({
      advanced: false,
    })
    expect(bob.epoch()).toBe(1)
    expect(bob.seen()).toBe(1)
  })

  test('a commit resolves the bodies it enacts from the frame it rides in', async () => {
    const mls = createMemoryGroupMLS({ recoverySecret: new Uint8Array(32).fill(1), epoch: 1 })
    const admin = createMemoryGroupMLS({ recoverySecret: new Uint8Array(32).fill(1), epoch: 1 })
    const token = 'signed-role-token'
    const commit = admin.buildCommit([token])

    const asked: Array<Array<string>> = []
    const result = await mls.processCommit({
      commit,
      context: {
        resolveLedgerEntries: async (ids) => {
          asked.push(ids)
          return [token]
        },
      },
    })

    expect(result).toMatchObject({ advanced: true })
    expect(asked).toEqual([[memoryEntryID(token)]])
    expect(mls.ledgerIDs()).toEqual([memoryEntryID(token)])
  })

  test('a body that does not hash to the id it was asked for is ignored', async () => {
    const mls = createMemoryGroupMLS({ recoverySecret: new Uint8Array(32).fill(1), epoch: 1 })
    const admin = createMemoryGroupMLS({ recoverySecret: new Uint8Array(32).fill(1), epoch: 1 })
    const commit = admin.buildCommit(['signed-role-token'])

    await expect(
      mls.processCommit({
        commit,
        context: { resolveLedgerEntries: async () => ['a different token'] },
      }),
    ).rejects.toThrow(/missing ledger entries/)
    expect(mls.epoch()).toBe(1)
    expect(mls.ledgerIDs()).toEqual([])
  })

  test('a rejoin builds an external commit, and adopts only when it is accepted', async () => {
    const live = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      localDID: 'live',
      members: ['live', 'stranded'],
    })
    live.adopt(live.buildCommit(['role:live=admin']))
    live.adopt(live.buildCommit())
    const stranded = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      localDID: 'stranded',
    })

    const request = await stranded.createRecoveryRequest({ purpose: 'rejoin', requestID: 'req-1' })
    const sealed = await live.sealGroupInfo(request)
    const pending = await stranded.applyRecovery({ sealed, requestID: 'req-1' })

    expect(pending).not.toBeNull()
    if (pending == null || 'renewalRequired' in pending)
      throw new Error('Expected pending recovery')
    expect(stranded.epoch()).toBe(0)
    expect(await stranded.readCommitHeader(pending?.commit as Uint8Array)).toEqual({
      epoch: 2,
      external: true,
    })
    expect(await live.readCommitHeader(pending?.commit as Uint8Array)).toEqual({
      epoch: 2,
      committerDID: 'stranded',
      external: true,
    })

    await pending?.onAccepted()
    expect(stranded.epoch()).toBe(3)
    expect(stranded.ledgerIDs()).toEqual([])
    expect(await stranded.isLedgerComplete()).toBe(false)

    await stranded.bootstrapLedger(await live.getLedger())
    expect(await stranded.isLedgerComplete()).toBe(true)
    expect(stranded.fold().get('role:live')).toBe('admin')
  })

  test('a bootstrapped ledger with an entry withheld is refused, and folds nothing', async () => {
    const live = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      localDID: 'live',
      members: ['live', 'stranded'],
    })
    live.adopt(live.buildCommit(['role:mallory=admin']))
    live.adopt(live.buildCommit(['role:mallory=member']))
    const stranded = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      localDID: 'stranded',
    })
    const request = await stranded.createRecoveryRequest({ purpose: 'rejoin', requestID: 'req-1' })
    const pending = await stranded.applyRecovery({
      sealed: await live.sealGroupInfo(request),
      requestID: 'req-1',
    })
    if (pending == null || 'renewalRequired' in pending)
      throw new Error('Expected pending recovery')
    await pending.onAccepted()

    const honest = await live.getLedger()
    await expect(stranded.bootstrapLedger([honest[0] as string])).rejects.toThrow(
      /does not fold to the head/,
    )
    expect(stranded.ledgerIDs()).toEqual([])
    expect(stranded.fold().get('role:mallory')).toBeUndefined()

    await stranded.bootstrapLedger(honest)
    expect(stranded.fold().get('role:mallory')).toBe('member')
  })

  test('a reply sealed for another member, or another request, does not open', async () => {
    const live = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      localDID: 'live',
      members: ['live', 'stranded', 'eve'],
    })
    live.adopt(live.buildCommit())
    const eve = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      localDID: 'eve',
    })
    const stranded = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      localDID: 'stranded',
    })
    const sealed = await live.sealGroupInfo(
      await stranded.createRecoveryRequest({ purpose: 'rejoin', requestID: 'req-1' }),
    )

    await eve.createRecoveryRequest({ purpose: 'rejoin', requestID: 'req-1' })
    expect(await eve.applyRecovery({ sealed, requestID: 'req-1' })).toBeNull()
    await stranded.createRecoveryRequest({ purpose: 'rejoin', requestID: 'req-2' })
    expect(await stranded.applyRecovery({ sealed, requestID: 'req-2' })).toBeNull()
  })

  test('a sealed ledger answers one question, and the key survives a reply that is dropped', async () => {
    const live = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      localDID: 'live',
      members: ['live', 'stranded'],
    })
    live.adopt(live.buildCommit(['role:live=admin']))
    const stranded = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      localDID: 'stranded',
    })

    const request = await stranded.createRecoveryRequest({ purpose: 'rejoin', requestID: 'req-1' })
    const sealedGroupInfo = await live.sealGroupInfo(request)
    const sealedLedger = await live.sealLedger(request)
    expect(
      await stranded.openSealedLedger({ sealed: sealedGroupInfo, requestID: 'req-1' }),
    ).toBeNull()
    expect(await stranded.applyRecovery({ sealed: sealedLedger, requestID: 'req-1' })).toBeNull()

    expect(await stranded.openSealedLedger({ sealed: sealedLedger, requestID: 'req-1' })).toEqual([
      'role:live=admin',
    ])
  })

  test('a member with no leaf in the responder tree is refused the ledger, as well as the group', async () => {
    const live = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      localDID: 'live',
      members: ['live'],
    })
    live.adopt(live.buildCommit(['role:live=admin']))
    const mallory = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      localDID: 'mallory',
    })
    await expect(
      live.sealLedger(
        await mallory.createRecoveryRequest({ purpose: 'ledger', requestID: 'req-1' }),
      ),
    ).rejects.toThrow(/no leaf/)
  })

  test('a member with no leaf in the responder tree is refused', async () => {
    const live = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      localDID: 'live',
      members: ['live'],
    })
    const removed = createMemoryGroupMLS({
      recoverySecret: new Uint8Array(32).fill(1),
      localDID: 'mallory',
    })
    await expect(
      live.sealGroupInfo(
        await removed.createRecoveryRequest({ purpose: 'rejoin', requestID: 'req-1' }),
      ),
    ).rejects.toThrow(/no leaf/)
  })

  test('exportRecoverySecret is stable and epoch-independent', async () => {
    const secret = new Uint8Array(32).fill(7)
    const mls = createMemoryGroupMLS({ recoverySecret: secret })
    const before = await mls.exportRecoverySecret()
    await mls.processCommit({ commit: mls.buildCommit(), context: {} })
    const after = await mls.exportRecoverySecret()
    expect(Array.from(after)).toEqual(Array.from(before))
    expect(Array.from(after)).toEqual(Array.from(secret))
  })
})
