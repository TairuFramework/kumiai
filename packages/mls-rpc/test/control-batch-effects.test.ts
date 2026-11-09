import { commitKeyRotation, commitLedgerEntries, signLedgerEntry } from '@kumiai/mls'
import type { CommitContext, ReadyControlScope } from '@kumiai/rpc'
import {
  asLogPosition,
  controlBatch,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  HANDSHAKE_KIND,
  UnsupportedLedgerEntriesVersionError,
} from '@kumiai/rpc'
import type { ConformanceCommitContext } from '@kumiai/rpc-conformance'
import { afterEach, expect, test, vi } from 'vitest'

import { prepareControlOccurrence } from '../../rpc/lib/control-prepare.js'
import * as entryCrypto from '../src/crypto.js'
import { createGroupCrypto } from '../src/crypto.js'
import { entryCapability } from '../src/entry-capability.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { sealDeliveredEntries } from './fixtures/delivered-entries.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import { bareTestHandle, testHandleAccess } from './fixtures/real-group.js'
import { registryFixtureObserveRestoredControl } from './fixtures/registry.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'
import { memoryModel } from './fixtures/sealed-memory-mls.js'

afterEach(() => vi.restoreAllMocks())

for (const mode of ['real-mls', 'double'] as const) {
  test(`buffered control opens new ledger bodies with a custom entry label (${mode})`, async () => {
    const entryLabel = 'custom-control-entries'
    const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
      backgroundMaintenance: 'gated',
      entryLabel,
    })
    try {
      const f = group.fixture()
      const author = group.group.committer
      const local = group.group.members[0]
      if (local === undefined) throw new Error('Missing local member')
      const token = await signLedgerEntry({
        identity: author.identity,
        entry: {
          type: 'note',
          groupID: group.key.groupID,
          subject: author.identity.id,
          value: 'custom label',
        },
      })
      const commit =
        mode === 'double'
          ? memoryModel(author.handle).buildCommit([token])
          : (await commitLedgerEntries({ group: author.handle, tokens: [token] })).commitMessage
      const sender = createGroupCrypto({
        access: testHandleAccess({ handle: () => author.handle, adopt: async () => {} }),
        entryLabel,
      })
      const receiver = createGroupCrypto({ access: group.access(), entryLabel })
      const entries = encodeLedgerEntries([token])
      const { sealed } = await sender.sealEntries(entries)
      await expect(receiver.openEntries(sealed)).resolves.toEqual(entries)
      const mls = await createRegistryGroupMLS({
        entryLabel,
        registry: f.registry,
        key: group.key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: local.slot,
        target: { targetID: 'hub', topicID: 'commits' },
      })
      const binding = controlBatch(mls)
      if (binding === undefined) throw new Error('Missing control batch')
      await expect(
        binding.run({
          source: 'custom-entry-label',
          prepare: async (scope) =>
            scope.prepareCommit({
              commit,
              context: {
                sealedEntries: sealed,
                adoption: (staged) => ({
                  mutationID: crypto.randomUUID(),
                  changes: { cursor: { position: asLogPosition('01'), epoch: staged.epochAfter } },
                }),
              },
            }),
        }),
      ).resolves.toMatchObject({ value: { applied: true } })
      expect(await f.device.groups.loadState(group.key)).toMatchObject({
        epoch: group.access().epoch(),
        ledger: expect.arrayContaining([token]),
      })
    } finally {
      await group.close()
    }
  })

  test.each(['commit', 'entries-outer', 'entries-inner'] as const)(
    `selected unsupported %s version preserves the upgrade diagnostic (${mode})`,
    async (kind) => {
      const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
        backgroundMaintenance: 'gated',
      })
      try {
        const f = group.fixture()
        const author = group.group.committer
        const local = group.group.members[0]
        if (local === undefined) throw new Error('Missing local member')
        const token = await signLedgerEntry({
          identity: author.identity,
          entry: {
            type: 'note',
            groupID: group.key.groupID,
            subject: author.identity.id,
            value: 'versioned',
          },
        })
        const commit =
          mode === 'double'
            ? memoryModel(author.handle).buildCommit([token])
            : (await commitLedgerEntries({ group: author.handle, tokens: [token] })).commitMessage
        const cryptoPort = createGroupCrypto({
          access: testHandleAccess({
            handle: () => author.handle,
            adopt: async () => {},
          }),
        })
        const entries = encodeLedgerEntries([token])
        if (kind === 'entries-inner') entries[0] = 255
        const { sealed } = await cryptoPort.sealEntries(entries)
        if (kind === 'entries-outer') sealed[0] = 255
        const inner = encodeCommitFrame({ commit, sealedEntries: sealed })
        if (kind === 'commit') inner[0] = 255
        const payload = encodeHandshakeFrame({ kind: HANDSHAKE_KIND.commit, payload: inner })
        const mls = await createRegistryGroupMLS({
          registry: f.registry,
          key: group.key,
          recovery: f.environment,
          identity: f.identity,
          entrySlot: local.slot,
          target: { targetID: 'hub', topicID: 'commits' },
        })
        const binding = controlBatch(mls)
        if (binding === undefined) throw new Error('Missing control batch')
        const result = await binding.run({
          source: 'unsupported-version',
          prepare: (scope) =>
            prepareControlOccurrence({
              scope,
              page: {
                topicID: 'commits',
                after: null,
                generation: 0,
                result: {
                  messages: [
                    {
                      topicID: 'commits',
                      sequenceID: '01',
                      senderDID: author.identity.id,
                      payload,
                    },
                  ],
                  head: '01',
                  oldest: '01',
                  gap: false,
                },
              },
              index: 0,
              localDID: f.identity.id,
              ownCommitDigest: () => null,
              adoption: () => () => {
                throw new Error('Unsupported commit cannot adopt')
              },
              newID: () => crypto.randomUUID(),
            }),
        })
        expect(result.value).toMatchObject({
          consumed: true,
          diagnostic: { kind: 'unknown-version' },
        })
        expect(result.control.cursor?.position).toBe('01')
        expect(result.control.strand).toBeNull()
        expect(result.control.controlHold).toBeNull()
      } finally {
        await group.close()
      }
    },
  )

  test(`selected ledger notifications are discarded on preparation failure (${mode})`, async () => {
    const notices = vi.fn()
    const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
      backgroundMaintenance: 'gated',
      options: { onLedgerEntries: notices },
    })
    try {
      const f = group.fixture()
      const author = group.group.committer
      const local = group.group.members[0]
      if (local === undefined) throw new Error('Missing local member')
      const token = await signLedgerEntry({
        identity: author.identity,
        entry: {
          type: 'note',
          groupID: group.key.groupID,
          subject: author.identity.id,
          value: 'buffer me',
        },
      })
      const commit =
        mode === 'double'
          ? memoryModel(author.handle).buildCommit([token])
          : (await commitLedgerEntries({ group: author.handle, tokens: [token] })).commitMessage
      const mls = await createRegistryGroupMLS({
        registry: f.registry,
        key: group.key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: local.slot,
        target: { targetID: 'hub', topicID: 'commits' },
      })
      const binding = controlBatch(mls)
      if (binding === undefined) throw new Error('Missing control binding')
      const before = await f.device.groups.loadState(group.key)
      const control = await f.device.groups.ports(group.key).control.load()
      notices.mockClear()
      await expect(
        binding.run({
          source: 'failed-notification',
          prepare: async (scope) => {
            expect(
              await scope.prepareCommit({
                commit,
                context: {
                  sealedEntries: await sealDeliveredEntries(author.handle, [token]),
                },
              }),
            ).toMatchObject({ applied: true })
            throw new Error('after processCommit')
          },
        }),
      ).rejects.toThrow('after processCommit')
      expect(notices).not.toHaveBeenCalled()
      expect(await f.device.groups.loadState(group.key)).toEqual(before)
      expect(await f.device.groups.ports(group.key).control.load()).toEqual(control)
    } finally {
      await group.close()
    }
  })

  test(`selected ledger notifications wait for commit proof and fire once (${mode})`, async () => {
    const notices = vi.fn()
    const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
      backgroundMaintenance: 'gated',
      options: { onLedgerEntries: notices },
    })
    let release: (() => void) | undefined
    try {
      const f = group.fixture()
      const author = group.group.committer
      const local = group.group.members[0]
      if (local === undefined) throw new Error('Missing local member')
      const token = await signLedgerEntry({
        identity: author.identity,
        entry: {
          type: 'note',
          groupID: group.key.groupID,
          subject: author.identity.id,
          value: 'prove me',
        },
      })
      const commit =
        mode === 'double'
          ? memoryModel(author.handle).buildCommit([token])
          : (await commitLedgerEntries({ group: author.handle, tokens: [token] })).commitMessage
      const mls = await createRegistryGroupMLS({
        registry: f.registry,
        key: group.key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: local.slot,
        target: { targetID: 'hub', topicID: 'commits' },
      })
      const binding = controlBatch(mls)
      if (binding === undefined) throw new Error('Missing control binding')
      notices.mockClear()
      const capability = entryCapability(f.device.groups)
      if (capability === null) throw new Error('Missing capability')
      const run = capability.run.bind(capability)
      vi.spyOn(capability, 'run').mockImplementationOnce((request, ...args) =>
        run({ ...request, mutationID: 'notification-proof' }, ...args),
      )
      f.armWorkFault('notification-proof', 'commit-then-reject')
      const proof = f.holdProof('notification-proof')
      release = proof.release
      const applied = binding.run({
        source: 'proven-notification',
        prepare: async (scope) => {
          const result = await scope.prepareCommit({
            commit,
            context: {
              sealedEntries: await sealDeliveredEntries(author.handle, [token]),
              adoption: (staged) => ({
                mutationID: 'notification-proof',
                changes: { cursor: { position: asLogPosition('01'), epoch: staged.epochAfter } },
              }),
            },
          })
          expect(result.applied).toBe(true)
          return result
        },
      })
      await Promise.race([
        proof.started,
        applied.then(() => {
          throw new Error('Proof was not held')
        }),
      ])
      expect(notices).not.toHaveBeenCalled()
      release()
      release = undefined
      expect((await applied).value.applied).toBe(true)
      expect(notices).toHaveBeenCalledTimes(1)
      expect(notices.mock.calls[0]?.[0]).toMatchObject([
        { entry: { type: 'note', value: 'prove me' } },
      ])
    } finally {
      release?.()
      await group.close()
    }
  })
}

test.each(['real-mls', 'double'] as const)(
  'commit contexts expose data without entry callbacks (%s)',
  async (mode) => {
    const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
      backgroundMaintenance: 'gated',
    })
    try {
      const f = group.fixture()
      const local = group.group.members[0]
      if (local === undefined) throw new Error('Missing member')
      const mls = await createRegistryGroupMLS({
        registry: f.registry,
        key: group.key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: local.slot,
        target: { targetID: 'hub', topicID: 'contexts' },
      })
      const batch = controlBatch(mls)
      if (batch === undefined) throw new Error('Missing batch')
      await batch.run({
        source: 'context-shape',
        prepare: async (scope) => {
          expect(scope, 'entry opening belongs to the private application body').not.toHaveProperty(
            'openEntries',
          )
        },
      })
    } finally {
      await group.close()
    }
  },
)

test.each(['real-mls', 'double'] as const)(
  'delivered entries open lazily with unchanged refusal policy (%s)',
  async (mode) => {
    const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
      backgroundMaintenance: 'gated',
    })
    try {
      const f = group.fixture()
      const author = group.group.committer
      const local = group.group.members[0]
      if (local === undefined) throw new Error('Missing member')
      const token = await signLedgerEntry({
        identity: author.identity,
        entry: {
          type: 'note',
          groupID: group.key.groupID,
          subject: author.identity.id,
          value: 'lazy',
        },
      })
      const foreign =
        mode === 'double'
          ? memoryModel(author.handle).buildCommit([token])
          : (await commitLedgerEntries({ group: author.handle, tokens: [token] })).commitMessage
      const own =
        mode === 'double'
          ? memoryModel(local.handle).buildCommit([])
          : (await commitKeyRotation(local.handle)).commitMessage
      const empty =
        mode === 'double'
          ? memoryModel(author.handle).buildCommit([])
          : (await commitKeyRotation(author.handle)).commitMessage
      const sender = createGroupCrypto({
        access: testHandleAccess({ handle: () => author.handle, adopt: async () => {} }),
      })
      const { sealed } = await sender.sealEntries(encodeLedgerEntries([token]))
      const mls = await createRegistryGroupMLS({
        registry: f.registry,
        key: group.key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: local.slot,
        target: { targetID: 'hub', topicID: 'lazy' },
      })
      let derives = 0
      const opens = vi.spyOn(entryCrypto, 'openEntries')
      let failure: Error | undefined
      registryFixtureObserveRestoredControl(f, (handle) => {
        const native = handle.exportSecret.bind(handle)
        handle.exportSecret = async (...args) => {
          if (args[0].label === 'kumiai/ledger-entries/v1') {
            derives++
            if (failure !== undefined) throw failure
          }
          return native(...args)
        }
      })
      const rollback = new Error('discard calibration')
      const batch = controlBatch(mls)
      if (batch === undefined) throw new Error('Missing batch')
      const trial = async (commit: Uint8Array, blob?: Uint8Array, applied = true) => {
        await batch
          .run({
            source: 'lazy-trial',
            prepare: async (scope) => {
              expect(
                await scope.prepareCommit({ commit, context: { sealedEntries: blob } }),
              ).toMatchObject({
                applied,
              })
              throw rollback
            },
          })
          .catch((error) => {
            if (error !== rollback) throw error
          })
      }
      await trial(foreign, sealed)
      expect(derives, 'valid same-adapter control calibrates entry derivation').toBe(1)
      expect(opens).toHaveBeenCalledTimes(mode === 'double' ? 2 : 1)
      opens.mockClear()
      derives = 0
      await trial(own, sealed, false)
      await trial(empty, sealed)
      const held = author.handle.ledgerTokens[0]
      if (held === undefined) throw new Error('Missing held ledger body')
      const satisfied =
        mode === 'double'
          ? memoryModel(author.handle).buildCommit([held])
          : (
              await commitLedgerEntries({
                group: await bareTestHandle(author.handle),
                tokens: [held],
              })
            ).commitMessage
      await trial(satisfied, new Uint8Array([255]))
      expect(opens).not.toHaveBeenCalled()
      expect(derives, 'own-policy and no-entry commits never derive').toBe(0)
      const before = await f.device.groups.loadState(group.key)
      await expect(mls.processCommit({ commit: foreign, context: {} })).rejects.toMatchObject({
        name: 'MissingLedgerEntriesError',
      })
      const wrong = await sender.sealEntries(encodeLedgerEntries(['not-the-named-token']))
      await expect(
        mls.processCommit({ commit: foreign, context: { sealedEntries: wrong.sealed } }),
      ).rejects.toMatchObject({ name: 'MissingLedgerEntriesError' })
      await expect(
        mls.processCommit({ commit: foreign, context: { sealedEntries: new Uint8Array([1]) } }),
      ).rejects.toMatchObject({ name: 'MissingLedgerEntriesError' })
      const version = sealed.slice()
      version[0] = 255
      await expect(
        mls.processCommit({ commit: foreign, context: { sealedEntries: version } }),
      ).rejects.toBeInstanceOf(UnsupportedLedgerEntriesVersionError)
      failure = new Error('provider identity')
      await expect(
        mls.processCommit({ commit: foreign, context: { sealedEntries: sealed } }),
      ).rejects.toBe(failure)
      failure = undefined
      expect(await f.device.groups.loadState(group.key)).toEqual(before)
      const control = await f.device.groups.ports(group.key).control.load()
      expect(control.strand).toBeNull()
      expect(control.controlHold).toBeNull()
      await expect(
        mls.processCommit({ commit: foreign, context: { sealedEntries: sealed } }),
      ).resolves.toMatchObject({
        applied: true,
      })
      derives = 0
      await expect(
        mls.processCommit({ commit: foreign, context: { sealedEntries: sealed } }),
      ).resolves.toMatchObject({
        applied: false,
      })
      expect(derives, 'wrong-epoch copies never derive').toBe(0)
    } finally {
      await group.close()
    }
  },
)

// These rejected members must remain absent from the public and independent port types.
function contextTypeBoundary(scope: ReadyControlScope) {
  const data = { sealedEntries: new Uint8Array() } satisfies CommitContext
  const mirror: ConformanceCommitContext = data
  // @ts-expect-error Entry callbacks are not part of the delivered data context.
  const callback: CommitContext = { resolveLedgerEntries: async () => [] }
  // @ts-expect-error Independent mirrors must reject the same callback escape.
  const mirrorCallback: ConformanceCommitContext = { resolveLedgerEntries: async () => [] }
  // @ts-expect-error Batch entry opening is private to the application body.
  scope.openEntries
  return { mirror, callback, mirrorCallback }
}
void contextTypeBoundary

test.each([false, true])(
  'post-commit batch exports retain the guarded provider (context=%s)',
  async (context) => {
    const group = await createRegistryCryptoGroup('real-mls', crypto.randomUUID(), 2, {
      backgroundMaintenance: 'gated',
      ownershipContext: context ? createAsyncLocalOwnershipContext() : undefined,
    })
    try {
      const f = group.fixture()
      const local = group.group.members[0]
      if (local === undefined) throw new Error('Missing local')
      const author = group.group.committer
      const token = await signLedgerEntry({
        identity: author.identity,
        entry: {
          type: 'note',
          groupID: group.key.groupID,
          subject: author.identity.id,
          value: 'post-commit provider',
        },
      })
      const commit = (await commitLedgerEntries({ group: author.handle, tokens: [token] }))
        .commitMessage
      const sealedEntries = await sealDeliveredEntries(author.handle, [token])
      const mls = await createRegistryGroupMLS({
        registry: f.registry,
        key: group.key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: local.slot,
        target: { targetID: 'hub', topicID: 'batch-provider' },
      })
      const capability = entryCapability(f.device.groups)
      if (capability === null) throw new Error('Missing capability')
      let exporting = false
      let checked = 0
      registryFixtureObserveRestoredControl(f, (handle) => {
        const suite = handle.context.cipherSuite
        handle.context.cipherSuite = {
          ...suite,
          kdf: {
            ...suite.kdf,
            expand: async (...args) => {
              if (exporting) {
                checked++
                expect(
                  () => capability.assertRoot(),
                  'staged handles keep provider callback restrictions',
                ).toThrow()
              }
              return suite.kdf.expand(...args)
            },
          },
        }
      })
      const batch = controlBatch(mls)
      if (batch === undefined) throw new Error('Missing batch')
      await batch.run({
        source: 'post-commit-export',
        prepare: async (scope) => {
          expect(await scope.prepareCommit({ commit, context: { sealedEntries } })).toMatchObject({
            applied: true,
          })
          exporting = true
          try {
            expect(await scope.exportSecret({ label: 'post-commit-topic' })).toMatchObject({
              secret: expect.any(Uint8Array),
            })
          } finally {
            exporting = false
          }
        },
      })
      expect(checked).toBeGreaterThan(0)
    } finally {
      await group.close()
    }
  },
)
