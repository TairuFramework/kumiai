import { randomIdentity } from '@kokuin/token'
import {
  type CommitLedgerEntriesResult,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  type Invite,
  ledgerEntryDigest,
  processWelcome,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import { createRegistryHandleAccess } from '@kumiai/mls-rpc'
import { createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import { createGroupPeer, type GroupMLS, type PendingCommit } from '@kumiai/rpc'
import { createMemoryAppOutbox } from '@kumiai/rpc-conformance'
import { expect, test, vi } from 'vitest'

import {
  buildInviteCommit,
  buildLedgerCommit,
  buildRemoveCommit,
  createGroupCrypto,
  createGroupMLS,
  createLedgerEntrySlot,
  guardedReplace,
  type InviteCommitResult,
  type PendingCommitOptions,
  retainsKnownEffects,
  simpleHandleAccess,
} from '../src/index.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { fixtureOptions, fixtureToken } from './fixtures/capability-tokens.js'
import { agent, timedBinding } from './fixtures/controller.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { createRegistryMember } from './fixtures/registry-world.js'

const createRealGroup = createRealGroupFactory(createLedgerEntrySlot)

async function fixture() {
  const real = await createRealGroup(1, 'commit-builders')
  const author = real.committer
  const access = simpleHandleAccess({
    handle: () => author.handle,
    adopt: (next) => {
      author.handle = next
    },
  })
  const replace = vi.spyOn(access, 'replace')
  const secret = new Uint8Array(32).fill(0x73)
  const mls = createGroupMLS({
    access,
    identity: author.identity,
    entrySlot: author.slot,
    recoverySecret: async () => secret,
  })
  const token = await signLedgerEntry({
    identity: author.identity,
    entry: {
      type: 'test.value',
      groupID: author.handle.groupID,
      subject: author.identity.id,
      value: 'updated',
    },
  })
  real.bodies.set(ledgerEntryDigest(token), token)
  const recipient = randomIdentity()
  const bundle = await createKeyPackageBundle({ now: Date.now, identity: recipient })
  const target = real.members[0]
  if (target == null) throw new Error('Missing target')
  const prepareInvite = async (group: GroupHandle) => {
    return await createInvite({
      group,
      identity: author.identity,
      recipientDID: recipient.id,
      permission: 'member',
    })
  }
  return { real, author, access, replace, mls, token, recipient, bundle, target, prepareInvite }
}

for (const kind of ['ledger', 'invite', 'remove'] as const) {
  test(`${kind} forwards exact pending fields and only adopts on acceptance`, async () => {
    const f = await fixture()
    const before = f.author.handle
    const journal = new Uint8Array([7, 8, 9])
    const entries = [f.token]
    let expectedBodies = entries
    let result: CommitLedgerEntriesResult | undefined
    const serializeJournal = vi.fn(({ result: built }: { result: CommitLedgerEntriesResult }) => {
      expect(f.author.handle).toBe(before)
      expect(f.replace).not.toHaveBeenCalled()
      result = built
      return journal
    })
    const prepareRemove = vi.fn(
      async ({ group, leafIndex }: { group: GroupHandle; leafIndex: number }) => {
        expect(group).toBe(before)
        expect(leafIndex).toBe(group.findMemberLeafIndex(f.target.identity.id))
        return { ledgerEntries: entries, options: { serializeJournal } }
      },
    )
    const build =
      kind === 'ledger'
        ? buildLedgerCommit({ mls: f.mls, tokens: entries, options: { serializeJournal } })
        : kind === 'invite'
          ? buildInviteCommit({
              mls: f.mls,
              now: Date.now,
              prepare: async ({ group }) => {
                const { invite } = await f.prepareInvite(group)
                expectedBodies = invite.ledgerEntries.filter(
                  (token) => !group.ledgerTokens.includes(token),
                )
                return { invite, keyPackage: f.bundle.publicPackage, options: { serializeJournal } }
              },
            })
          : buildRemoveCommit({
              mls: f.mls,
              memberDID: f.target.identity.id,
              prepare: prepareRemove,
            })
    expect(serializeJournal).not.toHaveBeenCalled()
    const pending = await build()
    if (result == null) throw new Error('Missing result')
    expect(pending.kind).toBe(kind)
    expect(pending.commit).toBe(result.commitMessage)
    expect(pending.bodies).toEqual(expectedBodies)
    expect(pending.tokens).toBe(result.carriedTokens)
    expect(pending.journal).toBe(journal)
    expect(result.epoch).toBe(before.epoch + 1n)
    expect(f.author.handle).toBe(before)
    expect(f.replace).not.toHaveBeenCalled()
    await pending.onAccepted()
    expect(f.replace).toHaveBeenCalledOnce()
    expect(f.author.handle).toBe(result.newGroup)
    expect(f.access.epoch()).toBe(Number(before.epoch + 1n))
    if (kind === 'remove') {
      expect(prepareRemove).toHaveBeenCalledOnce()
      expect(f.author.handle.findMemberLeafIndex(f.target.identity.id)).toBeUndefined()
    }
  })

  test.each(['serialize', 'adopt'] as const)(
    `${kind} propagates %s failure without adoption`,
    async (stage) => {
      const f = await fixture()
      const before = f.author.handle
      const fault = new Error('callback failed')
      let fail = true
      const journal = new Uint8Array([1, 2])
      const adopt = vi.fn(
        async ({
          result,
          journal: bytes,
        }: {
          result: CommitLedgerEntriesResult
          journal: Uint8Array
        }) => {
          expect(bytes).toBe(journal)
          expect(f.replace).not.toHaveBeenCalled()
          if (fail) throw fault
          await guardedReplace({ access: f.access, next: result.newGroup })
        },
      )
      const options: PendingCommitOptions<CommitLedgerEntriesResult> = {
        serializeJournal: () => {
          if (stage === 'serialize') throw fault
          return journal
        },
        adopt,
      }
      const build =
        kind === 'ledger'
          ? buildLedgerCommit({ mls: f.mls, tokens: [f.token], options })
          : kind === 'invite'
            ? buildInviteCommit({
                mls: f.mls,
                now: Date.now,
                prepare: async ({ group }) => ({
                  ...(await f.prepareInvite(group)),
                  keyPackage: f.bundle.publicPackage,
                  options,
                }),
              })
            : buildRemoveCommit({
                mls: f.mls,
                memberDID: f.target.identity.id,
                prepare: async () => ({ ledgerEntries: [f.token], options }),
              })
      if (stage === 'serialize') {
        await expect(build()).rejects.toBe(fault)
        expect(adopt).not.toHaveBeenCalled()
      } else {
        const pending = await build()
        await expect(pending.onAccepted()).rejects.toBe(fault)
        expect(adopt).toHaveBeenCalledOnce()
        expect(f.author.handle).toBe(before)
        expect(f.replace).not.toHaveBeenCalled()
        fail = false
        await pending.onAccepted()
        expect(adopt).toHaveBeenCalledTimes(2)
        expect(f.replace).toHaveBeenCalledOnce()
        expect(f.author.handle.epoch).toBe(before.epoch + 1n)
      }
      if (stage === 'serialize') {
        expect(f.author.handle).toBe(before)
        expect(f.replace).not.toHaveBeenCalled()
      }
    },
  )
}

test('remove resolves the current leaf on every invocation and rejects an absent member', async () => {
  const f = await fixture()
  const seen: Array<{ group: GroupHandle; leafIndex: number }> = []
  const build = buildRemoveCommit({
    mls: f.mls,
    memberDID: f.target.identity.id,
    prepare: async (params) => {
      seen.push(params)
      return { ledgerEntries: [], options: { serializeJournal: () => new Uint8Array([3]) } }
    },
  })
  await build()
  const advance = await buildLedgerCommit({
    mls: f.mls,
    tokens: [f.token],
    options: { serializeJournal: () => new Uint8Array([4]) },
  })()
  await advance.onAccepted()
  const live = f.author.handle
  const pending = await build()
  expect(seen).toHaveLength(2)
  expect(seen[1]).toEqual({
    group: live,
    leafIndex: live.findMemberLeafIndex(f.target.identity.id),
  })
  await pending.onAccepted()
  await expect(build()).rejects.toThrow(`Member ${f.target.identity.id} not found in MLS group`)
  expect(seen).toHaveLength(2)
})

for (const kind of ['ledger', 'invite', 'remove'] as const) {
  test.each([false, true])(
    `${kind} lane acceptance clears its journal after CAS retry: %s`,
    async (retry) => {
      const f = await fixture()
      const epoch = f.author.handle.epoch
      const hub = new FakeHub()
      const rawPublish = hub.publish.bind(hub)
      let injected = false
      hub.publish = async (params) => {
        if (retry && !injected && params.publishID != null) {
          injected = true
          await rawPublish({
            senderDID: f.target.identity.id,
            topicID: params.topicID,
            retain: 'log',
            payload: new Uint8Array([0xde, 0xad]),
          })
        }
        return await rawPublish(params)
      }
      const journal = createMemoryCommitJournal()
      const results: Array<InviteCommitResult> = []
      const attempts: Array<PendingCommit> = []
      const accepted: Array<InviteCommitResult> = []
      const invites: Array<Invite> = []
      const prepare = vi.fn(async ({ group }: { group: GroupHandle }) => {
        const { invite } = await f.prepareInvite(group)
        invites.push(invite)
        const bytes = new Uint8Array([invites.length])
        return {
          invite,
          keyPackage: f.bundle.publicPackage,
          options: {
            serializeJournal: async ({ result }: { result: InviteCommitResult }) => {
              results.push(result)
              return bytes
            },
            adopt: async ({
              result,
              journal: encoded,
            }: {
              result: InviteCommitResult
              journal: Uint8Array
            }) => {
              expect(encoded).toBe(bytes)
              expect(f.replace).not.toHaveBeenCalled()
              await guardedReplace({ access: f.access, next: result.newGroup })
              accepted.push(result)
            },
          },
        }
      })
      const options = {
        serializeJournal: ({ result }: { result: CommitLedgerEntriesResult }) =>
          serializeGroupState(result.newGroup).mlsState,
      }
      const inner =
        kind === 'ledger'
          ? buildLedgerCommit({ mls: f.mls, tokens: [f.token], options })
          : kind === 'invite'
            ? buildInviteCommit({ mls: f.mls, now: Date.now, prepare })
            : buildRemoveCommit({
                mls: f.mls,
                memberDID: f.target.identity.id,
                prepare: async () => ({ ledgerEntries: [f.token], options }),
              })
      const peer = createGroupPeer({
        hub,
        crypto: createGroupCrypto({ access: f.access }),
        mls: f.mls,
        journal,
        anchorStore: createMemoryAnchorStore(),
        appCursorStore: createMemoryAppCursorStore(),
        appOutbox: createMemoryAppOutbox(),
        appOutboxLimit: 128,
        localDID: f.author.identity.id,
        protocols: {},
        handlers: {},
        adoptJournalled: async () => {},
      })
      try {
        await peer.commit({
          build: async () => {
            const pending = await inner()
            attempts.push(pending)
            expect(f.author.handle.epoch).toBe(epoch)
            expect(f.replace).not.toHaveBeenCalled()
            return pending
          },
        })
        expect(attempts).toHaveLength(retry ? 2 : 1)
        expect(f.replace).toHaveBeenCalledOnce()
        expect(f.author.handle.epoch).toBe(epoch + 1n)
        expect(await journal.get()).toBeNull()
        if (kind === 'ledger') expect(f.author.handle.ledgerTokens).toContain(f.token)
        if (kind === 'remove')
          expect(f.author.handle.findMemberLeafIndex(f.target.identity.id)).toBeUndefined()
        if (kind === 'invite') {
          expect(prepare).toHaveBeenCalledTimes(attempts.length)
          expect(accepted).toEqual([results.at(-1)])
          const result = accepted[0]
          if (result == null) throw new Error('Missing accepted result')
          expect(result.welcomeMessage).toBeInstanceOf(Uint8Array)
          expect(result.invite).toBe(invites.at(-1))
          expect(attempts.at(-1)?.bodies).toBe(result.addedTokens)
          if (retry) {
            expect(attempts[0]?.journal).not.toBe(attempts[1]?.journal)
            expect(result).not.toBe(results[0])
            expect(result.welcomeMessage).not.toEqual(results[0]?.welcomeMessage)
          }
          const joined = await processWelcome({
            identity: f.recipient,
            invite: result.invite,
            welcome: result.welcomeMessage,
            keyPackageBundle: f.bundle,
          })
          expect(joined.group.epoch).toBe(f.author.handle.epoch)
          const plaintext = new Uint8Array([4, 5, 6])
          const message = await f.author.handle.encrypt({ plaintext })
          expect(await joined.group.processMessage({ message })).toEqual(plaintext)
        }
      } finally {
        await peer.dispose()
      }
    },
  )
}

test('invite bodies exclude preservation entries appended by MLS', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(140_000)
  try {
    const creator = agent(41)
    const recipient = agent(61)
    const creatorBinding = await timedBinding({ identity: creator, iat: 100, exp: 1000 })
    let source = (
      await createGroup(
        fixtureOptions({
          now: Date.now,
          identity: creator,
          groupID: 'preservation-invite',
          controller: creatorBinding,
          controllerLog: { chain: creatorBinding.prefix, events: [] },
        }),
      )
    ).group
    const initial = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: recipient,
        controller: await timedBinding({ identity: recipient, iat: 140, exp: 1000 }),
      }),
    )
    const { invite } = await createInvite({
      group: source,
      identity: creator,
      recipientDID: recipient.id,
    })
    source = (
      await commitInvite({
        now: Date.now,
        group: source,
        invite,
        keyPackage: initial.publicPackage,
      })
    ).newGroup
    vi.setSystemTime(150_000)
    const bundle = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: recipient,
        controller: await timedBinding({
          identity: recipient,
          iat: 145,
          exp: 1000,
          parent: fixtureToken(creatorBinding.capabilityDigest),
          issuer: creator,
        }),
      }),
    )
    const before = new Set(source.ledgerTokens)
    const access = simpleHandleAccess({ handle: () => source, adopt: () => {} })
    const mls = createGroupMLS({ access, identity: creator, entrySlot: createLedgerEntrySlot() })
    let additions: Array<string> = []
    let built: InviteCommitResult | undefined
    const pending = await buildInviteCommit({
      mls,
      now: Date.now,
      prepare: async ({ group }) => {
        const { invite } = await createInvite({
          group,
          identity: creator,
          recipientDID: recipient.id,
        })
        additions = invite.ledgerEntries.filter((token) => !before.has(token))
        return {
          invite,
          keyPackage: bundle.publicPackage,
          options: {
            serializeJournal: ({ result }) => {
              built = result
              return new Uint8Array([9])
            },
          },
        }
      },
    })()
    if (built == null) throw new Error('Missing invite result')
    const derived = built.invite.ledgerEntries.filter((token) => !before.has(token))
    expect(derived.length).toBeGreaterThan(additions.length)
    expect(pending.bodies).toEqual(additions)
    expect(built.addedTokens).toBe(pending.bodies)
  } finally {
    vi.useRealTimers()
  }
})

for (const kind of ['ledger', 'invite', 'remove'] as const) {
  test(`${kind} requires adapter access and enforces the default replacement guard`, async () => {
    const f = await fixture()
    const build = (mls: GroupMLS) => {
      const options = { serializeJournal: () => new Uint8Array([5]) }
      if (kind === 'ledger') return buildLedgerCommit({ mls, tokens: [f.token], options })
      if (kind === 'invite')
        return buildInviteCommit({
          mls,
          now: Date.now,
          prepare: async ({ group }) => ({
            ...(await f.prepareInvite(group)),
            keyPackage: f.bundle.publicPackage,
            options,
          }),
        })
      return buildRemoveCommit({
        mls,
        memberDID: f.target.identity.id,
        prepare: async () => ({ ledgerEntries: [], options }),
      })
    }
    await expect(build({ ...f.mls })()).rejects.toThrow('requires an adapter-created GroupMLS')
    const before = f.author.handle
    const pending = await build(f.mls)()
    f.replace.mockImplementation(async () => {})
    await expect(pending.onAccepted()).rejects.toThrow('HandleAccess.replace did not run its guard')
    expect(f.author.handle).toBe(before)
  })
}

test('an adoption override rolls back persisted state and can retry without default replacement', async () => {
  const f = await fixture()
  const groupID = f.author.handle.groupID
  const registered = await createRegistryMember({
    groupID,
    did: f.author.identity.id,
    handle: f.author.handle,
  })
  const { registry, world } = registered
  const scopes = world.scopes
  const access = createRegistryHandleAccess({
    registry,
    groupID,
    scope: scopes.base,
    initialEpoch: Number(f.author.handle.epoch),
  })
  const replace = vi.spyOn(access, 'replace')
  const mls = createGroupMLS({ access, identity: f.author.identity, entrySlot: f.author.slot })
  const before = registry.groupEpoch(groupID)
  const fault = new Error('transaction failed')
  let fail = true
  const journal = new Uint8Array([6])
  try {
    const pending = await buildLedgerCommit({
      mls,
      tokens: [f.token],
      options: {
        serializeJournal: () => journal,
        adopt: async ({ result, journal: bytes }) => {
          expect(bytes).toBe(journal)
          await scopes.withTransaction(scopes.base, async (scope) => {
            await registry.replaceHandle({
              groupID,
              handle: result.newGroup,
              scope,
              guard: retainsKnownEffects(result.newGroup),
            })
            expect(
              await registry.readHandle({ groupID, scope, fn: (group) => Number(group.epoch) }),
            ).toBe(Number(result.epoch))
            expect(registry.groupEpoch(groupID)).toBe(before)
            if (fail) throw fault
          })
        },
      },
    })()
    await expect(pending.onAccepted()).rejects.toBe(fault)
    expect(replace).not.toHaveBeenCalled()
    expect(registry.groupEpoch(groupID)).toBe(before)
    const store = await scopes.store(scopes.base)
    const rolledBack = await store.get(groupID)
    if (rolledBack == null || rolledBack.deleted === true) throw new Error('Missing stored group')
    expect(rolledBack.serialized.epoch).toBe(before)
    fail = false
    await pending.onAccepted()
    expect(replace).not.toHaveBeenCalled()
    expect(registry.groupEpoch(groupID)).toBe(Number(f.author.handle.epoch + 1n))
    const committed = await store.get(groupID)
    if (committed == null || committed.deleted === true) throw new Error('Missing stored group')
    expect(committed.serialized.epoch).toBe(Number(f.author.handle.epoch + 1n))
  } finally {
    await registry.dispose()
  }
})
