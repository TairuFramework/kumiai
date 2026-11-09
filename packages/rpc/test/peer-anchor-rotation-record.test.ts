import { describe, expect, test } from 'vitest'

import type { AnchorSlot } from '../src/anchor.js'
import { digestAppliedCommit } from '../src/classify.js'
import { closeControlBuild } from '../src/control/slot.js'
import type { CapturedPendingRecovery } from '../src/recovery-types.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { publishCommit } from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { fakeEpochSecret } from './fixtures/fake-crypto.js'
import {
  decodeMemoryControlJournal,
  encodeMemoryCommit,
  memoryAuthenticator,
  memoryEntryID,
  requireCapturedRecovery,
} from './fixtures/memory-group-mls.js'
import {
  buildInviteCommit,
  buildLedgerCommit,
  buildRemoveCommit,
  buildReplaceCommit,
  makeMLSPeer,
} from './fixtures/peer.js'

const recoverySecret = new Uint8Array(32).fill(0x97)
const members = ['alice', 'bob', 'carol']
const topic = (epoch: number) =>
  protocolTopic({ secret: fakeEpochSecret(epoch, APP_TOPIC_LABEL), epoch, protocol: 'chat' })

describe('recovery ordering', { concurrent: false }, () => {
  test('a failed rotation-record write prevents adoption', async () => {
    const hub = new DurableFakeHub()
    const written = createMemoryAnchorStore()
    let reject = false
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, {
      members,
      anchorStore: {
        ...written,
        save: async (slot) => {
          if (reject) throw new Error('slot unavailable')
          await written.save(slot)
        },
      },
    })
    await bob.peer.replay()
    reject = true
    await bob.peer.enqueue(buildRemoveCommit(bob, 'carol'))
    await expect.poll(async () => (await bob.control.load()).commitOnce?.acceptedAs).toBeDefined()
    expect(bob.mls.epoch()).toBe(1)
    await bob.peer.dispose()
  })

  test('throwing after adoption captures the roster epoch before another advance', async () => {
    const hub = new DurableFakeHub()
    const seen: Array<unknown> = []
    const alice = makeMLSPeer(hub, 'alice', recoverySecret, {
      members,
      handlers: { 'chat/posted': (ctx: { data: unknown }) => seen.push(ctx.data) },
    })
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, { members })
    await Promise.all([alice.peer.replay(), bob.peer.replay()])

    await expect(
      bob.peer.commit(
        buildRemoveCommit(bob, 'carol', {
          onAdopt: async (adopt) => {
            await adopt()
            throw new Error('adoption notification failed')
          },
        }),
      ),
    ).resolves.toMatchObject({})
    const epochBefore = 1
    const anchorAfterThrow = bob.anchorStore.stored()
    expect(anchorAfterThrow?.epoch).toBe(epochBefore + 1)
    await bob.peer.commit(buildLedgerCommit(bob, []))
    await alice.peer.resync()
    expect(bob.peer.anchorEpoch()).toBe(2)
    expect(alice.peer.anchorEpoch()).toBe(2)
    await bob.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'repaired' } })
    await expect.poll(() => seen).toEqual([{ text: 'repaired' }])
    const repairedTopic = topic(bob.peer.anchorEpoch())
    const aliceTopic = topic(alice.peer.anchorEpoch())
    expect(repairedTopic).toBe(aliceTopic)
    await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
  })

  test('membership returning to the original roster still rotates on each advance', async () => {
    const hub = new DurableFakeHub()
    const seen: Array<unknown> = []
    const alice = makeMLSPeer(hub, 'alice', recoverySecret, {
      members,
      handlers: { 'chat/posted': (ctx: { data: unknown }) => seen.push(ctx.data) },
    })
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, { members })
    await Promise.all([alice.peer.replay(), bob.peer.replay()])

    await expect(
      bob.peer.commit(
        buildInviteCommit(bob, 'dave', {
          onAdopt: async (adopt) => {
            await adopt()
            throw new Error('adopted')
          },
        }),
      ),
    ).resolves.toMatchObject({})
    expect(bob.peer.anchorEpoch()).toBe(2)
    await expect.poll(() => alice.peer.anchorEpoch()).toBe(2)
    await bob.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'added' } })
    await expect.poll(() => seen).toEqual([{ text: 'added' }])
    await bob.peer.commit(buildRemoveCommit(bob, 'dave'))
    expect(bob.peer.anchorEpoch()).toBe(3)
    await expect.poll(() => alice.peer.anchorEpoch()).toBe(3)
    await bob.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'removed' } })
    await expect.poll(() => seen).toEqual([{ text: 'added' }, { text: 'removed' }])
    await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
  })

  test.each([false, true])(
    'startup resolves a durable rotation record, landed=%s',
    async (landed) => {
      const hub = new DurableFakeHub()
      const bob = makeMLSPeer(hub, 'bob', recoverySecret, { members })
      await bob.peer.replay()
      await bob.peer.dispose()
      const commit = bob.mls.buildCommit([], { removes: ['carol'] })
      const anchor = bob.anchorStore.stored()
      if (anchor == null) throw new Error('missing initial anchor')
      await bob.anchorStore.save({
        anchor,
        pending: {
          epochBefore: 1,
          epochAfter: 2,
          rosterBefore: members,
          forced: false,
          advance: digestAppliedCommit(commit),
        },
      })
      if (landed) {
        bob.mls.adopt(commit)
        await bob.database.saveState('bob', bob.mls.serializeState(), {
          mutationID: 'landed-rotation',
          changes: {},
          anchorLanded: digestAppliedCommit(commit),
        })
      }
      const restarted = makeMLSPeer(hub, 'bob', recoverySecret, { restartOf: bob })
      await restarted.peer.replay()
      expect(restarted.peer.anchorEpoch()).toBe(landed ? 2 : 1)
      expect(await restarted.anchorStore.load()).toEqual({
        anchor: restarted.anchorStore.stored(),
        ...(landed ? { departing: [{ anchor, departedAt: 2 }] } : {}),
      })
      await restarted.peer.dispose()
    },
  )

  test('missing-ledger poison clears its record before a different commit advances', async () => {
    const hub = new DurableFakeHub()
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, { members })
    await bob.peer.replay()
    await publishCommit({
      authenticator: memoryAuthenticator(bob.mls),
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 1,
      commit: encodeMemoryCommit(1, 'alice', [memoryEntryID('missing body')], {
        authenticator: memoryAuthenticator(bob.mls),
      }),
    })
    await bob.peer.resync()
    expect(bob.mls.epoch()).toBe(1)
    expect((await bob.anchorStore.load())?.pending).toBeUndefined()
    await publishCommit({
      authenticator: memoryAuthenticator(bob.mls),
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 1,
    })
    await bob.peer.resync()
    expect(bob.mls.epoch()).toBe(2)
    expect((await bob.anchorStore.load())?.pending).toBeUndefined()
    await bob.peer.dispose()
  })

  test('confirmed recovery records the speculative target and retry never captures it twice', async () => {
    const hub = new DurableFakeHub()
    const recovery = { timeoutMs: 100, deadlineMs: 10_000, getDelayMs: () => 0 }
    const alice = makeMLSPeer(hub, 'alice', recoverySecret, { epoch: 4, members, recovery })
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, { members, recovery })
    await Promise.all([alice.peer.replay(), bob.peer.replay()])
    const apply = requireCapturedRecovery(bob.mls).applyRecovery
    let pendingRecovery: CapturedPendingRecovery | undefined
    let captured = 0
    const exportSecret = bob.crypto.exportSecret
    bob.crypto.exportSecret = async ({ label }) => {
      if (label === APP_TOPIC_LABEL) captured++
      return exportSecret({ label })
    }
    const save = bob.anchorStore.save
    let savedPending: AnchorSlot['pending']
    bob.anchorStore.save = async (slot) => {
      if (slot.pending != null) savedPending = slot.pending
      await save(slot)
    }
    let throwOnce = true
    requireCapturedRecovery(bob.mls).applyRecovery = async (...args) => {
      const candidate = await apply(...args)
      if (candidate == null || 'renewalRequired' in candidate) return candidate
      pendingRecovery = candidate
      return {
        ...candidate,
        onAccepted: async (...acceptedArgs) => {
          await candidate.onAccepted(...acceptedArgs)
          if (throwOnce) {
            throwOnce = false
            throw new Error('rejoin notification failed')
          }
        },
      }
    }
    await expect(bob.peer.recover()).rejects.toThrow('rejoin notification failed')
    if (savedPending == null || pendingRecovery == null) throw new Error('Missing recovery record')
    expect(savedPending.epochAfter).toBe(pendingRecovery.epoch)
    expect(pendingRecovery.epoch).toBe(5)
    expect(captured).toBe(1)
    await bob.peer.replay()
    expect(captured).toBe(1)
    expect(bob.peer.anchorEpoch()).toBe(alice.peer.anchorEpoch())
    await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
  })

  test('a failed anchor save after capture never captures the same advance twice', async () => {
    const hub = new DurableFakeHub()
    const recovery = { timeoutMs: 100, deadlineMs: 10_000, getDelayMs: () => 0 }
    const alice = makeMLSPeer(hub, 'alice', recoverySecret, { epoch: 4, members, recovery })
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, { members, recovery })
    await Promise.all([alice.peer.replay(), bob.peer.replay()])
    let captured = 0
    const exportSecret = bob.crypto.exportSecret
    bob.crypto.exportSecret = async ({ label }) => {
      if (label === APP_TOPIC_LABEL) captured++
      return exportSecret({ label })
    }
    const save = bob.anchorStore.save
    let failResolvedSave = true
    bob.anchorStore.save = async (slot) => {
      if (slot.pending == null && captured > 0 && failResolvedSave) {
        failResolvedSave = false
        throw new Error('anchor store unavailable')
      }
      await save(slot)
    }
    await expect(bob.peer.recover()).rejects.toThrow('anchor store unavailable')
    expect(captured).toBe(1)
    await bob.peer.replay()
    expect(captured).toBe(1)
    expect(bob.peer.anchorEpoch()).toBe(alice.peer.anchorEpoch())
    await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
  })

  test('a refused external advance clears forced before an ordinary commit, including across restart', async () => {
    const hub = new DurableFakeHub()
    const seen: Array<unknown> = []
    const options = {
      members: [...members, 'dave'],
      acceptsCommitter: (did: string) => did !== 'carol',
    }
    const alice = makeMLSPeer(hub, 'alice', recoverySecret, {
      ...options,
      handlers: { 'chat/posted': (ctx: { data: unknown }) => seen.push(ctx.data) },
    })
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, options)
    const dave = makeMLSPeer(hub, 'dave', recoverySecret, options)
    await Promise.all([alice.peer.replay(), bob.peer.replay(), dave.peer.replay()])
    await publishCommit({
      authenticator: memoryAuthenticator(dave.mls),
      hub,
      senderDID: 'carol',
      recoverySecret,
      epoch: 1,
      external: true,
    })
    await expect.poll(() => bob.mls.seen()).toBe(1)
    await expect.poll(() => dave.mls.seen()).toBe(1)
    expect((await bob.anchorStore.load())?.pending).toBeUndefined()
    await dave.peer.dispose()
    const restarted = makeMLSPeer(hub, 'dave', recoverySecret, {
      members: ['alice', 'bob', 'dave'],
      restartOf: dave,
    })
    await alice.peer.commit(buildLedgerCommit(alice, []))
    await expect.poll(() => bob.mls.epoch()).toBe(2)
    await expect.poll(() => restarted.mls.epoch()).toBe(2)
    expect(alice.peer.anchorEpoch()).toBe(1)
    expect(bob.peer.anchorEpoch()).toBe(1)
    expect(restarted.peer.anchorEpoch()).toBe(1)
    await restarted.peer
      .protocol('chat')
      .dispatch('chat/posted', { data: { text: 'same segment' } })
    await expect.poll(() => seen).toContainEqual({ text: 'same segment' })
    await Promise.all([alice.peer.dispose(), bob.peer.dispose(), restarted.peer.dispose()])
  })

  test('an ambiguous record admits only its own digest retry and retains its pre-advance roster', async () => {
    const hub = new DurableFakeHub()
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, { members })
    await bob.peer.replay()
    hub.detach('bob')
    const process = bob.mls.processCommit
    let refuse = true
    let processes = 0
    bob.mls.processCommit = async (...args) => {
      processes++
      if (refuse) throw new Error('resolver unavailable')
      return process(...args)
    }
    await publishCommit({
      authenticator: memoryAuthenticator(bob.mls),
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 1,
      removes: ['carol'],
    })
    await bob.peer.enqueue(buildLedgerCommit(bob, []))
    await expect.poll(() => processes).toBe(1)
    const pending = (await bob.anchorStore.load())?.pending
    expect(pending).toMatchObject({
      epochBefore: 1,
      epochAfter: 2,
      forced: false,
      rosterBefore: members,
    })
    const message = hub.published.at(-1)
    if (message == null) throw new Error('Missing commit')
    const original = message.payload
    await publishCommit({
      authenticator: memoryAuthenticator(bob.mls),
      hub: {
        publish: async (value) => {
          message.payload = value.payload
          return { sequenceID: message.sequenceID }
        },
      },
      senderDID: 'alice',
      recoverySecret,
      epoch: 1,
      external: true,
    })
    await bob.peer.resync()
    expect(processes).toBe(1)
    expect((await bob.anchorStore.load())?.pending).toEqual(pending)
    message.payload = original
    refuse = false
    await bob.peer.replay()
    await expect.poll(() => bob.mls.epoch()).toBe(3)
    expect(processes).toBe(2)
    expect(bob.mls.epoch()).toBe(3)
    expect(bob.peer.anchorEpoch()).toBe(2)
    expect((await bob.anchorStore.load())?.pending).toBeUndefined()
    await bob.peer.dispose()
  })

  test.each([false, true])(
    'a failed resolved-slot save is repaired before a later advance, restart=%s',
    async (restart) => {
      const hub = new DurableFakeHub()
      const written = createMemoryAnchorStore()
      let refuse = false
      const bob = makeMLSPeer(hub, 'bob', recoverySecret, {
        members,
        anchorStore: {
          ...written,
          save: async (slot) => {
            if (refuse && slot.pending == null) throw new Error('resolved slot unavailable')
            await written.save(slot)
          },
        },
      })
      await bob.peer.replay()
      refuse = true
      await expect(bob.peer.commit(buildRemoveCommit(bob, 'carol'))).resolves.toMatchObject({})
      expect(written.stored()?.epoch).toBe(1)
      expect((await written.load())?.pending?.epochAfter).toBe(2)
      expect(bob.peer.anchorEpoch()).toBe(1)
      if (restart) await bob.peer.dispose()
      refuse = false
      const current = restart ? makeMLSPeer(hub, 'bob', recoverySecret, { restartOf: bob }) : bob
      await current.peer.commit(buildLedgerCommit(current, []))
      expect(current.mls.epoch()).toBe(3)
      expect(written.stored()?.epoch).toBe(2)
      expect((await written.load())?.pending).toBeUndefined()
      await current.peer.dispose()
    },
  )

  test('a persisted replacement not adopted keeps the record until restart resolves the durable handle', async () => {
    const hub = new DurableFakeHub()
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, { members })
    await bob.peer.replay()
    await bob.peer.enqueue(
      buildRemoveCommit(bob, 'carol', {
        onAdopt: async () => {
          throw new Error('durable replacement not adopted')
        },
      }),
    )
    await expect.poll(async () => (await bob.control.load()).commitOnce?.acceptedAs).toBeDefined()
    expect(bob.mls.epoch()).toBe(1)
    expect((await bob.anchorStore.load())?.pending).toMatchObject({ epochBefore: 1, epochAfter: 2 })
    await bob.peer.dispose()
    const savedControl = await bob.control.load()
    const slot = savedControl.commitOnce
    if (slot === null) throw new Error('Missing slot')
    const position = slot.acceptedAs
    if (position === undefined) throw new Error('Missing acknowledged position')
    const source = (await bob.mls.readEvidence()).source
    await bob.database.saveState('bob', decodeMemoryControlJournal(slot.journal).candidate, {
      expected: {
        ...source,
        journal: slot.journal,
        occurrence: { source, position, payloadDigest: slot.payloadDigest, coverage: 'complete' },
      },
      mutationID: 'committed-replacement',
      anchorLanded: slot.digest,
      changes: {
        ...closeControlBuild(
          savedControl,
          { kind: 'landed', position },
          Date.now(),
          crypto.randomUUID(),
        ),
        putApplied: [
          {
            epoch: slot.epoch,
            digest: slot.digest,
            payloadDigest: slot.payloadDigest,
            sequenceID: position,
            opID: slot.opID,
            removed: false,
          },
        ],
        cursor: { position, epoch: slot.epoch + 1 },
      },
    })
    const restarted = makeMLSPeer(hub, 'bob', recoverySecret, { restartOf: bob })
    await restarted.peer.replay()
    expect(restarted.peer.anchorEpoch()).toBe(2)
    expect((await restarted.anchorStore.load())?.pending).toBeUndefined()
    await restarted.peer.dispose()
  })

  test('a persisted leaf-replacement record rotates when restart resolves the durable handle', async () => {
    const hub = new DurableFakeHub()
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, { members })
    await bob.peer.replay()
    await bob.peer.enqueue(
      buildReplaceCommit(bob, 'carol', {
        onAdopt: async () => {
          throw new Error('durable replacement not adopted')
        },
      }),
    )
    await expect.poll(async () => (await bob.control.load()).commitOnce?.acceptedAs).toBeDefined()
    expect(bob.mls.epoch()).toBe(1)
    expect((await bob.anchorStore.load())?.pending).toMatchObject({ epochBefore: 1, epochAfter: 2 })
    await bob.peer.dispose()
    const savedControl = await bob.control.load()
    const slot = savedControl.commitOnce
    if (slot === null) throw new Error('Missing slot')
    const position = slot.acceptedAs
    if (position === undefined) throw new Error('Missing acknowledged position')
    const source = (await bob.mls.readEvidence()).source
    await bob.database.saveState('bob', decodeMemoryControlJournal(slot.journal).candidate, {
      expected: {
        ...source,
        journal: slot.journal,
        occurrence: { source, position, payloadDigest: slot.payloadDigest, coverage: 'complete' },
      },
      mutationID: 'committed-replacement',
      anchorLanded: slot.digest,
      changes: {
        ...closeControlBuild(
          savedControl,
          { kind: 'landed', position },
          Date.now(),
          crypto.randomUUID(),
        ),
        putApplied: [
          {
            epoch: slot.epoch,
            digest: slot.digest,
            payloadDigest: slot.payloadDigest,
            sequenceID: position,
            opID: slot.opID,
            removed: false,
          },
        ],
        cursor: { position, epoch: slot.epoch + 1 },
      },
    })
    const restarted = makeMLSPeer(hub, 'bob', recoverySecret, { restartOf: bob })
    await restarted.peer.replay()
    expect(restarted.mls.leaves()).toEqual(members)
    expect(restarted.peer.anchorEpoch()).toBe(2)
    expect((await restarted.anchorStore.load())?.pending).toBeUndefined()
    await restarted.peer.dispose()
  })

  /**
   * A record persisted by rpc 0.10.8 carries no `admissionsBefore`. It must resolve on `forced` and
   * the DID diff alone, exactly as it did: not by reading a missing list as empty, which would make
   * every leaf still holding its KeyPackage look newly Added.
   */
  test.each([
    { name: 'a commit that moves no DID keeps the anchor', build: 'ledger', rotates: false },
    {
      name: 'a same-DID replacement keeps the anchor, as before',
      build: 'replace',
      rotates: false,
    },
    { name: 'an Add of a new DID rotates', build: 'invite', rotates: true },
  ] as const)('a pending record without admissionsBefore: $name', async ({ build, rotates }) => {
    const hub = new DurableFakeHub()
    // Dave was Added and never committed, so his leaf still holds an admission the whole time.
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, { members: ['bob', 'carol'] })
    await bob.peer.replay()
    await bob.peer.commit(buildInviteCommit(bob, 'dave'))
    expect(bob.peer.anchorEpoch()).toBe(2)
    const options = {
      onAdopt: async (): Promise<'installed'> => {
        throw new Error('not adopted')
      },
    }
    const request =
      build === 'ledger'
        ? buildLedgerCommit(bob, [], options)
        : build === 'replace'
          ? buildReplaceCommit(bob, 'carol', options)
          : buildInviteCommit(bob, 'erin', options)
    await bob.peer.enqueue(request)
    await expect.poll(async () => (await bob.control.load()).commitOnce?.acceptedAs).toBeDefined()
    const anchorSlot = await bob.anchorStore.load()
    if (anchorSlot?.pending == null) throw new Error('no pending record')
    expect(anchorSlot.pending.admissionsBefore).toEqual(['dave#1'])
    const { admissionsBefore: _dropped, ...legacy } = anchorSlot.pending
    await bob.anchorStore.save({ anchor: anchorSlot.anchor, pending: legacy })
    await bob.peer.dispose()
    const savedControl = await bob.control.load()
    const slot = savedControl.commitOnce
    if (slot === null) throw new Error('Missing slot')
    const position = slot.acceptedAs
    if (position === undefined) throw new Error('Missing acknowledged position')
    const source = (await bob.mls.readEvidence()).source
    await bob.database.saveState('bob', decodeMemoryControlJournal(slot.journal).candidate, {
      expected: {
        ...source,
        journal: slot.journal,
        occurrence: { source, position, payloadDigest: slot.payloadDigest, coverage: 'complete' },
      },
      mutationID: 'committed-replacement',
      anchorLanded: slot.digest,
      changes: {
        ...closeControlBuild(
          savedControl,
          { kind: 'landed', position },
          Date.now(),
          crypto.randomUUID(),
        ),
        putApplied: [
          {
            epoch: slot.epoch,
            digest: slot.digest,
            payloadDigest: slot.payloadDigest,
            sequenceID: position,
            opID: slot.opID,
            removed: false,
          },
        ],
        cursor: { position, epoch: slot.epoch + 1 },
      },
    })
    const restarted = makeMLSPeer(hub, 'bob', recoverySecret, { restartOf: bob })
    await restarted.peer.replay()
    expect(restarted.mls.epoch()).toBe(3)
    expect(restarted.peer.anchorEpoch()).toBe(rotates ? 3 : 2)
    expect((await restarted.anchorStore.load())?.pending).toBeUndefined()
    await restarted.peer.dispose()
  })

  test('a secret lost in process holds sealing until an automatic confirmed rejoin', async () => {
    const hub = new DurableFakeHub()
    const seen: Array<unknown> = []
    const events: Array<{ phase: string; trigger: string }> = []
    const recovery = { timeoutMs: 100, deadlineMs: 10_000, getDelayMs: () => 0 }
    const alice = makeMLSPeer(hub, 'alice', recoverySecret, {
      members,
      recovery,
      handlers: { 'chat/posted': (ctx: { data: unknown }) => seen.push(ctx.data) },
    })
    const adoptsAt: Array<number> = []
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, {
      members,
      recovery,
      onRecovery: (event) => {
        events.push(event)
      },
      adopt: async (blob, expected, write) => {
        adoptsAt.push(bob.mls.epoch())
        return bob.mls.adoptOperation(blob, expected, write)
      },
    })
    await Promise.all([alice.peer.replay(), bob.peer.replay()])
    const exportSecret = bob.crypto.exportSecret
    const exported: Array<number> = []
    bob.crypto.exportSecret = async ({ label }) => {
      if (label === APP_TOPIC_LABEL) {
        exported.push(bob.mls.epoch())
        if (bob.mls.epoch() === 2) throw new Error('capture interrupted')
      }
      return exportSecret({ label })
    }
    await expect(bob.peer.commit(buildRemoveCommit(bob, 'carol'))).resolves.toMatchObject({})
    await expect.poll(() => alice.mls.epoch()).toBe(2)
    hub.detach('bob')
    await alice.peer.commit(buildLedgerCommit(alice, []))
    bob.mls.adopt(bob.mls.buildCommit([]))
    await bob.peer
      .protocol('chat')
      .dispatch('chat/posted', { data: { text: 'after coordinated repair' } })
    await bob.peer.enqueue(buildLedgerCommit(bob, []))
    expect(adoptsAt).not.toContain(3)
    hub.reattach('bob')
    await expect.poll(() => events.some((event) => event.phase === 'succeeded')).toBe(true)
    expect(events.find((event) => event.phase === 'started')?.trigger).toBe('automatic')
    expect(exported).not.toContain(3)
    await expect.poll(() => bob.peer.anchorEpoch()).toBe(4)
    await expect.poll(() => alice.peer.anchorEpoch()).toBe(4)
    await expect.poll(() => seen).toContainEqual({ text: 'after coordinated repair' })
    await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
  })
})
