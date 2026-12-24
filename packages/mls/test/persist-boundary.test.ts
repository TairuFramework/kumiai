import {
  createCommit,
  createProposal,
  defaultProposalTypes,
  encode,
  mlsMessageEncoder,
  wireformats,
} from 'ts-mls'
import { describe, expect, test, vi } from 'vitest'

import {
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import { ledgerEntryDigest, signLedgerEntry } from '../src/ledger.js'
import { MissingLedgerEntriesError } from '../src/policy.js'
import { DEVICE_ENTRY_TYPE } from '../src/registry.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { engineContext, engineState, restoreFromState } from './fixtures/engine.js'
import { belowGateWelcome, pipelineGroup } from './fixtures/lifecycle-pipeline.js'

test('restored handle takes its own admission from the replayed ledger', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(150000)
  try {
    const epoch = await buildEpoch({ members: 1 })
    const member = epoch.members[0]
    if (member == null) throw new Error('Missing member')
    const { group, identity } = await pipelineGroup({ controllerLog: epoch.log })
    const { joined } = await belowGateWelcome({
      group,
      identity: member.identity,
      binding: {
        id: epoch.did,
        head: fixtureHead(epoch.log.chain),
        member: { add: member.add, g: epoch.head.gen },
        iat: 100,
      },
    })
    const params = { state: engineState(joined), credential: joined.credential }
    const unknown = await restoreFromState(params)
    expect(unknown.sendAdmission()).toMatchObject({ admissible: true })
    const floor = await signLedgerEntry({
      identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: epoch.did,
        value: { op: 'clock', time: 1001 },
      },
    })
    const ledgerEntries = [...joined.ledgerTokens, floor]
    const restored = await restoreFromState({ ...params, ledgerEntries })
    expect(restored.sendAdmission()).toMatchObject({ admissible: false, reason: 'lapsed' })
    await expect(restored.encrypt({ plaintext: new Uint8Array([1]) })).rejects.toMatchObject({
      detail: 'lapsed',
    })
    expect(ledgerEntries).toEqual([...joined.ledgerTokens, floor])
  } finally {
    clock.mockRestore()
  }
})

describe('received commit persistence boundary', () => {
  test('rolls back a failed persist, then applies once; persistence sees the new state before notification', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const bodies = new Map<string, string>()
    const resolveLedgerEntries = async (ids: Array<string>) =>
      ids.map((id) => {
        const token = bodies.get(id)
        if (token == null) throw new Error(`missing ${id}`)
        return token
      })
    const { group: created } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'persist-received',
        resolveLedgerEntries,
      }),
    )
    const bobInvite = await createInvite({
      group: created,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    for (const token of bobInvite.invite.ledgerEntries) bodies.set(ledgerEntryDigest(token), token)
    const bobBundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const addedBob = await commitInvite({
      identity: identityForGroup(created),
      now: Date.now,
      group: created,
      keyPackage: bobBundle.publicPackage,
      invite: bobInvite.invite,
    })
    const notified = vi.fn()
    const { group: receiver } = await processWelcome({
      identity: bob,
      invite: bobInvite.invite,
      welcome: addedBob.welcomeMessage,
      keyPackageBundle: bobBundle,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries,
        onLedgerEntries: notified,
      },
    })
    const note = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'note',
        groupID: receiver.groupID,
        subject: bob.id,
        value: 'durable',
      },
    })
    bodies.set(ledgerEntryDigest(note), note)
    const addedNote = await commitLedgerEntries({
      identity: identityForGroup(addedBob.newGroup),
      group: addedBob.newGroup,
      tokens: [note],
    })
    const controlEvents = vi.spyOn(receiver, 'emitControlEvents')
    const before = {
      state: engineState(receiver),
      ledger: receiver.ledger,
      roster: receiver.roster,
      registry: receiver.registry,
      epoch: receiver.epoch,
    }
    const failed = vi.fn(async () => {
      throw new Error('disk failed')
    })
    await expect(
      receiver.processMessage({
        resolveCarriedTokens: async () => addedNote.carriedTokens,
        message: addedNote.commitMessage,
        persist: failed,
      }),
    ).rejects.toThrow('disk failed')
    expect(failed).toHaveBeenCalledOnce()
    expect(engineState(receiver)).toBe(before.state)
    expect(receiver.ledger).toBe(before.ledger)
    expect(receiver.roster).toBe(before.roster)
    expect(receiver.registry).toBe(before.registry)
    expect(receiver.epoch).toBe(before.epoch)
    expect(notified).not.toHaveBeenCalled()
    expect(controlEvents).not.toHaveBeenCalled()
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const persist = vi.fn(async (handle: typeof receiver) => {
      expect(handle).toBe(receiver)
      expect(handle.epoch).toBe(before.epoch + 1n)
      expect(handle.ledger.length).toBe(before.ledger.length + 1)
      expect(notified).not.toHaveBeenCalled()
      await pending
    })
    const applying = receiver.processMessage({
      resolveCarriedTokens: async () => addedNote.carriedTokens,
      message: addedNote.commitMessage,
      persist,
    })
    await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce())
    expect(notified).not.toHaveBeenCalled()
    expect(controlEvents).not.toHaveBeenCalled()
    release()
    await applying
    expect(notified).toHaveBeenCalledOnce()
    expect(controlEvents).toHaveBeenCalledOnce()
  })

  test('persists a public member commit and rolls it back on failure', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const { group: original } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'persist-public-member',
      }),
    )
    const { invite } = await createInvite({
      group: original,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const added = await commitInvite({
      identity: identityForGroup(original),
      now: Date.now,
      group: original,
      keyPackage: bundle.publicPackage,
      invite,
    })
    const { group: receiver } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
    })
    const made = await createCommit({
      context: engineContext(added.newGroup),
      state: engineState(added.newGroup),
      wireAsPublicMessage: true,
    })
    expect(made.commit.wireformat).toBe(wireformats.mls_public_message)
    const message = encode(mlsMessageEncoder, made.commit)
    const before = engineState(receiver)
    const persist = vi.fn(async () => {
      throw new Error('disk failed')
    })
    await expect(receiver.processMessage({ message, persist })).rejects.toThrow('disk failed')
    expect(persist).toHaveBeenCalledOnce()
    expect(engineState(receiver)).toBe(before)
    const saved = vi.fn()
    await receiver.processMessage({ message, persist: saved })
    expect(saved).toHaveBeenCalledOnce()
    expect(receiver.epoch).toBe(before.groupContext.epoch + 1n)
  })

  test('persists an accepted standalone proposal and rolls it back on failure', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const { group: original } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'persist-proposal',
      }),
    )
    const { invite } = await createInvite({
      group: original,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const added = await commitInvite({
      identity: identityForGroup(original),
      now: Date.now,
      group: original,
      keyPackage: bundle.publicPackage,
      invite,
    })
    const { group: proposer } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
    })
    const receiver = added.newGroup
    const proposal = await createProposal({
      context: engineContext(proposer),
      state: engineState(proposer),
      proposal: {
        proposalType: defaultProposalTypes.remove,
        remove: { removed: proposer.ownLeafIndex },
      },
    })
    const message = encode(mlsMessageEncoder, proposal.message)
    const before = engineState(receiver)
    const persist = vi.fn(async () => {
      throw new Error('disk failed')
    })
    await expect(receiver.processMessage({ message, persist })).rejects.toThrow('disk failed')
    expect(persist).toHaveBeenCalledOnce()
    expect(engineState(receiver)).toBe(before)
    expect(receiver.pendingProposals()).toHaveLength(0)
    const saved = vi.fn()
    await receiver.processMessage({ message, persist: saved })
    expect(saved).toHaveBeenCalledOnce()
    expect(receiver.pendingProposals()).toHaveLength(1)
  })

  test('failed persist does not retain a newly resolved entry body', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const bodies = new Map<string, string>()
    const resolveLedgerEntries = async (ids: Array<string>) =>
      ids.flatMap((id) => {
        const body = bodies.get(id)
        return body == null ? [] : [body]
      })
    const { group: original } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'persist-body-rollback',
        resolveLedgerEntries,
      }),
    )
    const { invite } = await createInvite({
      group: original,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    for (const token of invite.ledgerEntries) bodies.set(ledgerEntryDigest(token), token)
    const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const added = await commitInvite({
      identity: identityForGroup(original),
      now: Date.now,
      group: original,
      keyPackage: bundle.publicPackage,
      invite,
    })
    const { group: receiver } = await processWelcome({
      identity: bob,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      options: { resolveControllerChain: fixtureResolveControllerChain, resolveLedgerEntries },
    })
    const note = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'note',
        groupID: receiver.groupID,
        subject: bob.id,
        value: 'body',
      },
    })
    const id = ledgerEntryDigest(note)
    bodies.set(id, note)
    const committed = await commitLedgerEntries({
      identity: identityForGroup(added.newGroup),
      group: added.newGroup,
      tokens: [note],
    })
    await expect(
      receiver.processMessage({
        resolveCarriedTokens: async () => committed.carriedTokens,
        message: committed.commitMessage,
        persist: () => {
          throw new Error('disk failed')
        },
      }),
    ).rejects.toThrow('disk failed')
    bodies.delete(id)
    await expect(
      receiver.processMessage({
        resolveCarriedTokens: async () => committed.carriedTokens,
        message: committed.commitMessage,
      }),
    ).rejects.toThrow(MissingLedgerEntriesError)
    bodies.set(id, note)
    await receiver.processMessage({
      resolveCarriedTokens: async () => committed.carriedTokens,
      message: committed.commitMessage,
    })
  })
})
