import {
  decodeHubStatement,
  deriveChainID,
  digestSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import {
  type CommitLedgerEntriesResult,
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  type GroupHandle,
  type Invite,
  joinGroupExternal,
  ledgerEntryDigest,
  processWelcome,
  readHubControllerHistory,
  readMessageEpoch,
  removeMember,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import { createRegistryHandleAccess } from '@kumiai/mls-rpc'
import { createRealGroupFactory, randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import {
  createGroupPeer,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  HANDSHAKE_KIND,
  type PendingCommit,
} from '@kumiai/rpc'
import { createMemoryAppOutbox } from '@kumiai/rpc-conformance'
import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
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
  readHubEpochKey,
  retainsKnownEffects,
  simpleHandleAccess,
} from '../src/index.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { fixtureOptions, fixtureToken } from './fixtures/capability-tokens.js'
import { agent, timedBinding } from './fixtures/controller.js'
import { fixtureChain, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { createRegistryMember } from './fixtures/registry-world.js'

const createRealGroup = createRealGroupFactory(createLedgerEntrySlot)

async function fixture(hub = false) {
  const factory = hub
    ? createRealGroupFactory(createLedgerEntrySlot, {
        hub: {
          genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey,
          initialControllerKey: null,
        },
      })
    : createRealGroup
  const real = await factory(2, 'commit-builders')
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
  const recipient = await randomDeviceIdentity()
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: recipient,
  })
  const target = real.members[1]
  if (target == null) throw new Error('Missing target')
  const prepareInvite = async ({ group }: { group: GroupHandle }) => {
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
  test.each([
    'signs a rotation from the live epoch key to the adopted one',
    'signRotation is refused after acceptance',
  ])(`${kind} %s`, async (behavior) => {
    const f = await fixture(true)
    const before = await readHubEpochKey(f.author.handle)
    const options = { serializeJournal: () => new Uint8Array([7, 8, 9]) }
    const build =
      kind === 'ledger'
        ? buildLedgerCommit({
            identity: f.author.identity,
            access: f.access,
            tokens: [f.token],
            options,
          })
        : kind === 'invite'
          ? buildInviteCommit({
              identity: f.author.identity,
              access: f.access,
              now: Date.now,
              prepare: async ({ group }) => ({
                ...(await f.prepareInvite({ group })),
                keyPackage: f.bundle.publicPackage,
                options,
              }),
            })
          : buildRemoveCommit({
              identity: f.author.identity,
              access: f.access,
              memberDID: f.target.identity.id,
              prepare: async () => ({ ledgerEntries: [f.token], options }),
            })
    const transcript = {
      chainID: deriveChainID(hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey),
      committerDID: f.author.identity.id,
      commitTopic: 'LiTQjqTW12dPAFIn-qCKZmdtAsWTVu4hKI6VeJ5-W6c',
      expectedHead: null,
      publishID: 'p-1',
    }
    const pending = await build()
    if (pending.signRotation == null) throw new Error('Missing signRotation')
    const rotation = await pending.signRotation(transcript)
    if (behavior === 'signRotation is refused after acceptance') {
      expect((await pending.signRotation(transcript)).signed).toEqual(rotation.signed)
      await pending.onAccepted()
      await expect(pending.signRotation(transcript)).rejects.toThrow(
        'signRotation: the commit was discarded or accepted',
      )
    } else {
      expect(
        verifyHubStatement({
          signed: rotation.signed,
          publicKey: before.publicKey,
          kind: 'rotation',
        }),
      ).toBeDefined()
      await pending.onAccepted()
      const adopted = await readHubEpochKey(f.author.handle)
      expect(adopted.publicKey).toEqual(rotation.childKey)
      expect(adopted.epoch).toBe(rotation.epoch)
    }
  })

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
        ? buildLedgerCommit({
            identity: f.author.identity,
            access: f.access,
            tokens: entries,
            options: { serializeJournal },
          })
        : kind === 'invite'
          ? buildInviteCommit({
              identity: f.author.identity,
              access: f.access,
              now: Date.now,
              prepare: async ({ group }) => {
                const { invite } = await f.prepareInvite({ group })
                expectedBodies = invite.ledgerEntries.filter(
                  (token) => !group.ledgerTokens.includes(token),
                )
                return { invite, keyPackage: f.bundle.publicPackage, options: { serializeJournal } }
              },
            })
          : buildRemoveCommit({
              identity: f.author.identity,
              access: f.access,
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

  test.each(['serialize', 'serializeAsync', 'adopt'] as const)(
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
          if (stage === 'serializeAsync') return Promise.reject(fault)
          return journal
        },
        adopt,
      }
      const build =
        kind === 'ledger'
          ? buildLedgerCommit({
              identity: f.author.identity,
              access: f.access,
              tokens: [f.token],
              options,
            })
          : kind === 'invite'
            ? buildInviteCommit({
                identity: f.author.identity,
                access: f.access,
                now: Date.now,
                prepare: async ({ group }) => ({
                  ...(await f.prepareInvite({ group })),
                  keyPackage: f.bundle.publicPackage,
                  options,
                }),
              })
            : buildRemoveCommit({
                identity: f.author.identity,
                access: f.access,
                memberDID: f.target.identity.id,
                prepare: async () => ({ ledgerEntries: [f.token], options }),
              })
      if (stage !== 'adopt') {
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
      if (stage !== 'adopt') {
        expect(f.author.handle).toBe(before)
        expect(f.replace).not.toHaveBeenCalled()
      }
    },
  )
}

for (const kind of ['ledger', 'invite', 'remove'] as const) {
  test(`${kind} rebuilds from the adopted handle with attempt-local results`, async () => {
    const f = await fixture()
    const before = f.author.handle
    const results: Array<CommitLedgerEntriesResult> = []
    const seen: Array<{ group: GroupHandle; leafIndex?: number }> = []
    const adopted: Array<CommitLedgerEntriesResult> = []
    const journals: Array<Uint8Array> = []
    const options = () => {
      const journal = new Uint8Array([journals.length + 1])
      journals.push(journal)
      return {
        serializeJournal: ({ result }: { result: CommitLedgerEntriesResult }) => {
          results.push(result)
          return journal
        },
        adopt: async ({
          result,
          journal: bytes,
        }: {
          result: CommitLedgerEntriesResult
          journal: Uint8Array
        }) => {
          expect(bytes).toBe(journal)
          adopted.push(result)
          await guardedReplace({ access: f.access, next: result.newGroup })
        },
      }
    }
    const build =
      kind === 'ledger'
        ? buildLedgerCommit({
            identity: f.author.identity,
            access: f.access,
            tokens: [f.token],
            options: options(),
          })
        : kind === 'invite'
          ? buildInviteCommit({
              identity: f.author.identity,
              access: f.access,
              now: Date.now,
              prepare: async ({ group }) => {
                seen.push({ group })
                return {
                  ...(await f.prepareInvite({ group })),
                  keyPackage: f.bundle.publicPackage,
                  options: options(),
                }
              },
            })
          : buildRemoveCommit({
              identity: f.author.identity,
              access: f.access,
              memberDID: f.target.identity.id,
              prepare: async (params) => {
                seen.push(params)
                return { ledgerEntries: [f.token], options: options() }
              },
            })
    const first = await build()
    if (kind === 'remove') {
      const lower = f.real.members[0]
      if (lower == null) throw new Error('Missing lower member')
      const leafIndex = before.findMemberLeafIndex(lower.identity.id)
      if (leafIndex == null) throw new Error('Missing lower leaf')
      const removed = await removeMember({ identity: f.author.identity, group: before, leafIndex })
      await guardedReplace({ access: f.access, next: removed.newGroup })
      const { groupInfo } = await exportGroupInfo({ group: f.author.handle })
      const moved = await joinGroupExternal({
        options: { resolveControllerChain: fixtureResolveControllerChain },
        now: Date.now,
        identity: f.target.identity,
        credential: f.target.handle.credential,
        groupInfo,
        ledgerEntries: f.author.handle.ledgerTokens,
        resync: true,
      })
      const receiver = f.author.handle.clone()
      await receiver.processMessage({ message: moved.commitMessage })
      await guardedReplace({ access: f.access, next: receiver })
      expect(f.author.handle.findMemberLeafIndex(f.target.identity.id)).not.toBe(
        before.findMemberLeafIndex(f.target.identity.id),
      )
    } else {
      const advance = await commitLedgerEntries({
        identity: f.author.identity,
        group: before,
        tokens: [f.token],
      })
      await guardedReplace({ access: f.access, next: advance.newGroup })
    }
    const live = f.author.handle
    expect(live).not.toBe(before)
    expect(live.epoch).toBeGreaterThan(before.epoch)
    const second = await build()
    const result = results[1]
    if (result == null) throw new Error('Missing rebuilt result')
    expect(readMessageEpoch(first.commit)).toBe(before.epoch)
    expect(readMessageEpoch(second.commit)).toBe(live.epoch)
    expect(result.epoch).toBe(live.epoch + 1n)
    expect(second.commit).toBe(result.commitMessage)
    expect(second.bodies).toEqual(
      kind === 'invite'
        ? result.newGroup.ledgerTokens.filter((token) => !live.ledgerTokens.includes(token))
        : [f.token],
    )
    if (kind !== 'ledger') {
      expect(seen[0]?.group).toBe(before)
      expect(seen[1]?.group).toBe(live)
      expect(second.journal).not.toBe(first.journal)
      if (kind === 'remove') {
        expect(seen[1]?.leafIndex).toBe(live.findMemberLeafIndex(f.target.identity.id))
        expect(seen[1]?.leafIndex).not.toBe(seen[0]?.leafIndex)
      }
    }
    expect(adopted).toEqual([])
    expect(f.author.handle).toBe(live)
    await second.onAccepted()
    expect(adopted).toEqual([result])
    expect(f.author.handle).toBe(result.newGroup)
    if (kind === 'remove') {
      expect(f.author.handle.findMemberLeafIndex(f.target.identity.id)).toBeUndefined()
      await expect(build()).rejects.toThrow(`Member ${f.target.identity.id} not found in MLS group`)
      expect(seen).toHaveLength(2)
    }
  })
}

for (const kind of ['invite', 'remove'] as const) {
  test(`${kind} propagates prepare rejection without adoption`, async () => {
    const f = await fixture()
    const before = f.author.handle
    const fault = new Error('prepare failed')
    const prepare = vi.fn(async (): Promise<never> => {
      throw fault
    })
    const build =
      kind === 'invite'
        ? buildInviteCommit({
            identity: f.author.identity,
            access: f.access,
            now: Date.now,
            prepare,
          })
        : buildRemoveCommit({
            identity: f.author.identity,
            access: f.access,
            memberDID: f.target.identity.id,
            prepare,
          })
    await expect(build()).rejects.toBe(fault)
    expect(prepare).toHaveBeenCalledOnce()
    expect(f.author.handle).toBe(before)
    expect(f.replace).not.toHaveBeenCalled()
  })
}

for (const kind of ['ledger', 'invite', 'remove'] as const) {
  test.each([false, true])(
    `${kind} lane acceptance clears its journal after CAS retry: %s`,
    async (retry) => {
      const f = await fixture()
      const promotion = await signLedgerEntry({
        identity: f.author.identity,
        entry: {
          type: 'kumiai.role',
          groupID: f.author.handle.groupID,
          subject: f.target.identity.id,
          value: 'admin',
        },
      })
      f.real.bodies.set(ledgerEntryDigest(promotion), promotion)
      const promoted = await commitLedgerEntries({
        identity: f.author.identity,
        group: f.author.handle,
        tokens: [promotion],
      })
      await guardedReplace({ access: f.access, next: promoted.newGroup })
      await f.target.handle.processMessage({ message: promoted.commitMessage })
      f.replace.mockClear()
      const competingToken = await signLedgerEntry({
        identity: f.target.identity,
        entry: {
          type: 'test.value',
          groupID: f.author.handle.groupID,
          subject: f.target.identity.id,
          value: 'competing',
        },
      })
      f.real.bodies.set(ledgerEntryDigest(competingToken), competingToken)
      const epoch = f.author.handle.epoch
      const hub = new FakeHub()
      const rawPublish = hub.publish.bind(hub)
      let injected = false
      hub.publish = async (params) => {
        if (retry && !injected && params.publishID != null) {
          injected = true
          const competing = await commitLedgerEntries({
            identity: f.target.identity,
            group: f.target.handle,
            tokens: [competingToken],
          })
          const access = simpleHandleAccess({ handle: () => f.target.handle, adopt: () => {} })
          const { sealed } = await createGroupCrypto({ access }).sealEntries(
            encodeLedgerEntries({ entries: [competingToken], tokens: competing.carriedTokens }),
          )
          await rawPublish({
            senderDID: f.target.identity.id,
            topicID: params.topicID,
            retain: 'log',
            payload: encodeHandshakeFrame({
              kind: HANDSHAKE_KIND.commit,
              payload: encodeCommitFrame({
                commit: competing.commitMessage,
                sealedEntries: sealed,
              }),
            }),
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
        const { invite } = await f.prepareInvite({ group })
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
          ? buildLedgerCommit({
              identity: f.author.identity,
              access: f.access,
              tokens: [f.token],
              options,
            })
          : kind === 'invite'
            ? buildInviteCommit({
                identity: f.author.identity,
                access: f.access,
                now: Date.now,
                prepare,
              })
            : buildRemoveCommit({
                identity: f.author.identity,
                access: f.access,
                memberDID: f.target.identity.id,
                prepare: async () => ({ ledgerEntries: [f.token], options }),
              })
      const peer = createGroupPeer({
        logSource: 'loopback:test',
        hub,
        crypto: createGroupCrypto({ access: f.access }),
        mls: f.mls,
        recoveryJournal: createMemoryRecoveryJournal(),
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
            expect(f.author.handle.epoch).toBe(epoch + BigInt(attempts.length - 1))
            expect(readMessageEpoch(pending.commit)).toBe(f.author.handle.epoch)
            expect(f.replace).not.toHaveBeenCalled()
            return pending
          },
        })
        expect(attempts).toHaveLength(retry ? 2 : 1)
        expect(f.replace).toHaveBeenCalledOnce()
        expect(f.author.handle.epoch).toBe(epoch + (retry ? 2n : 1n))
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
            options: { resolveControllerChain: fixtureResolveControllerChain },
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
    const creator = await agent(41)
    const recipient = await agent(61)
    const creatorBinding = await timedBinding({ identity: creator, iat: 100, exp: 1000 })
    let source = (
      await createGroup(
        fixtureOptions({
          now: Date.now,
          identity: creator,
          groupID: 'preservation-invite',
          controller: creatorBinding,
          controllerLog: { chain: fixtureChain(creatorBinding.head), events: [] },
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
        identity: creator,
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
    let additions: Array<string> = []
    let built: InviteCommitResult | undefined
    const pending = await buildInviteCommit({
      identity: creator,
      access,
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
  test(`${kind} enforces the default replacement guard`, async () => {
    const f = await fixture()
    const build = () => {
      const access = f.access
      const options = { serializeJournal: () => new Uint8Array([5]) }
      if (kind === 'ledger')
        return buildLedgerCommit({
          identity: f.author.identity,
          access,
          tokens: [f.token],
          options,
        })
      if (kind === 'invite')
        return buildInviteCommit({
          identity: f.author.identity,
          access,
          now: Date.now,
          prepare: async ({ group }) => ({
            ...(await f.prepareInvite({ group })),
            keyPackage: f.bundle.publicPackage,
            options,
          }),
        })
      return buildRemoveCommit({
        identity: f.author.identity,
        access,
        memberDID: f.target.identity.id,
        prepare: async () => ({ ledgerEntries: [], options }),
      })
    }
    const before = f.author.handle
    const pending = await build()()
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
  const before = registry.groupEpoch(groupID)
  const fault = new Error('transaction failed')
  let fail = true
  const journal = new Uint8Array([6])
  try {
    const pending = await buildLedgerCommit({
      identity: f.author.identity,
      access,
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

test('a registry-backed ledger commit advances and persists the handle on acceptance', async () => {
  const real = await createRealGroup(1, 'registry-commit-builder')
  const author = real.committer
  const groupID = author.handle.groupID
  const { registry, world } = await createRegistryMember({
    groupID,
    did: author.identity.id,
    handle: author.handle,
  })
  try {
    const token = await signLedgerEntry({
      identity: author.identity,
      entry: {
        type: 'test.value',
        groupID,
        subject: author.identity.id,
        value: 'registered',
      },
    })
    const access = createRegistryHandleAccess({
      registry,
      groupID,
      scope: world.scopes.base,
      initialEpoch: Number(author.handle.epoch),
    })
    const before = await access.read((handle) => handle)
    const journal = new Uint8Array([3])
    const pending = await buildLedgerCommit({
      identity: author.identity,
      access,
      tokens: [token],
      options: { serializeJournal: () => journal },
    })()
    expect(pending.kind).toBe('ledger')
    expect(pending.bodies).toEqual([token])
    expect(pending.journal).toBe(journal)
    expect(readMessageEpoch(pending.commit)).toBe(before.epoch)
    expect(access.epoch()).toBe(Number(before.epoch))
    expect(await access.read((handle) => serializeGroupState(handle))).toEqual(
      serializeGroupState(before),
    )
    await pending.onAccepted()
    const advanced = await access.read((handle) => handle)
    expect(advanced.epoch).toBe(before.epoch + 1n)
    expect(advanced.ledgerTokens).toContain(token)
    expect(access.epoch()).toBe(Number(advanced.epoch))
    expect(registry.groupEpoch(groupID)).toBe(Number(advanced.epoch))
    const store = await world.scopes.store(world.scopes.base)
    const stored = await store.get(groupID)
    if (stored == null || stored.deleted === true) throw new Error('Missing stored group')
    expect(stored.serialized.epoch).toBe(Number(advanced.epoch))
    expect(stored.serialized).toEqual(serializeGroupState(advanced))
  } finally {
    await registry.dispose()
  }
})

test('a prepared removal handover reaches the commit and the signed rotation', async () => {
  const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(7))
  const controller = hubKeyPairFromSeed(new Uint8Array(32).fill(8))
  const next = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
  const real = await createRealGroupFactory(createLedgerEntrySlot, {
    hub: { genesisKey: genesis.publicKey, initialControllerKey: controller.publicKey },
  })(1, 'removal-handover')
  const target = real.members[0]
  if (target == null) throw new Error('Missing target')
  const author = real.committer
  const access = simpleHandleAccess({
    handle: () => author.handle,
    adopt: (next) => {
      author.handle = next
    },
  })
  const handover = signHubStatement({
    secretKey: controller.secretKey,
    statement: {
      kind: 'controllerHandover',
      chainID: deriveChainID(genesis.publicKey),
      epoch: Number(author.handle.epoch),
      controllerKey: next.publicKey,
      index: 1,
    },
  })
  const pending = await buildRemoveCommit({
    identity: author.identity,
    access,
    memberDID: target.identity.id,
    prepare: async () => ({
      ledgerEntries: [],
      hubHandover: handover,
      options: { serializeJournal: () => new Uint8Array([1]) },
    }),
  })()
  if (pending.signRotation == null) throw new Error('Missing signer')
  const rotation = await pending.signRotation({
    chainID: deriveChainID(genesis.publicKey),
    committerDID: author.identity.id,
    commitTopic: 'LiTQjqTW12dPAFIn-qCKZmdtAsWTVu4hKI6VeJ5-W6c',
    expectedHead: null,
    publishID: 'removal-handover',
  })
  expect(rotation.handover).toEqual(handover)
  expect(decodeHubStatement(rotation.signed.statement)).toMatchObject({
    handover: digestSignedHubStatement(handover),
  })
  await pending.onAccepted()
  expect(readHubControllerHistory(author.handle)).toEqual([controller.publicKey, next.publicKey])
  expect(author.handle.findMemberLeafIndex(target.identity.id)).toBeUndefined()
})

test('a rotation without a handover reports null', async () => {
  const f = await fixture(true)
  const pending = await buildRemoveCommit({
    identity: f.author.identity,
    access: f.access,
    memberDID: f.target.identity.id,
    prepare: async () => ({
      ledgerEntries: [],
      options: { serializeJournal: () => new Uint8Array([1]) },
    }),
  })()
  if (pending.signRotation == null) throw new Error('Missing signer')
  const rotation = await pending.signRotation({
    chainID: deriveChainID(hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey),
    committerDID: f.author.identity.id,
    commitTopic: 'LiTQjqTW12dPAFIn-qCKZmdtAsWTVu4hKI6VeJ5-W6c',
    expectedHead: null,
    publishID: 'no-handover',
  })
  expect(rotation.handover).toBeNull()
})

for (const kind of ['ledger', 'invite', 'remove'] as const) {
  test(`${kind} builder refuses an authority from another local device`, async () => {
    const f = await fixture()
    const identity = await randomDeviceIdentity()
    const before = serializeGroupState(f.author.handle)
    const options = { serializeJournal: () => new Uint8Array([1]) }
    const build =
      kind === 'ledger'
        ? buildLedgerCommit({ identity, access: f.access, tokens: [f.token], options })
        : kind === 'invite'
          ? buildInviteCommit({
              identity,
              access: f.access,
              now: Date.now,
              prepare: async ({ group }) => ({
                ...(await f.prepareInvite({ group })),
                keyPackage: f.bundle.publicPackage,
                options,
              }),
            })
          : buildRemoveCommit({
              identity,
              access: f.access,
              memberDID: f.target.identity.id,
              prepare: async () => ({ ledgerEntries: [], options }),
            })
    await expect(build()).rejects.toThrow('MLS authority identity must match the group member DID')
    expect(serializeGroupState(f.author.handle)).toEqual(before)
    expect(f.replace).not.toHaveBeenCalled()
  })
}
