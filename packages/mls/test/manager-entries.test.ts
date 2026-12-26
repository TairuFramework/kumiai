import { afterEach, expect, test, vi } from 'vitest'

import { createGroup } from '../src/group-create.js'
import { managerEntries } from '../src/manager-entries.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureHead } from './fixtures/controller-head.js'
import { pipelineGroup } from './fixtures/lifecycle-pipeline.js'

afterEach(() => vi.restoreAllMocks())

test('the seed has no preceding manager authority and results are detached', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
  const f = await buildEpoch()
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: member.identity,
      groupID: 'seed-manager',
      controller: {
        id: f.did,
        head: fixtureHead(f.log.chain),
        member: { add: member.add, g: 0 },
        iat: 100,
      },
      controllerLog: f.log,
    }),
  )
  const entries = await managerEntries(group)
  expect([...entries]).toEqual([])
  ;(entries as Set<string>).add('detached')
  expect([...(await managerEntries(group))]).toEqual([])
})

test('ordinary groups have no manager entries', async () => {
  const { group } = await pipelineGroup({ standard: true })
  expect([...(await managerEntries(group))]).toEqual([])
})
