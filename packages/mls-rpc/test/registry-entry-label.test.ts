import { commitLedgerEntries, signLedgerEntry } from '@kumiai/mls'
import { asLogPosition, controlBatch, encodeLedgerEntries } from '@kumiai/rpc'
import { expect, test } from 'vitest'

import { createGroupCrypto, ENTRY_SEAL_LABEL } from '../src/crypto.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import { createRealGroup, testHandleAccess } from './fixtures/real-group.js'
import { createRegistryFixture } from './fixtures/registry.js'
import { registryHandle } from './fixtures/registry-welcome.js'
import { memoryModel } from './fixtures/sealed-memory-mls.js'

const modes = (['real-mls', 'double'] as const).flatMap((mode) =>
  [false, true].map((context) => ({ mode, context })),
)
const entryLabel = 'host-entries'

async function fixture(mode: 'real-mls' | 'double', context: boolean) {
  const group = await createRealGroup(1, crypto.randomUUID())
  const local = group.members[0]
  if (local === undefined) throw new Error('Missing local member')
  const f = await createRegistryFixture({
    mode,
    setup: 'empty',
    groupID: local.handle.groupID,
    identity: local.identity,
    options: { resolveLedgerEntries: local.slot.resolve },
    backgroundMaintenance: 'gated',
    ownershipContext: context ? createAsyncLocalOwnershipContext() : undefined,
  })
  for (const member of [group.committer, local]) {
    member.handle = await registryHandle({
      mode,
      handle: member.handle,
      options: { ...f.environment.options, resolveLedgerEntries: member.slot.resolve },
    })
  }
  const key = await f.registry.seed(local.handle, { packageUse: await f.packageUse() })
  const access = await f.registry.access(key.groupID)
  const params = {
    registry: f.registry,
    key,
    recovery: f.environment,
    identity: f.identity,
    entrySlot: local.slot,
    target: { targetID: 'hub', topicID: 'registry-entry-label' },
  }
  return { group, f, key, access, params }
}

test.each(modes.flatMap((mode) => ['ordinary', 'batched'].map((path) => ({ ...mode, path }))))(
  '$path commit honours the registry MLS label without registry crypto ($mode, context=$context)',
  async ({ mode, context, path }) => {
    const { group, f, key, params } = await fixture(mode, context)
    try {
      const author = group.committer
      const token = await signLedgerEntry({
        identity: author.identity,
        entry: {
          type: 'note',
          groupID: key.groupID,
          subject: author.identity.id,
          value: 'explicit registry MLS label',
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
      const entries = encodeLedgerEntries([token])
      const { sealed } = await sender.sealEntries(entries)
      expect(await sender.openEntries(sealed), 'calibrate the valid custom-label blob').toEqual(
        entries,
      )
      const mls = await createRegistryGroupMLS({ ...params, entryLabel })
      const input = {
        senderDID: author.identity.id,
        sealedEntries: sealed,
        adoption: (staged: { epochAfter: number }) => ({
          mutationID: crypto.randomUUID(),
          changes: { cursor: { position: asLogPosition('01'), epoch: staged.epochAfter } },
        }),
      }
      const apply = async () => {
        if (path === 'ordinary') return mls.processCommit({ commit, context: input })
        const batch = controlBatch(mls)
        if (batch === undefined) throw new Error('Missing control batch')
        return (
          await batch.run({
            source: 'registry-entry-label',
            prepare: (scope) => scope.prepareCommit({ commit, context: input }),
          })
        ).value
      }
      await expect(
        apply(),
        'valid named-entry commit applies with the explicit MLS label',
      ).resolves.toMatchObject({ applied: true, advanced: true })
      expect(await f.device.groups.loadState(key)).toMatchObject({
        ledger: expect.arrayContaining([token]),
      })
      expect((await f.device.groups.ports(key).control.load()).cursor).toMatchObject({
        position: '01',
      })
    } finally {
      await f.close()
    }
  },
)

test.each(
  modes.flatMap((mode) =>
    (['mls', 'crypto'] as const).flatMap((first) =>
      (['mls', 'crypto'] as const).flatMap((second) =>
        (['explicit', 'default-first', 'default-second'] as const).map((labels) => ({
          ...mode,
          first,
          second,
          labels,
        })),
      ),
    ),
  ),
)(
  '$second construction refuses a conflicting registry label after $first ($mode, context=$context, $labels)',
  async ({ mode, context, first, second, labels }) => {
    const { f, access, params } = await fixture(mode, context)
    try {
      const firstLabel = labels === 'default-first' ? undefined : entryLabel
      const secondLabel = labels === 'default-second' ? undefined : 'other-entries'
      const construct = (kind: 'mls' | 'crypto', label?: string) =>
        kind === 'mls'
          ? createRegistryGroupMLS({ ...params, entryLabel: label })
          : createGroupCrypto({ access, entryLabel: label })
      await construct(first, firstLabel)
      if (second === 'mls') {
        await expect(
          construct(second, secondLabel),
          'conflicting MLS construction rejects with TypeError',
        ).rejects.toBeInstanceOf(TypeError)
      } else {
        expect(
          () => construct(second, secondLabel),
          'conflicting crypto construction throws TypeError',
        ).toThrow(TypeError)
      }
      // An omitted label registers the default, and an identical explicit label remains valid.
      await construct(second, firstLabel ?? ENTRY_SEAL_LABEL)
      await construct(first, firstLabel)
    } finally {
      await f.close()
    }
  },
)
