import {
  decodeHubStatement,
  deriveChainID,
  digestSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import {
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  readHubControllerHistory,
  readMessageEpoch,
  removeLapsedLeaves,
  renewLeaf,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import { createGroupPeer, type SignedRotation } from '@kumiai/rpc'
import { createMemoryAppOutbox } from '@kumiai/rpc-conformance'
import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { expect, test, vi } from 'vitest'

import {
  type CommitBuild,
  createGroupCrypto,
  createGroupMLS,
  createLedgerEntrySlot,
  guardedReplace,
  type LapseRemovalCommitResult,
  publishLapseRemoval,
  publishLeafRenewal,
  type RenewalCommitResult,
  readHubEpochKey,
  simpleHandleAccess,
} from '../src/index.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { agent, managementFixture, timedBinding } from './fixtures/controller.js'
import { fixtureChain } from './fixtures/controller-head.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'

async function fixture({ lapsed, hub = false }: { lapsed?: boolean; hub?: boolean } = {}) {
  const time = Math.floor(Date.now() / 1000) - 160
  const identity = await agent(41)
  const target = await agent(51)
  const binding = await timedBinding({ identity, iat: time + 100, exp: time + 200 })
  let handle = (
    await createGroup(
      fixtureOptions({
        identity,
        now: () => (time + 100) * 1000,
        groupID: 'lifecycle-publishers',
        ...(hub
          ? {
              hub: {
                genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey,
                initialControllerKey: hubKeyPairFromSeed(new Uint8Array(32).fill(8)).publicKey,
              },
            }
          : {}),
        controller: binding,
        controllerLog: { chain: fixtureChain(binding.head), events: [] },
      }),
    )
  ).group
  if (lapsed) {
    const bundle = await createKeyPackageBundle(
      fixtureOptions({
        identity: target,
        now: () => (time + 100) * 1000,
        controller: await timedBinding({ identity: target, iat: time + 90, exp: time + 110 }),
      }),
    )
    const { invite } = await createInvite({ group: handle, identity, recipientDID: target.id })
    handle = (
      await commitInvite({
        identity: identity,
        now: () => (time + 100) * 1000,
        group: handle,
        invite,
        keyPackage: bundle.publicPackage,
      })
    ).newGroup
    handle = (
      await renewLeaf(
        fixtureOptions({
          identity: identity,
          group: handle,
          now: () => (time + 150) * 1000,
          binding: await timedBinding({ identity, iat: time + 150, exp: time + 250 }),
        }),
      )
    ).newGroup
  }
  const access = simpleHandleAccess({
    handle: () => handle,
    adopt: (next) => {
      handle = next
    },
  })
  const replace = vi.spyOn(access, 'replace')
  const input = fixtureOptions({
    identity,
    now: () => (time + 160) * 1000,
    binding: await timedBinding({ identity, iat: time + 160, exp: time + 260 }),
  })
  const advance = async () => {
    const token = await signLedgerEntry({
      identity,
      entry: {
        type: 'test.value',
        groupID: handle.groupID,
        subject: identity.id,
        value: 'advance',
      },
    })
    await guardedReplace({
      access,
      next: (await commitLedgerEntries({ identity: identity, group: handle, tokens: [token] }))
        .newGroup,
    })
  }
  return { access, replace, input, target, advance, identity, time }
}

const journal = new Uint8Array([7, 3])

test('renewal forwards pending fields and fresh capability tokens, adopting only on acceptance', async () => {
  const f = await fixture()
  const before = await f.access.read((group) => group)
  let result: RenewalCommitResult | undefined
  const commit = vi.fn(async (build: CommitBuild) => {
    const pending = await build()
    if (result == null) throw new Error('Missing renewal result')
    expect(pending.commit).toBe(result.commitMessage)
    expect(pending.tokens).toBe(result.carriedTokens)
    expect(pending.tokens.length).toBeGreaterThan(0)
    expect(pending.tokens).toEqual(f.input.capabilityTokens)
    expect(pending.bodies).toBe(result.bodies)
    expect(pending.bodies).toEqual(
      result.newGroup.ledgerTokens.filter((token) => !before.ledgerTokens.includes(token)),
    )
    expect(pending.kind).toBe('renew')
    expect(pending.journal).toBe(journal)
    expect(f.access.epoch()).toBe(Number(before.epoch))
    expect(f.replace).not.toHaveBeenCalled()
    await pending.onAccepted()
  })
  const epoch = await publishLeafRenewal({
    access: f.access,
    input: f.input,
    commit,
    options: {
      serializeJournal: ({ result: built }) => {
        result = built
        return journal
      },
    },
  })
  expect(commit).toHaveBeenCalledTimes(1)
  expect(epoch).toBe(Number(before.epoch + 1n))
  expect(f.access.epoch()).toBe(epoch)
})

test('a published renewal is journalled as renew', async () => {
  const f = await fixture()
  const kinds: Array<string> = []
  await publishLeafRenewal({
    access: f.access,
    input: f.input,
    commit: async (build: CommitBuild) => {
      const pending = await build()
      kinds.push(pending.kind)
      await pending.onAccepted()
    },
    options: { serializeJournal: () => journal },
  })
  expect(kinds).toEqual(['renew'])
})

test('renewal diffs new ledger bodies from an updated controller log', async () => {
  const management = await managementFixture('root')
  let handle = (
    await createGroup(
      fixtureOptions({
        identity: management.alice,
        now: Date.now,
        groupID: 'renewal-bodies',
        controller: management.creatorBinding,
        controllerLog: management.log,
      }),
    )
  ).group
  const before = handle
  const access = simpleHandleAccess({
    handle: () => handle,
    adopt: (next) => {
      handle = next
    },
  })
  await publishLeafRenewal({
    access,
    input: fixtureOptions({
      identity: management.alice,
      now: Date.now,
      binding: await timedBinding({
        identity: management.alice,
        iat: Math.floor(Date.now() / 1000) - 10,
        exp: Math.floor(Date.now() / 1000) + 1000,
      }),
      controllerLog: await management.nextLog('log'),
    }),
    commit: async (build: CommitBuild) => {
      const pending = await build()
      expect(pending.bodies.length).toBeGreaterThan(0)
      expect(pending.bodies.every((token) => !before.ledgerTokens.includes(token))).toBe(true)
      await pending.onAccepted()
      expect(pending.bodies).toEqual(
        handle.ledgerTokens.filter((token) => !before.ledgerTokens.includes(token)),
      )
    },
    options: { serializeJournal: () => journal },
  })
})

test('renewal rebuilds from an advanced handle without adopting the discarded attempt', async () => {
  const f = await fixture()
  const before = f.access.epoch()
  const results: Array<RenewalCommitResult> = []
  const journals: Array<Uint8Array> = []
  const adopt = vi.fn(async ({ result }: { result: RenewalCommitResult; journal: Uint8Array }) => {
    await guardedReplace({ access: f.access, next: result.newGroup })
  })
  await expect(
    publishLeafRenewal({
      access: f.access,
      input: f.input,
      commit: async (build: CommitBuild) => {
        const discarded = await build()
        await f.advance()
        const current = await f.access.read((group) => group)
        const accepted = await build()
        expect(readMessageEpoch(discarded.commit)).toBe(BigInt(before))
        expect(readMessageEpoch(accepted.commit)).toBe(current.epoch)
        expect(discarded.journal).toEqual(new Uint8Array([1]))
        expect(accepted.journal).toEqual(new Uint8Array([2]))
        expect(accepted.journal).toBe(journals[1])
        expect(results[1]?.bodies).toEqual(
          results[1]?.newGroup.ledgerTokens.filter(
            (token) => !current.ledgerTokens.includes(token),
          ),
        )
        expect(f.access.epoch()).toBe(before + 1)
        await accepted.onAccepted()
      },
      options: {
        serializeJournal: ({ result }) => {
          results.push(result)
          const bytes = new Uint8Array([results.length])
          journals.push(bytes)
          return bytes
        },
        adopt,
      },
    }),
  ).resolves.toBe(before + 2)
  expect(results).toHaveLength(2)
  expect(adopt).toHaveBeenCalledTimes(1)
  expect(adopt.mock.calls[0]?.[0].result).toBe(results[1])
  expect(adopt.mock.calls[0]?.[0].journal).toBe(journals[1])
})

for (const kind of ['renewal', 'lapse'] as const) {
  test(`${kind} reports a built commit without acceptance`, async () => {
    const f = await fixture({ lapsed: kind === 'lapse' })
    const before = await f.access.read((group) => serializeGroupState(group))
    const params = {
      identity: f.identity,
      access: f.access,
      commit: async (build: CommitBuild) => {
        await build()
      },
      options: { serializeJournal: () => journal },
    }
    const work =
      kind === 'renewal'
        ? publishLeafRenewal({ ...params, input: f.input })
        : publishLapseRemoval(params)
    await expect(work).rejects.toThrow(
      kind === 'renewal' ? 'Leaf renewal was not adopted' : 'Lapse removal was not adopted',
    )
    expect(f.replace).not.toHaveBeenCalled()
    expect(await f.access.read((group) => serializeGroupState(group))).toEqual(before)
  })

  test(`${kind} aborts serialization before adoption`, async () => {
    const f = await fixture({ lapsed: kind === 'lapse' })
    const fault = new Error('serialization failed')
    const params = {
      identity: f.identity,
      access: f.access,
      commit: async (build: CommitBuild) => {
        await (await build()).onAccepted()
      },
      options: {
        serializeJournal: () => {
          throw fault
        },
      },
    }
    const work =
      kind === 'renewal'
        ? publishLeafRenewal({ ...params, input: f.input })
        : publishLapseRemoval(params)
    await expect(work).rejects.toBe(fault)
    expect(f.replace).not.toHaveBeenCalled()
  })

  test(`${kind} uses the host adoption override as a full replacement`, async () => {
    const f = await fixture({ lapsed: kind === 'lapse' })
    const before = f.access.epoch()
    let adopted: GroupHandle | undefined
    const adopt = vi.fn(
      async ({
        result,
        journal: bytes,
      }: {
        result: RenewalCommitResult | LapseRemovalCommitResult
        journal: Uint8Array
      }) => {
        expect(bytes).toBe(journal)
        adopted = result.newGroup
      },
    )
    const params = {
      identity: f.identity,
      access: f.access,
      commit: async (build: CommitBuild) => {
        await (await build()).onAccepted()
      },
      options: { serializeJournal: () => journal, adopt },
    }
    const result = await (kind === 'renewal'
      ? publishLeafRenewal({ ...params, input: f.input })
      : publishLapseRemoval(params))
    expect(result).toEqual(kind === 'renewal' ? before + 1 : [f.target.id])
    expect(adopted?.epoch).toBe(BigInt(before + 1))
    expect(adopt).toHaveBeenCalledTimes(1)
    expect(f.replace).not.toHaveBeenCalled()
    expect(f.access.epoch()).toBe(before)
  })

  test(`${kind} propagates adoption rejection without a result`, async () => {
    const f = await fixture({ lapsed: kind === 'lapse' })
    const fault = new Error('adoption failed')
    const params = {
      identity: f.identity,
      access: f.access,
      commit: async (build: CommitBuild) => {
        await (await build()).onAccepted()
      },
      options: {
        serializeJournal: () => journal,
        adopt: async () => {
          throw fault
        },
      },
    }
    await expect(
      kind === 'renewal'
        ? publishLeafRenewal({ ...params, input: f.input })
        : publishLapseRemoval(params),
    ).rejects.toBe(fault)
    expect(f.replace).not.toHaveBeenCalled()
  })

  test(`${kind} requires successful adoption even when the commit handles its rejection`, async () => {
    const f = await fixture({ lapsed: kind === 'lapse' })
    const fault = new Error('adoption failed')
    const params = {
      identity: f.identity,
      access: f.access,
      commit: async (build: CommitBuild) => {
        await expect((await build()).onAccepted()).rejects.toBe(fault)
      },
      options: {
        serializeJournal: () => journal,
        adopt: async () => {
          throw fault
        },
      },
    }
    await expect(
      kind === 'renewal'
        ? publishLeafRenewal({ ...params, input: f.input })
        : publishLapseRemoval(params),
    ).rejects.toThrow(
      kind === 'renewal' ? 'Leaf renewal was not adopted' : 'Lapse removal was not adopted',
    )
  })
}

test('lapse preflight skips the commit when no leaves have lapsed', async () => {
  const f = await fixture()
  const commit = vi.fn()
  await expect(
    publishLapseRemoval({
      identity: f.identity,
      access: f.access,
      commit,
      options: { serializeJournal: () => journal },
    }),
  ).resolves.toEqual([])
  expect(commit).not.toHaveBeenCalled()
})

test('lapse returns no work when removal disappears after preflight', async () => {
  const f = await fixture({ lapsed: true })
  const commit = vi.fn(async (build: CommitBuild) => {
    const built = await f.access.read((group) =>
      removeLapsedLeaves({ group, identity: f.identity }),
    )
    if (built.result == null) throw new Error('Missing removal')
    await guardedReplace({ access: f.access, next: built.result.newGroup })
    await build()
  })
  const serializeJournal = vi.fn(() => journal)
  await expect(
    publishLapseRemoval({
      identity: f.identity,
      access: f.access,
      commit,
      options: { serializeJournal },
    }),
  ).resolves.toEqual([])
  expect(commit).toHaveBeenCalledTimes(1)
  expect(serializeJournal).not.toHaveBeenCalled()
})

test('lapse retries preparation and supplies the pre-removal handle before serialization', async () => {
  const f = await fixture({ lapsed: true })
  const initial = await f.access.read((group) => group)
  const events: Array<string> = []
  const groups: Array<GroupHandle> = []
  const results: Array<LapseRemovalCommitResult> = []
  const journals: Array<Uint8Array> = []
  const adopt = vi.fn(
    async ({ result }: { result: LapseRemovalCommitResult; journal: Uint8Array }) => {
      await guardedReplace({ access: f.access, next: result.newGroup })
    },
  )
  const removed = await publishLapseRemoval({
    identity: f.identity,
    access: f.access,
    beforeBuild: async () => {
      events.push('build')
      expect(await f.access.read((group) => group.listMembers())).toHaveLength(2)
    },
    beforeJournal: async ({ group, result }) => {
      events.push('prepare')
      expect(group).not.toBe(result.newGroup)
      expect(group.listMembers()).toHaveLength(2)
      expect(result.newGroup.listMembers()).toHaveLength(1)
      expect(group.findMemberLeafIndex(f.target.id)).toBeDefined()
      groups.push(group)
    },
    commit: async (build: CommitBuild) => {
      expect(f.access.epoch()).toBe(Number(initial.epoch))
      const discarded = await build()
      await f.advance()
      const accepted = await build()
      const result = results[1]
      if (result == null) throw new Error('Missing removal result')
      expect(readMessageEpoch(discarded.commit)).toBe(initial.epoch)
      expect(readMessageEpoch(accepted.commit)).toBe(initial.epoch + 1n)
      expect(accepted.commit).toBe(result.commitMessage)
      expect(accepted.tokens).toBe(result.carriedTokens)
      expect(accepted.bodies).toBe(result.bodies)
      expect(accepted.kind).toBe('remove')
      expect(discarded.journal).toEqual(new Uint8Array([1]))
      expect(accepted.journal).toEqual(new Uint8Array([2]))
      expect(accepted.journal).toBe(journals[1])
      expect(f.access.epoch()).toBe(Number(initial.epoch + 1n))
      await accepted.onAccepted()
    },
    options: {
      serializeJournal: ({ result }) => {
        events.push('serialize')
        const group = groups.at(-1)
        if (group == null) throw new Error('Missing pre-removal group')
        expect(result.bodies).toEqual(
          result.newGroup.ledgerTokens.filter((token) => !group.ledgerTokens.includes(token)),
        )
        expect(result.removedDIDs).toEqual([f.target.id])
        results.push(result)
        const bytes = new Uint8Array([results.length])
        journals.push(bytes)
        return bytes
      },
      adopt,
    },
  })
  expect(removed).toBe(results[1]?.removedDIDs)
  expect(results).toHaveLength(2)
  expect(adopt).toHaveBeenCalledTimes(1)
  expect(adopt.mock.calls[0]?.[0].result).toBe(results[1])
  expect(adopt.mock.calls[0]?.[0].journal).toBe(journals[1])
  expect(events).toEqual(['build', 'prepare', 'serialize', 'build', 'prepare', 'serialize'])
  expect(groups[0]).toBe(initial)
  expect(groups[1]).not.toBe(initial)
  expect(f.access.epoch()).toBe(Number(initial.epoch + 2n))
  expect(await f.access.read((group) => group.findMemberLeafIndex(f.target.id))).toBeUndefined()
  await expect(
    publishLapseRemoval({
      identity: f.identity,
      access: f.access,
      commit: async () => {
        throw new Error('Unexpected commit')
      },
      options: { serializeJournal: () => journal },
    }),
  ).resolves.toEqual([])
})

for (const hook of ['beforeBuild', 'beforeJournal'] as const) {
  test(`lapse propagates ${hook} rejection before adoption`, async () => {
    const f = await fixture({ lapsed: true })
    const fault = new Error('preparation failed')
    const serializeJournal = vi.fn(() => journal)
    await expect(
      publishLapseRemoval({
        identity: f.identity,
        access: f.access,
        [hook]: async () => {
          throw fault
        },
        commit: async (build: CommitBuild) => {
          await (await build()).onAccepted()
        },
        options: { serializeJournal },
      }),
    ).rejects.toBe(fault)
    expect(serializeJournal).not.toHaveBeenCalled()
    expect(f.replace).not.toHaveBeenCalled()
  })
}

for (const kind of ['renewal', 'lapse'] as const) {
  test(`${kind} publishes through the commit lane and clears its accepted journal`, async () => {
    const f = await fixture({ lapsed: kind === 'lapse' })
    const before = f.access.epoch()
    const hub = new FakeHub()
    const commitJournal = createMemoryCommitJournal()
    const peer = createGroupPeer({
      logSource: 'loopback:test',
      hub,
      crypto: createGroupCrypto({ access: f.access }),
      mls: createGroupMLS({
        identity: f.identity,
        access: f.access,
        entrySlot: createLedgerEntrySlot(),
      }),
      recoveryJournal: createMemoryRecoveryJournal(),
      journal: commitJournal,
      anchorStore: createMemoryAnchorStore(),
      appCursorStore: createMemoryAppCursorStore(),
      appOutbox: createMemoryAppOutbox(),
      appOutboxLimit: 128,
      localDID: f.identity.id,
      protocols: {},
      handlers: {},
      adoptJournalled: async () => {},
    })
    try {
      const params = {
        identity: f.identity,
        access: f.access,
        commit: async (build: CommitBuild) => {
          await peer.commit({ build })
        },
        options: { serializeJournal: () => journal },
      }
      const result = await (kind === 'renewal'
        ? publishLeafRenewal({ ...params, input: f.input })
        : publishLapseRemoval(params))
      expect(result).toEqual(kind === 'renewal' ? before + 1 : [f.target.id])
      expect(f.access.epoch()).toBe(before + 1)
      expect(f.replace).toHaveBeenCalledTimes(1)
      expect(commitJournal.puts()).toBe(1)
      expect(await commitJournal.get()).toBeNull()
      expect(hub.published.length).toBeGreaterThan(0)
    } finally {
      await peer.dispose()
    }
  })
}

for (const kind of ['renewal', 'lapse removal'] as const) {
  test(`${kind} signs a rotation to the adopted epoch key`, async () => {
    const f = await fixture({ lapsed: kind === 'lapse removal', hub: true })
    const before = await f.access.read(readHubEpochKey)
    let rotation: SignedRotation | undefined
    const commit = async (build: CommitBuild) => {
      const pending = await build()
      if (pending.signRotation == null) throw new Error('Missing signRotation')
      rotation = await pending.signRotation({
        chainID: deriveChainID(hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey),
        committerDID: f.identity.id,
        commitTopic: 'LiTQjqTW12dPAFIn-qCKZmdtAsWTVu4hKI6VeJ5-W6c',
        expectedHead: null,
        publishID: 'p-1',
      })
      expect(
        verifyHubStatement({
          signed: rotation.signed,
          publicKey: before.publicKey,
          kind: 'rotation',
        }),
      ).toBeDefined()
      await pending.onAccepted()
    }
    const params = {
      identity: f.identity,
      access: f.access,
      commit,
      options: { serializeJournal: () => journal },
    }
    if (kind === 'renewal') await publishLeafRenewal({ ...params, input: f.input })
    else await publishLapseRemoval(params)
    if (rotation == null) throw new Error('Missing rotation')
    const adopted = await f.access.read(readHubEpochKey)
    expect(adopted.publicKey).toEqual(rotation.childKey)
    expect(adopted.epoch).toBe(rotation.epoch)
  })
}

test('lapse removal rebuilds its handover and removal when another leaf expires', async () => {
  const f = await fixture({ lapsed: true, hub: true })
  const additional = await agent(61)
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      identity: additional,
      now: () => (f.time + 150) * 1000,
      controller: await timedBinding({
        identity: additional,
        iat: f.time + 150,
        exp: f.time + 170,
      }),
    }),
  )
  const group = await f.access.read((group) => group)
  const { invite } = await createInvite({
    group,
    identity: f.identity,
    recipientDID: additional.id,
  })
  await guardedReplace({
    access: f.access,
    next: (
      await commitInvite({
        identity: f.identity,
        now: () => (f.time + 150) * 1000,
        group,
        invite,
        keyPackage: bundle.publicPackage,
      })
    ).newGroup,
  })
  const controller = hubKeyPairFromSeed(new Uint8Array(32).fill(8))
  const next = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
  const chainID = deriveChainID(hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey)
  const preparations: Array<{ epoch: bigint; removedDIDs: Array<string> }> = []
  const results: Array<LapseRemovalCommitResult> = []
  const removed = await publishLapseRemoval({
    identity: f.identity,
    access: f.access,
    prepareHandover: async ({ group, removedDIDs }) => {
      expect(group.findMemberLeafIndex(f.target.id)).toBeDefined()
      preparations.push({ epoch: group.epoch, removedDIDs: [...removedDIDs] })
      return signHubStatement({
        secretKey: controller.secretKey,
        statement: {
          kind: 'controllerHandover',
          chainID,
          epoch: Number(group.epoch),
          controllerKey: next.publicKey,
          index: 1,
        },
      })
    },
    commit: async (build) => {
      const first = await build()
      first.onDiscarded()
      await guardedReplace({
        access: f.access,
        next: (
          await renewLeaf(
            fixtureOptions({
              identity: f.identity,
              group: await f.access.read((group) => group),
              now: () => (f.time + 180) * 1000,
              binding: await timedBinding({
                identity: f.identity,
                iat: f.time + 180,
                exp: f.time + 280,
              }),
            }),
          )
        ).newGroup,
      })
      const pending = await build()
      if (pending.signRotation == null) throw new Error('Missing signer')
      const rotation = await pending.signRotation({
        chainID,
        committerDID: f.identity.id,
        commitTopic: 'LiTQjqTW12dPAFIn-qCKZmdtAsWTVu4hKI6VeJ5-W6c',
        expectedHead: null,
        publishID: 'lapse-handover',
      })
      expect(rotation.handover).not.toBeNull()
      if (rotation.handover == null) throw new Error('Missing handover')
      expect(decodeHubStatement(rotation.signed.statement)).toMatchObject({
        handover: digestSignedHubStatement(rotation.handover),
      })
      await pending.onAccepted()
    },
    options: {
      serializeJournal: ({ result }) => {
        results.push(result)
        return journal
      },
    },
  })
  expect(preparations).toEqual([
    { epoch: group.epoch + 1n, removedDIDs: [f.target.id] },
    { epoch: group.epoch + 2n, removedDIDs: [f.target.id, additional.id] },
  ])
  expect(results.map(({ removedDIDs }) => removedDIDs)).toEqual([
    [f.target.id],
    [f.target.id, additional.id],
  ])
  expect(results[0]?.newGroup.findMemberLeafIndex(additional.id)).toBeDefined()
  expect(removed).toEqual([f.target.id, additional.id])
  expect(await f.access.read((group) => group.findMemberLeafIndex(f.target.id))).toBeUndefined()
  expect(await f.access.read((group) => group.findMemberLeafIndex(additional.id))).toBeUndefined()
  expect(await f.access.read(readHubControllerHistory)).toEqual([
    controller.publicKey,
    next.publicKey,
  ])
})

test('lapse removal refuses a changed removal set before journalling and rebuilds', async () => {
  const f = await fixture({ lapsed: true, hub: true })
  const additional = await agent(61)
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      identity: additional,
      now: () => (f.time + 150) * 1000,
      controller: await timedBinding({
        identity: additional,
        iat: f.time + 150,
        exp: f.time + 170,
      }),
    }),
  )
  const group = await f.access.read((group) => group)
  const { invite } = await createInvite({
    group,
    identity: f.identity,
    recipientDID: additional.id,
  })
  await guardedReplace({
    access: f.access,
    next: (
      await commitInvite({
        identity: f.identity,
        now: () => (f.time + 150) * 1000,
        group,
        invite,
        keyPackage: bundle.publicPackage,
      })
    ).newGroup,
  })
  const controller = hubKeyPairFromSeed(new Uint8Array(32).fill(8))
  const next = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
  const chainID = deriveChainID(hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey)
  const preparations: Array<{ epoch: bigint; removedDIDs: Array<string> }> = []
  const results: Array<LapseRemovalCommitResult> = []
  const removed = await publishLapseRemoval({
    identity: f.identity,
    access: f.access,
    prepareHandover: async ({ group, removedDIDs }) => {
      expect(group.findMemberLeafIndex(f.target.id)).toBeDefined()
      preparations.push({ epoch: group.epoch, removedDIDs: [...removedDIDs] })
      if (preparations.length === 1) {
        const controllerID = group.anchor.controller
        if (controllerID == null) throw new Error('Missing controller')
        await group.applyLedgerEntries([
          await signLedgerEntry({
            identity: f.identity,
            entry: {
              type: 'kumiai.device',
              groupID: group.groupID,
              subject: controllerID,
              value: { op: 'clock', time: f.time + 180 },
            },
          }),
        ])
      }
      return signHubStatement({
        secretKey: controller.secretKey,
        statement: {
          kind: 'controllerHandover',
          chainID,
          epoch: Number(group.epoch),
          controllerKey: next.publicKey,
          index: 1,
        },
      })
    },
    commit: async (build) => {
      await expect(build()).rejects.toMatchObject({ name: 'HeadMismatchError' })
      expect(results).toEqual([])
      await (await build()).onAccepted()
    },
    options: {
      serializeJournal: ({ result }) => {
        results.push(result)
        return journal
      },
    },
  })
  expect(preparations).toEqual([
    { epoch: group.epoch + 1n, removedDIDs: [f.target.id] },
    { epoch: group.epoch + 1n, removedDIDs: [f.target.id, additional.id] },
  ])
  expect(results.map(({ removedDIDs }) => removedDIDs)).toEqual([[f.target.id, additional.id]])
  expect(removed).toEqual([f.target.id, additional.id])
  expect(await f.access.read((group) => group.findMemberLeafIndex(f.target.id))).toBeUndefined()
  expect(await f.access.read((group) => group.findMemberLeafIndex(additional.id))).toBeUndefined()
  expect(await f.access.read(readHubControllerHistory)).toEqual([
    controller.publicKey,
    next.publicKey,
  ])
})
