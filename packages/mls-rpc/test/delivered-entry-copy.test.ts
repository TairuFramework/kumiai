import { createFullIdentity, randomIdentity } from '@kokuin/token'
import {
  commitLedgerEntries,
  createKeyPackageBundle,
  decodeClientState,
  encodeClientState,
  encodeGroupAnchor,
  ROLE_ENTRY_TYPE,
  restoreGroup,
  signLedgerEntry,
} from '@kumiai/mls'
import {
  asLogPosition,
  type ControlSnapshot,
  controlBatch,
  decodeCommitFrame,
  decodeHandshakeFrame,
  digestAppliedCommit,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  HANDSHAKE_KIND,
} from '@kumiai/rpc'
import { afterEach, expect, test, vi } from 'vitest'

import { deriveEntryKey, sealEntries } from '../src/crypto.js'
import { entryCapability } from '../src/entry-capability.js'
import { decodeStoredValue } from '../src/persistence-codec.js'
import { recoveryTrustFor } from '../src/registry/trust.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import { createRealGroup } from './fixtures/real-group.js'
import { requireValue } from './fixtures/require-value.js'
import {
  memoryModel,
  restoreMemoryControlHandle,
  seedMemoryControlState,
} from './fixtures/sealed-memory-mls.js'
import { createControlCrashHarness } from './fixtures/storage-persistence.js'
import { makeStorageSeed } from './fixtures/storage-seed.js'

const { tagMemoryCommit, decodeMemoryCommit } = (await import(
  new URL('../../rpc/test/fixtures/memory-group-mls.ts', import.meta.url).href
)) as {
  decodeMemoryCommit(commit: Uint8Array): Record<string, unknown> | null
  tagMemoryCommit(commit: Uint8Array, authenticator: Uint8Array): Uint8Array
}

async function foreignHarness(mode: 'double' | 'real-mls', context = false, registryBound = false) {
  const ownership = context ? createAsyncLocalOwnershipContext() : undefined
  if (mode === 'double' && !registryBound)
    return { h: await createControlCrashHarness(mode, undefined, ownership, true, registryBound) }
  if (mode === 'double') {
    const identity = randomIdentity()
    const foreign = randomIdentity()
    const seed = await makeStorageSeed({
      mode,
      id: 'control-crash',
      incarnation: 1,
      epoch: 3,
      identity,
    })
    if (seed.state.state === null) throw new Error('Missing source')
    const state = decodeClientState(seed.state.state)
    if (state === undefined) throw new Error('Invalid source')
    const bundle = await createKeyPackageBundle({ identity: foreign })
    state.ratchetTree.push(undefined, { nodeType: 1, leaf: bundle.publicPackage.leafNode })
    const ledger = [
      ...seed.state.ledger,
      await signLedgerEntry({
        identity,
        entry: {
          type: 'kumiai.role',
          groupID: seed.key.groupID,
          subject: foreign.id,
          value: 'admin',
        },
      }),
    ]
    const source = await restoreMemoryControlHandle({
      state: seedMemoryControlState(state, seed.state.credential, ledger),
      credential: seed.state.credential,
      ledgerEntries: ledger,
    })
    seed.state = {
      ...seed.state,
      state: encodeClientState(source.state),
      ledger,
      epochAuthenticator: source.state.keySchedule.epochAuthenticator,
    }
    seed.trust = recoveryTrustFor(source, seed.key, null)
    return {
      h: await createControlCrashHarness(mode, seed, ownership, true, true),
      foreignDID: foreign.id,
    }
  }
  const real = await createRealGroup(3, 'control-crash')
  const competitor = real.members[0]
  if (competitor === undefined) throw new Error('Missing competitor')
  const role = await signLedgerEntry({
    identity: real.committer.identity,
    entry: {
      type: ROLE_ENTRY_TYPE,
      groupID: 'control-crash',
      subject: competitor.identity.id,
      value: 'admin',
    },
  })
  const granted = await commitLedgerEntries({ group: real.committer.handle, tokens: [role] })
  real.committer.handle = granted.newGroup
  for (const member of real.members) {
    member.slot.install(async () => [role])
    await member.handle.processMessage({ message: granted.commitMessage })
  }
  const handle = real.committer.handle
  const epoch = Number(handle.epoch)
  const seed = await makeStorageSeed({ id: 'control-crash', incarnation: 1, epoch, mode })
  seed.confirmedTranscriptHash = handle.state.groupContext.confirmedTranscriptHash.slice()
  seed.state = {
    ...seed.state,
    state: encodeClientState(handle.state),
    epochAuthenticator: handle.state.keySchedule.epochAuthenticator,
    credential: handle.credential,
    ledger: handle.ledgerTokens,
  }
  seed.trust = {
    ...seed.trust,
    genesisAnchor: encodeGroupAnchor(handle.anchor),
    installed: { ...seed.key, epoch, authenticator: handle.state.keySchedule.epochAuthenticator },
    signerTree: handle.state.ratchetTree,
    registry: handle.registry,
    credential: handle.credential,
    ledger: handle.ledgerTokens,
    spentEpochAuthenticators: [handle.state.keySchedule.epochAuthenticator],
  }
  if (registryBound) seed.trust = recoveryTrustFor(handle, seed.key, null)
  return {
    h: await createControlCrashHarness(mode, seed, ownership, true, registryBound),
    competitor,
  }
}

afterEach(() => vi.useRealTimers())

for (const mode of ['double', 'real-mls'] as const) {
  test(`same-page gap and valid competitor close unknown atomically (${mode})`, async () => {
    const { h, competitor, foreignDID } = await foreignHarness(mode, true, true)
    let unobserve: (() => void) | undefined
    try {
      h.hooks.beforeWelcome = async () => {
        throw new Error('Recipient offline')
      }
      await h.peer.replay()
      const built = await h.build()
      await h.saveBuilt(built.intent, built.slot, built.expected, 'gap-competitor')
      const owed = {
        opID: 'owed-independent',
        welcome: new Uint8Array([4, 2]),
        recipients: ['owed-recipient'],
      }
      await h.control.apply({ putWelcomes: [owed] }, 'owed-gap-competitor')
      const before = await h.control.load()
      expect(before.cursor?.incomplete).not.toBe(true)
      expect(requireValue(before.commitOnce).journal.length).toBeGreaterThan(0)
      expect(requireValue(before.commitOnce).welcome).not.toBeNull()
      const source = await h.restoreHostSender()
      let commit: Uint8Array
      let blob: Uint8Array
      if (mode === 'double') {
        if (foreignDID === undefined) throw new Error('Missing foreign member')
        const token = await signLedgerEntry({
          identity: createFullIdentity({ privateKey: source.state.signaturePrivateKey }),
          entry: {
            type: 'note',
            groupID: h.key.groupID,
            subject: foreignDID,
            value: 'foreign entry',
          },
        })
        const parsed = decodeMemoryCommit(memoryModel(source).buildCommit([token]))
        if (parsed === null) throw new Error('Missing foreign commit')
        commit = tagMemoryCommit(
          new TextEncoder().encode(
            JSON.stringify({ ...parsed, committerDID: foreignDID, signerDID: foreignDID }),
          ),
          source.state.keySchedule.epochAuthenticator,
        )
        const key = await deriveEntryKey({ handle: source })
        blob = sealEntries({ key, entries: encodeLedgerEntries([token]) })
        key.fill(0)
      } else {
        if (competitor === undefined) throw new Error('Missing competitor')
        const token = await signLedgerEntry({
          identity: competitor.identity,
          entry: {
            type: 'note',
            groupID: h.key.groupID,
            subject: competitor.identity.id,
            value: 'valid competitor',
          },
        })
        commit = (await commitLedgerEntries({ group: competitor.handle, tokens: [token] }))
          .commitMessage
        const key = await deriveEntryKey({ handle: source })
        blob = sealEntries({ key, entries: encodeLedgerEntries([token]) })
        key.fill(0)
      }
      const binding = requireValue(controlBatch(h.mls))
      const bridge = vi.spyOn(binding, 'run')
      const checkpoints: Array<ControlSnapshot> = []
      unobserve = requireValue(entryCapability(h.groups)).observe(h.key.groupID, ({ control }) => {
        if (control !== null) checkpoints.push(control)
      })
      h.setControlGap(true)
      const payload = encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({ commit, sealedEntries: blob }),
      })
      const winner = await h.hub.publish({
        topicID: await h.topic(),
        payload,
        senderDID: randomIdentity().id,
        retain: 'log',
      })
      await vi.waitFor(() => expect(bridge).toHaveBeenCalled())
      await Promise.all(bridge.mock.results.map((result) => result.value))
      const after = await h.control.load()
      const consuming = requireValue(checkpoints.find((snapshot) => snapshot.cursor?.incomplete))
      for (const snapshot of [consuming, after]) {
        expect(snapshot.outcomes).toEqual([
          expect.objectContaining({ opID: built.intent.id, kind: 'unknown' }),
        ])
        expect(snapshot.outcomes.some((row) => row.kind === 'lost')).toBe(false)
        expect(snapshot.commitOnce).toBeNull()
        expect(snapshot.operations).toEqual([])
        expect(snapshot.welcomes).toEqual([owed])
        expect(snapshot.cursor).toEqual({
          position: winner.sequenceID,
          epoch: built.slot.epoch + 1,
          incomplete: true,
        })
        expect(snapshot.applied).toMatchObject([
          {
            epoch: built.slot.epoch,
            digest: digestAppliedCommit(commit),
            sequenceID: winner.sequenceID,
            opID: null,
          },
        ])
      }
      expect(await h.mls.readEpoch()).toBe(built.slot.epoch + 1)
      expect(h.observations.ownAdoptions).toBe(0)
      const roster = await h.mls.rosterEntries()
      expect(roster.some((entry) => built.slot.welcome?.recipients.includes(entry.did))).toBe(false)
    } finally {
      unobserve?.()
      await h.fixture.close()
    }
  })

  test.each(['outer', 'inner', 'tamper', 'withheld'] as const)(
    `registry bound failed own copies cannot strand saved retry or Welcome (${mode}, foreign %s)`,
    async (fault) => {
      const { h, competitor, foreignDID } = await foreignHarness(mode, true, true)
      try {
        h.hooks.beforeWelcome = async () => {
          throw new Error('Recipient offline')
        }
        await h.peer.replay()
        const built = await h.build()
        await h.saveBuilt(built.intent, built.slot, built.expected, 'bound-copy')
        const owed = {
          opID: 'owed-independent',
          welcome: new Uint8Array([4, 2]),
          recipients: ['owed-recipient'],
        }
        await h.control.apply({ putWelcomes: [owed] }, 'owed-copy')
        const before = await h.control.load()
        const row = await h.groups.loadState(h.key)
        if (row === null || row.deleted || row.state === null) throw new Error('Missing source')
        const handle = await h.restoreHostSender()
        const key = await deriveEntryKey({ handle })
        const saved = decodeCommitFrame(decodeHandshakeFrame(built.slot.payload).payload)
        let commit: Uint8Array
        let validBlob: Uint8Array = saved.sealedEntries
        if (mode === 'double') {
          if (foreignDID === undefined) throw new Error('Missing foreign member')
          const token = await signLedgerEntry({
            identity: createFullIdentity({ privateKey: handle.state.signaturePrivateKey }),
            entry: {
              type: 'note',
              groupID: h.key.groupID,
              subject: foreignDID,
              value: 'foreign entry',
            },
          })
          const parsed = decodeMemoryCommit(memoryModel(handle).buildCommit([token]))
          if (parsed === null) throw new Error('Missing foreign commit')
          commit = tagMemoryCommit(
            new TextEncoder().encode(
              JSON.stringify({ ...parsed, committerDID: foreignDID, signerDID: foreignDID }),
            ),
            row.epochAuthenticator,
          )
          validBlob = sealEntries({ key, entries: encodeLedgerEntries([token]) })
        } else {
          if (competitor === undefined) throw new Error('Missing foreign member')
          const token = await signLedgerEntry({
            identity: competitor.identity,
            entry: {
              type: 'note',
              groupID: h.key.groupID,
              subject: competitor.identity.id,
              value: 'foreign entry',
            },
          })
          commit = (await commitLedgerEntries({ group: competitor.handle, tokens: [token] }))
            .commitMessage
          validBlob = sealEntries({ key, entries: encodeLedgerEntries([token]) })
        }
        let blob: Uint8Array = validBlob.slice()
        if (fault === 'outer') blob[0] = 255
        if (fault === 'inner') blob = sealEntries({ key, entries: new Uint8Array([255, 0, 0]) })
        if (fault === 'tamper') blob[blob.length - 1] = requireValue(blob[blob.length - 1]) ^ 1
        if (fault === 'withheld') blob = new Uint8Array()
        key.fill(0)
        const binding = controlBatch(h.mls)
        expect(binding).toBeDefined()
        const originalRun = requireValue(binding).run.bind(binding)
        const bridge = vi.spyOn(requireValue(binding), 'run')
        const preparationErrors: Array<unknown> = []
        const preparationResults: Array<unknown> = []
        bridge.mockImplementation((input) =>
          originalRun({
            ...input,
            prepare: async (scope) => {
              const prepare = scope.prepareCommit
              scope.prepareCommit = async (...args) => {
                try {
                  const result = await prepare(...args)
                  preparationResults.push(result)
                  return result
                } catch (error) {
                  preparationErrors.push(error)
                  throw error
                }
              }
              return input.prepare(scope)
            },
          }),
        )
        expect(await h.mls.readCommitHeader(commit)).toMatchObject({
          committerDID: foreignDID ?? competitor?.identity.id,
        })
        const topicID = await h.topic()
        const publish = (sealed: Uint8Array) =>
          h.hub.publish({
            topicID,
            senderDID: randomIdentity().id,
            payload: encodeHandshakeFrame({
              kind: HANDSHAKE_KIND.commit,
              payload: encodeCommitFrame({ commit, sealedEntries: sealed }),
            }),
            retain: 'log',
          })
        const bad = await publish(blob)
        await vi.waitFor(() => expect(bridge).toHaveBeenCalled())
        await Promise.all(bridge.mock.results.map((result) => result.value))
        const after = await h.control.load()
        expect(after.controlHold).toEqual(before.controlHold)
        expect(after.commitOnce).toEqual({
          ...before.commitOnce,
          skipped: true,
          retryForbidden: false,
        })
        expect(after.cursor?.position).toBe(bad.sequenceID)
        expect(after.welcomes).toEqual(before.welcomes)
        expect(after.outcomes).toEqual(before.outcomes)
        expect(await h.groups.loadState(h.key)).toMatchObject({
          state: row.state,
          epoch: row.epoch,
          epochAuthenticator: row.epochAuthenticator,
        })
        bridge.mockClear()
        preparationErrors.length = 0
        await publish(validBlob)
        await vi.waitFor(() => expect(bridge).toHaveBeenCalled())
        await Promise.all(bridge.mock.results.map((result) => result.value))
        expect(preparationErrors).toEqual([])
        expect(preparationResults.at(-1)).toMatchObject({ applied: true })
        expect(await h.groups.loadState(h.key)).toMatchObject({ epoch: row.epoch + 1 })
        expect((await h.control.load()).welcomes).toContainEqual(owed)
      } finally {
        await h.fixture.close()
      }
    },
  )
  test.each([false, true])(
    `valid consumption after a copy skip closes unknown and preserves owed obligations (${mode}, context=%s)`,
    async (context) => {
      const h = await createControlCrashHarness(
        mode,
        undefined,
        context ? createAsyncLocalOwnershipContext() : undefined,
        true,
      )
      try {
        await h.peer.resync()
        vi.useFakeTimers()
        const submit = h.hub.publish.bind(h.hub)
        vi.spyOn(h.hub, 'publish').mockRejectedValue(new Error('hub unavailable'))
        const built = await h.build()
        await h.saveBuilt(built.intent, built.slot, built.expected, 'saved')
        const owed = {
          opID: 'independent-welcome',
          welcome: new Uint8Array([3, 2, 1]),
          recipients: ['guest'],
        }
        await h.control.apply({ putWelcomes: [owed] }, 'independent-obligation')
        const frame = decodeCommitFrame(decodeHandshakeFrame(built.slot.payload).payload)
        await submit({
          topicID: await h.topic(),
          senderDID: h.localDID,
          retain: 'log',
          payload: encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.commit,
            payload: encodeCommitFrame({
              commit: frame.commit,
              sealedEntries: new Uint8Array([99]),
            }),
          }),
        })
        await h.controlWalk.walkCommits()
        expect((await h.control.load()).welcomes).toEqual([owed])
        await submit({
          topicID: await h.topic(),
          senderDID: h.localDID,
          retain: 'log',
          payload: built.slot.payload,
        })
        await h.controlWalk.walkCommits()
        expect(await h.control.load()).toMatchObject({
          commitOnce: null,
          welcomes: [owed],
          outcomes: expect.arrayContaining([
            expect.objectContaining({ opID: built.slot.opID, kind: 'unknown' }),
          ]),
        })
        expect(h.observations.ownAdoptions).toBe(1)
        const reopened = await h.reopen()
        try {
          expect((await reopened.control.load()).welcomes).toEqual([owed])
          await reopened.peer.replay()
          await vi.waitFor(async () => expect((await reopened.control.load()).welcomes).toEqual([]))
          expect(h.observations.welcomeDeliveries).toBe(1)
        } finally {
          await reopened.close()
        }
      } finally {
        await h.close()
        await h.fixture.close()
      }
    },
  )

  test.each(
    [false, true].flatMap((context) =>
      ['own', 'foreign'].flatMap((owner) =>
        [false, true].flatMap((restart) =>
          ['corrupt', 'withheld', 'malformed', 'version', 'reference'].map((failure) => ({
            context,
            owner,
            restart,
            failure,
          })),
        ),
      ),
    ),
  )(
    `unreadable own and foreign copies preserve live invite material across restart (${mode}, $owner, $failure, restart=$restart, context=$context)`,
    async ({ owner, failure, restart, context }) => {
      const { h, competitor } =
        owner === 'foreign'
          ? await foreignHarness(mode, context)
          : {
              h: await createControlCrashHarness(
                mode,
                undefined,
                context ? createAsyncLocalOwnershipContext() : undefined,
                true,
              ),
              competitor: undefined,
            }
      try {
        await h.peer.resync()
        vi.useFakeTimers()
        const submit = h.hub.publish.bind(h.hub)
        const publish = vi.spyOn(h.hub, 'publish').mockRejectedValue(new Error('hub unavailable'))
        const built = await h.build()
        expect(await h.saveBuilt(built.intent, built.slot, built.expected, 'saved')).toBe('saved')
        const saved = built.slot
        const before = await h.control.load()
        expect(saved.welcome).not.toBeNull()
        const row = await h.groups.loadState(h.key)
        if (row === null || row.deleted || row.state === null) throw new Error('Missing source')
        const state = decodeClientState(row.state)
        if (state === undefined) throw new Error('Invalid source')
        const handle = await (mode === 'double' ? restoreMemoryControlHandle : restoreGroup)({
          state,
          credential: row.credential,
          ledgerEntries: row.ledger,
        })
        const key = await deriveEntryKey({ handle })
        const frame = decodeCommitFrame(decodeHandshakeFrame(saved.payload).payload)
        let blob: Uint8Array = frame.sealedEntries.slice()
        if (failure === 'corrupt') blob[blob.length - 1] = (blob[blob.length - 1] ?? 0) ^ 1
        else if (failure === 'withheld') blob = new Uint8Array()
        else if (failure === 'malformed')
          blob = sealEntries({ key, entries: new Uint8Array([1, 1]) })
        else if (failure === 'version') blob = new Uint8Array([99])
        else blob = sealEntries({ key, entries: encodeLedgerEntries([]) })
        key.fill(0)
        let delivered = frame.commit
        if (owner === 'foreign') {
          if (competitor === undefined) {
            const parsed = decodeMemoryCommit(frame.commit)
            if (parsed === null) throw new Error('Missing memory commit')
            delivered = tagMemoryCommit(
              new TextEncoder().encode(
                JSON.stringify({
                  ...parsed,
                  committerDID: 'foreign-member',
                  signerDID: 'foreign-member',
                }),
              ),
              row.epochAuthenticator,
            )
          } else {
            const token = await signLedgerEntry({
              identity: competitor.identity,
              entry: {
                type: 'note',
                groupID: h.key.groupID,
                subject: competitor.identity.id,
                value: 'foreign entry',
              },
            })
            delivered = (await commitLedgerEntries({ group: competitor.handle, tokens: [token] }))
              .commitMessage
          }
        }
        const occurrence = await submit({
          senderDID: randomIdentity().id,
          topicID: await h.topic(),
          retain: 'log',
          payload: encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.commit,
            payload: encodeCommitFrame({ commit: delivered, sealedEntries: blob }),
          }),
        })
        await h.controlWalk.walkCommits()
        const skipped = await h.control.load()
        expect(skipped.commitOnce?.retryForbidden).toBe(false)
        expect(skipped.commitOnce).toMatchObject({
          ...saved,
          expectedHead: occurrence.sequenceID,
          skipped: true,
          retryForbidden: false,
        })
        expect(skipped.cursor?.position).toBe(occurrence.sequenceID)
        expect(skipped.cursor?.stranded).not.toBe(true)
        expect(skipped.strand).toBeNull()
        expect(skipped.controlHold).toBeNull()
        expect(skipped.outcomes).toEqual(before.outcomes)
        expect(h.observations.ownAdoptions).toBe(0)
        expect(await h.groups.loadState(h.key)).toMatchObject({
          state: row.state,
          epoch: row.epoch,
          epochAuthenticator: row.epochAuthenticator,
        })
        const current = restart ? await h.reopen() : h
        try {
          expect((await current.control.load()).commitOnce).toEqual(skipped.commitOnce)
          const builds = h.observations.builds
          publish.mockImplementation(submit)
          if (restart) await current.peer.replay()
          else await current.controlWalk.stepOperation(saved.opID)
          expect(h.publications).toContainEqual(
            expect.objectContaining({
              payload: saved.payload,
              publishID: saved.publishID,
              expectedHead: occurrence.sequenceID,
            }),
          )
          await current.controlWalk.walkCommits()
          const consumed = await current.control.load()
          expect(consumed.commitOnce).toBeNull()
          expect(consumed.outcomes).toContainEqual(
            expect.objectContaining({ opID: saved.opID, kind: 'unknown' }),
          )
          expect(consumed.welcomes).toEqual([])
          expect(h.observations.builds).toBe(builds)
          expect(h.observations.ownAdoptions).toBe(1)
          expect(h.observations.welcomeDeliveries).toBe(0)
        } finally {
          await current.close()
        }
      } finally {
        await h.close()
        await h.fixture.close()
      }
    },
  )

  test.each(
    [false, true].flatMap((context) =>
      ['ahead', 'retention-gap', 'unprocessable-gap', 'held-ahead'].flatMap((reason) =>
        [false, true].map((incomplete) => ({ reason, incomplete, context })),
      ),
    ),
  )(
    `legacy delivery-stranded cursor resumes valid own consumption without advancing capture (${mode}, $reason, incomplete=$incomplete, context=$context)`,
    async ({ reason, incomplete, context }) => {
      const h = await createControlCrashHarness(
        mode,
        undefined,
        context ? createAsyncLocalOwnershipContext() : undefined,
        true,
      )
      try {
        await h.peer.resync()
        vi.useFakeTimers()
        const built = await h.build()
        await h.saveBuilt(built.intent, built.slot, built.expected, 'saved')
        await h.control.apply(
          {
            cursor: {
              position: null,
              epoch: built.slot.epoch,
              stranded: true,
              ...(incomplete ? { incomplete: true } : {}),
            },
            strand: {
              reason: (reason === 'held-ahead' ? 'ahead' : reason) as
                | 'ahead'
                | 'retention-gap'
                | 'unprocessable-gap',
            },
            ...(reason === 'held-ahead'
              ? {
                  controlHold: {
                    reason: 'unsupported-version' as const,
                    position: asLogPosition('000000000000'),
                  },
                }
              : {}),
          },
          'legacy-delivery-strand',
        )
        const reopened = await h.reopen()
        try {
          const occurrence = await h.hub.publish({
            topicID: await reopened.topic(),
            senderDID: h.localDID,
            retain: 'log',
            payload: built.slot.payload,
          })
          await reopened.controlWalk.walkCommits()
          const after = await reopened.control.load()
          if (reason === 'unprocessable-gap' || reason === 'held-ahead') {
            expect(after.cursor?.stranded).toBe(true)
            expect(after.commitOnce).toEqual(built.slot)
          } else {
            expect(after.strand).toBeNull()
            expect(after.cursor).toMatchObject({
              position: occurrence.sequenceID,
              epoch: built.slot.epoch + 1,
            })
            expect(after.commitOnce).toBeNull()
            expect(after.outcomes).toContainEqual(
              expect.objectContaining({ opID: built.slot.opID, kind: 'unknown' }),
            )
            expect(after.welcomes).toEqual([])
          }
        } finally {
          await reopened.close()
        }
        const again = await h.reopen()
        expect((await again.control.load()).cursor?.stranded).toBe(
          reason === 'unprocessable-gap' || reason === 'held-ahead' ? true : undefined,
        )
        await again.close()
      } finally {
        await h.close()
        await h.fixture.close()
      }
    },
  )

  test.each([false, true])(
    `copy skip cursor and coverage roll back together (${mode}, context=%s)`,
    async (context) => {
      const h = await createControlCrashHarness(
        mode,
        undefined,
        context ? createAsyncLocalOwnershipContext() : undefined,
        true,
      )
      try {
        await h.peer.resync()
        vi.useFakeTimers()
        const submit = h.hub.publish.bind(h.hub)
        vi.spyOn(h.hub, 'publish').mockRejectedValue(new Error('hub unavailable'))
        const built = await h.build()
        await h.saveBuilt(built.intent, built.slot, built.expected, 'saved')
        const frame = decodeCommitFrame(decodeHandshakeFrame(built.slot.payload).payload)
        const occurrence = await submit({
          topicID: await h.topic(),
          senderDID: h.localDID,
          retain: 'log',
          payload: encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.commit,
            payload: encodeCommitFrame({
              commit: frame.commit,
              sealedEntries: new Uint8Array([99]),
            }),
          }),
        })
        const before = await h.control.load()
        h.fixture.onPhase('work', () => {
          throw new Error('rollback copy skip')
        })
        await expect(h.controlWalk.walkCommits()).rejects.toThrow('rollback copy skip')
        expect(await h.control.load()).toEqual(before)
        expect(h.observations.ownAdoptions).toBe(0)
        expect(h.observations.welcomeDeliveries).toBe(0)
        let atomicSeal = false
        h.fixture.observeCodec((kind, namespace, bytes) => {
          if (kind !== 'seal' || namespace !== 'control') return
          const { snapshot } = decodeStoredValue(bytes) as { snapshot: ControlSnapshot }
          if (snapshot.cursor?.position !== occurrence.sequenceID) return
          expect(snapshot.commitOnce).toMatchObject({
            ...built.slot,
            skipped: true,
            retryForbidden: false,
          })
          atomicSeal = true
        })
        await h.controlWalk.walkCommits()
        expect(atomicSeal).toBe(true)
        expect(await h.control.load()).toMatchObject({
          cursor: { position: asLogPosition(occurrence.sequenceID) },
          commitOnce: { ...built.slot, skipped: true, retryForbidden: false },
        })
      } finally {
        await h.close()
        await h.fixture.close()
      }
    },
  )
}
