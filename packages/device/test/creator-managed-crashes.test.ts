import { createCrashingStorage } from '@kumiai/device-testing'
import { expect, test } from 'vitest'

import { active, createTeam, groupOf, joinTeam, teamURL } from './fixtures/team.js'

test.each(['no hub', 'a hub'] as const)(
  'a creator alone with %s goes on after a crash at any write of a commit',
  async (kind) => {
    const f = await createTeam()
    const failures: Array<string> = []
    let unfinishedCursors = 0
    let isCrashed = true
    for (let write = 1; isCrashed; write++) {
      const creator = await f.addMember()
      const crash = createCrashingStorage(creator.base)
      const crashing = await creator.open({ storage: crash.storage })
      const { id } = await crashing.createGroup(
        kind === 'no hub'
          ? { creatorManaged: true }
          : { creatorManaged: true, hub: teamURL, anchored: false },
      )
      await active(groupOf(crashing, id))
      const entry = (value: string) => creator.sign(id, { type: 'example', subject: id, value })
      await groupOf(crashing, id).commitLedger({ tokens: [await entry('first')] })
      const token = await entry('second')
      crash.crashAfter(write)
      isCrashed = await groupOf(crashing, id)
        .commitLedger({ tokens: [token] })
        .then(
          () => false,
          () => true,
        )
      await crashing.dispose().catch(() => {})
      const cursor = await creator.cursor(id)
      const { epoch } = await creator.handle(id)
      if (cursor != null && cursor.epoch < Number(epoch)) unfinishedCursors++
      const group = groupOf(await creator.open(), id)
      try {
        await group.commitLedger({ tokens: [await entry('third')] })
        if (kind === 'a hub') {
          const newcomer = await f.addMember()
          await joinTeam({ from: group, device: await newcomer.open() })
        }
        expect(group.health().recovery).toBe('idle')
      } catch (error) {
        failures.push(`write ${write}: ${error}`)
      }
    }
    expect(unfinishedCursors).toBeGreaterThan(0)
    expect(failures).toEqual([])
  },
  240_000,
)
