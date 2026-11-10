import { randomIdentity } from '@kokuin/token'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  createLastResortKeyPackageBundle,
  type GroupHandle,
} from '@kumiai/mls'
import { openWelcome } from '@kumiai/mls-hub'
import type { ConformanceWelcomeRestoreFixture } from '@kumiai/rpc-conformance'
import { expect } from 'vitest'

import type { PackageUse } from '../../src/persistence-types.js'
import { createDevicePackages, provisionDevicePackage } from './device-packages.js'
import { createRegistryFixture, type RegistryFixture } from './registry.js'
import { fixtureDeviceCleanup } from './registry-restoration.js'
import { registryHandle } from './registry-welcome.js'
import { savedEntry } from './restore-quarantine.js'
import { flushReady } from './source-executor.js'
import { installSeed, makeStorageSeed } from './storage-seed.js'

export type WelcomeRestoreFixture = Omit<RegistryFixture, 'reopen'> &
  Pick<
    ConformanceWelcomeRestoreFixture<GroupHandle>,
    'prepareWelcomePair' | 'seedRestoreEntries' | 'cleanupPass' | 'cleanupResults'
  > & { reopen(): Promise<WelcomeRestoreFixture> }
export function welcomeRestoreCleanup(fixture: Pick<RegistryFixture, 'device'>) {
  return fixtureDeviceCleanup(fixture.device)
}

export async function createWelcomeRestoreFixture(params: {
  groupID: string
  mode: 'real-mls' | 'double'
}): Promise<WelcomeRestoreFixture> {
  const f = await createRegistryFixture({ ...params, setup: 'empty' })
  return assemble(f, params)
}

function assemble(
  f: RegistryFixture,
  params: { groupID: string; mode: 'real-mls' | 'double' },
): WelcomeRestoreFixture {
  const reopenRegistry = f.reopen.bind(f)
  let results: Array<'removed' | 'expired' | 'retry' | 'unsupported'> = []
  const participants = [
    { sourceID: 'welcome-alias-A', kind: 'ordinary' as const },
    { sourceID: 'welcome-alias-B', kind: 'ordinary' as const },
    { sourceID: 'reusable-alias-A', kind: 'last-resort' as const },
    { sourceID: 'reusable-alias-B', kind: 'last-resort' as const },
  ]
  Object.assign(f.packages, createDevicePackages(f.device, participants), {
    async cleanup() {
      return results.shift() ?? 'retry'
    },
  })
  return Object.assign(f, {
    async prepareWelcomePair(kind: PackageUse['kind']) {
      const options = f.environment.options
      const bundle = await (kind === 'ordinary'
        ? createKeyPackageBundle
        : createLastResortKeyPackageBundle)({ identity: f.identity, ...options })
      async function prepare(suffix: string) {
        const sourceID = `${kind === 'ordinary' ? 'welcome' : 'reusable'}-alias-${suffix}`
        const packageUse = await provisionDevicePackage({
          device: f.device,
          identity: f.identity,
          sourceID,
          kind,
          bundle,
          options,
        })
        const identity = randomIdentity()
        const { group } = await createGroup({
          identity,
          groupID: `${params.groupID}-${suffix}`,
          ...options,
        })
        const { invite } = await createInvite({
          group,
          identity,
          recipientDID: f.identity.id,
          permission: 'admin',
        })
        const added = await commitInvite({ group, invite, keyPackage: bundle.publicPackage })
        const source = f.packages.sources.find((value) => value.sourceID === sourceID)
        if (source === undefined) throw new Error('Missing Welcome alias')
        const opened = await openWelcome([source], {
          identity: f.identity,
          invite,
          welcome: added.welcomeMessage,
          ratchetTree: added.newGroup.state.ratchetTree,
          options,
        })
        if (!('joined' in opened)) throw new Error('Fresh Welcome must open')
        expect(opened.packageUse).toEqual(packageUse)
        expect(
          opened.joined.group.findMemberLeafIndex(f.identity.id),
          'authenticated Welcome includes the invitee',
        ).not.toBeNull()
        return {
          handle: await registryHandle({ mode: params.mode, handle: opened.joined.group, options }),
          packageUse: opened.packageUse,
        }
      }
      return { first: await prepare('A'), second: await prepare('B') }
    },
    async seedRestoreEntries() {
      const entries = []
      for (const [suffix, incarnation] of [
        ['A', 1],
        ['A', 2],
        ['B', 1],
      ] as const) {
        const seed = await makeStorageSeed({
          id: `${params.groupID}-${suffix}`,
          incarnation,
          epoch: 0,
          mode: params.mode,
          identity: f.identity,
          options: f.environment.options,
        })
        const prior = await f.device.groups.loadTrust(seed.key.groupID)
        if (prior !== null)
          seed.trust.spentEpochAuthenticators.push(...prior.spentEpochAuthenticators)
        await installSeed(f.device.groups, seed, crypto.randomUUID())
        for (const seq of [7, 9]) {
          const entry = savedEntry(incarnation, seq)
          await f.installRows({
            key: seed.key,
            outbox: [entry],
            settlements:
              seq === 7
                ? [
                    {
                      seq,
                      value: {
                        sequenceID: '10',
                        attemptID: `publish-${seq}`,
                        topicID: 'chat',
                        outcome: 'published',
                      },
                    },
                  ]
                : [],
          })
          entries.push({ key: seed.key, entry, certified: seq === 7 })
        }
      }
      return entries
    },
    async cleanupPass() {
      await flushReady()
      const worker = fixtureDeviceCleanup(f.device)
      await worker.runOnce()
    },
    cleanupResults(next: typeof results) {
      results = [...next]
    },
    async reopen() {
      return assemble(await reopenRegistry(), params)
    },
  })
}
