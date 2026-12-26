import type { MultiKeyIdentity } from '@kokuin/token'
import {
  type ControllerBinding,
  commitLedgerEntries,
  createKeyPackageBundle,
  type GroupHandle,
  processWelcome,
  signLedgerEntry,
} from '@kumiai/mls'
import { boundAuthor, independentPeer } from '@kumiai/mls-rpc-testing'
import type { CommitContext, GroupMLS } from '@kumiai/rpc'
import { describe, expect, test } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { createGroupMLS, createLedgerEntrySlot } from '../src/mls.js'
import { bindingTokens, fixtureOptions, fixtureToken } from './fixtures/capability-tokens.js'
import { agent, managementFixture, timedBinding } from './fixtures/controller.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'

const GROUP_ID = 'direct-grants'

type Receiver = { identity: MultiKeyIdentity; mls: GroupMLS; group: () => GroupHandle }

async function createSender(directGrantsOnly?: true) {
  const now = Math.floor(Date.now() / 1000)
  const { alice, creatorBinding, log } = await managementFixture('root')
  const author = await boundAuthor(
    fixtureOptions({
      identity: alice,
      binding: creatorBinding,
      groupID: GROUP_ID,
      log,
      directGrantsOnly,
    }),
  )
  const direct = (identity: MultiKeyIdentity, iat = now - 20) =>
    timedBinding({ identity, iat, exp: now + 1000 })
  const delegated = (params: {
    identity: MultiKeyIdentity
    issuer: MultiKeyIdentity
    parent: ControllerBinding
  }) =>
    timedBinding({
      identity: params.identity,
      issuer: params.issuer,
      parent: fixtureToken(params.parent.capabilityDigest),
      iat: now - 10,
      exp: now + 900,
    })
  const receivers: Array<Receiver> = []
  const context = (params: Partial<CommitContext> = {}): CommitContext => ({
    senderDID: alice.id,
    ...params,
  })
  const packageOf = async (identity: MultiKeyIdentity, binding: ControllerBinding) =>
    (await independentPeer(fixtureOptions({ identity, controller: binding }))).bundle.publicPackage
  const join = async (seed: number): Promise<Receiver> => {
    const identity = await agent(seed)
    const bundle = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity,
        controller: await direct(identity),
        controllerLog: log,
      }),
    )
    const added = await author.add(bundle.publicPackage)
    if (added.welcome == null) throw new Error('Missing Welcome')
    for (const receiver of receivers)
      expect(
        await receiver.mls.processCommit({ commit: added.message, context: context() }),
      ).toMatchObject({ advanced: true })
    const entrySlot = createLedgerEntrySlot()
    let { group } = await processWelcome({
      identity,
      invite: {
        groupID: GROUP_ID,
        inviterID: alice.id,
        recipientDID: identity.id,
        ledgerEntries: author.tokens,
      },
      welcome: added.welcome,
      keyPackageBundle: bundle,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: entrySlot.resolve,
      },
    })
    const receiver = {
      identity,
      group: () => group,
      mls: createGroupMLS({
        identity,
        entrySlot,
        access: simpleHandleAccess({
          handle: () => group,
          adopt: (next) => {
            group = next
          },
        }),
      }),
    }
    receivers.push(receiver)
    return receiver
  }
  return { alice, creatorBinding, author, direct, delegated, context, packageOf, join }
}

const leavesOf = (group: GroupHandle) => group.listMembers().map(({ id }) => id)

async function expectRefused(params: {
  receiver: Receiver
  commit: Uint8Array
  context: CommitContext
}): Promise<void> {
  const { receiver, commit, context } = params
  const held = receiver.group()
  const members = leavesOf(held)
  await expect(
    held.clone().processMessage({
      message: commit,
      resolveCarriedTokens: async () => (await context.resolveCarriedTokens?.()) ?? [],
    }),
  ).rejects.toMatchObject({ cause: { detail: 'chain-depth' } })
  expect(await receiver.mls.processCommit({ commit, context })).toEqual({
    advanced: false,
    epochBefore: Number(held.epoch),
    epochAfter: Number(held.epoch),
    refusal: 'binding',
  })
  expect(receiver.group().epoch).toBe(held.epoch)
  expect(leavesOf(receiver.group())).toEqual(members)
}

describe('a sender that does not apply directGrantsOnly', () => {
  test('every member refuses a commit that adds a delegated grant', async () => {
    const f = await createSender(true)
    const receivers = [await f.join(61), await f.join(62)]
    const newcomer = await agent(64)
    const refused = await f.author.add(
      await f.packageOf(
        newcomer,
        await f.delegated({ identity: newcomer, issuer: f.alice, parent: f.creatorBinding }),
      ),
      false,
    )
    for (const receiver of receivers)
      await expectRefused({ receiver, commit: refused.message, context: f.context() })
    const accepted = await f.author.add(await f.packageOf(newcomer, await f.direct(newcomer)))
    for (const receiver of receivers) {
      expect(
        await receiver.mls.processCommit({ commit: accepted.message, context: f.context() }),
      ).toMatchObject({ advanced: true })
      expect(leavesOf(receiver.group())).toContain(newcomer.id)
    }
  })

  test('every member refuses a commit that renews to a delegated grant', async () => {
    const f = await createSender(true)
    const bob = await f.join(61)
    const carol = await f.join(62)
    const renewal = await f.delegated({
      identity: f.alice,
      issuer: bob.identity,
      parent: await f.direct(bob.identity),
    })
    const { message } = await f.author.renew(renewal, [], bindingTokens(renewal))
    const context = f.context({ resolveCarriedTokens: async () => bindingTokens(renewal) })
    for (const receiver of [bob, carol]) await expectRefused({ receiver, commit: message, context })
    const token = await signLedgerEntry({
      identity: bob.identity,
      entry: { type: 'app.note', groupID: GROUP_ID, subject: bob.identity.id, value: 1 },
    })
    const next = await commitLedgerEntries({
      group: bob.group(),
      identity: bob.identity,
      tokens: [token],
    })
    expect(
      await carol.mls.processCommit({
        commit: next.commitMessage,
        context: { senderDID: bob.identity.id, resolveLedgerEntries: async () => [token] },
      }),
    ).toMatchObject({ advanced: true })
  })

  test('a Welcome into a tree with a delegated grant is refused', async () => {
    const f = await createSender(true)
    const holder = await agent(64)
    await f.author.add(
      await f.packageOf(
        holder,
        await f.delegated({ identity: holder, issuer: f.alice, parent: f.creatorBinding }),
      ),
    )
    await expect(f.join(61)).rejects.toMatchObject({ detail: 'chain-depth' })
  })

  test('a member that catches up from the log refuses it as well', async () => {
    const f = await createSender(true)
    const online = await f.join(61)
    const offline = await f.join(62)
    const newcomers = await Promise.all([agent(64), agent(65)])
    const [first, second] = newcomers
    const log: Array<Uint8Array> = []
    const publish = async (commit: Uint8Array) => {
      log.push(commit)
      return online.mls.processCommit({ commit, context: f.context() })
    }
    await publish((await f.author.add(await f.packageOf(first, await f.direct(first)))).message)
    const binding = await f.delegated({
      identity: second,
      issuer: f.alice,
      parent: f.creatorBinding,
    })
    expect(
      await publish((await f.author.add(await f.packageOf(second, binding), false)).message),
    ).toMatchObject({ advanced: false, refusal: 'binding' })
    await publish((await f.author.add(await f.packageOf(second, await f.direct(second)))).message)
    const outcomes: Array<boolean> = []
    for (const commit of log)
      outcomes.push((await offline.mls.processCommit({ commit, context: f.context() })).advanced)
    expect(outcomes).toEqual([true, false, true])
    expect(offline.group().epoch).toBe(online.group().epoch)
    expect(leavesOf(offline.group())).toEqual(leavesOf(online.group()))
  })

  test('groups without the setting accept each of these commits', async () => {
    const f = await createSender()
    const bob = await f.join(61)
    const newcomer = await agent(64)
    const added = await f.author.add(
      await f.packageOf(
        newcomer,
        await f.delegated({ identity: newcomer, issuer: f.alice, parent: f.creatorBinding }),
      ),
    )
    expect(
      await bob.mls.processCommit({ commit: added.message, context: f.context() }),
    ).toMatchObject({ advanced: true })
    const renewal = await f.delegated({
      identity: f.alice,
      issuer: bob.identity,
      parent: await f.direct(bob.identity),
    })
    const { message } = await f.author.renew(renewal, [], bindingTokens(renewal))
    expect(
      await bob.mls.processCommit({
        commit: message,
        context: f.context({ resolveCarriedTokens: async () => bindingTokens(renewal) }),
      }),
    ).toMatchObject({ advanced: true })
    await expect(f.join(62)).resolves.toBeDefined()
  })
})
