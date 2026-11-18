import { commitKeyRotation } from '@kumiai/mls'
import { digestAppliedCommit } from '@kumiai/rpc'
import { expect, test } from 'vitest'

import { testAdmission } from '../../../packages/mls-rpc/test/fixtures/admission.js'
import { bareTestHandle } from '../../../packages/mls-rpc/test/fixtures/real-group.js'
import { createForkFixture } from './fixtures/fork-halt.js'

test('portable checkpoint host co-deletes transition exemptions with adoption', async () => {
  const fixture = await createForkFixture()
  try {
    const pending = fixture.member.crypto.pending
    if (pending === undefined) throw new Error('Missing portable pending store')
    const rotation = await commitKeyRotation(await bareTestHandle(fixture.real.committer.handle))
    const exemption = {
      id: 'checkpoint-give-up',
      key: fixture.key,
      transition: digestAppliedCommit(rotation.commitMessage),
      scope: { kind: 'source' as const, key: fixture.key },
      cause: 'abandon' as const,
      at: 17,
    }
    await pending.abandon({ exemption })
    expect(
      await fixture.member.mls.processCommit({
        commit: rotation.commitMessage,
        context: {},
        admission: testAdmission,
      }),
    ).toMatchObject({ applied: true })
    expect(await pending.exemptions(fixture.key)).toEqual([])
    expect(await pending.listAppDrainNotices()).toEqual([{ id: exemption.id, exemption }])
    // Checkpoint writes also move this clock; isolate the idempotent host writes before measuring.
    await fixture.member.peer.dispose()
    await fixture.member.peer.drained()
    const clock = fixture.member.crypto.durableClock
    if (clock === undefined) throw new Error('Missing portable durable clock')
    const beforeReplay = clock.current()
    await pending.abandon({ exemption })
    expect(await pending.exemptions(fixture.key)).toEqual([])
    expect(await pending.listAppDrainNotices()).toEqual([{ id: exemption.id, exemption }])
    expect(clock.current()).toBe(beforeReplay)
    await pending.ackAppDrainNotice(exemption.id)
    const afterAck = clock.current()
    await pending.abandon({ exemption })
    expect(await pending.exemptions(fixture.key)).toEqual([])
    expect(await pending.listAppDrainNotices()).toEqual([])
    expect(clock.current()).toBe(afterAck)
  } finally {
    await fixture.close()
  }
})
