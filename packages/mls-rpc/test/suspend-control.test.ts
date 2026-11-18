import { encodeEventFrame } from '@kumiai/broadcast'
import { expect, test } from 'vitest'

import { finaliseAppSettlements } from '../src/app-settlement.js'
import { setupLiveSwitch, source } from './fixtures/live-switch.js'
import { openedDeliveryContext } from './fixtures/ownership-context.js'
import { startLeaseRotationPeer } from './fixtures/registry-lease-rotation.js'

test.each(['real-mls', 'double'] as const)(
  'owed outbox settles while control is suspended: %s',
  async (mode) => {
    const s = await setupLiveSwitch(false, undefined, true, { mode, context: 'supplied' })
    const outbox = s.f.device.groups.ports(source).outbox
    const running = await startLeaseRotationPeer({
      mode,
      fixture: s.f,
      key: source,
      outbox,
      suspendControl: true,
      openedDeliveryContext,
    })
    try {
      await running.owner.ready
      const installed = running.owner.peer()
      if (installed === null) throw new Error('Missing suspended peer')
      await installed.replay()
      const state = await s.f.device.groups.loadState(source)
      if (state === null || state.deleted) throw new Error('Missing source state')
      await outbox.put({
        seq: 1,
        protocol: 'chat',
        prc: 'posted',
        data: encodeEventFrame({ prc: 'posted', data: { text: 'owed' } }),
        status: 'accepted',
        lastAttempt: {
          incarnation: 1,
          epoch: state.epoch,
          segment: state.epoch,
          floor: null,
          attempts: 1,
          publishID: 'owed-attempt',
          topicID: 'owed-topic',
        },
      })
      await outbox.put({
        seq: 2,
        protocol: 'chat',
        prc: 'posted',
        data: encodeEventFrame({ prc: 'posted', data: { text: 'unpublished' } }),
        status: 'accepted',
        lastAttempt: null,
      })
      const current = await s.f.device.groups.loadState(source)
      if (current === null || current.deleted) throw new Error('Missing source state')
      expect(
        await outbox.recordSettlement(
          1,
          {
            sequenceID: '000000000001',
            attemptID: 'owed-attempt',
            topicID: 'owed-topic',
            outcome: 'published',
          },
          {
            identity: {
              ...source,
              epoch: current.epoch,
              authenticator: current.epochAuthenticator,
            },
            stateVersion: current.version,
            attemptID: 'owed-attempt',
          },
        ),
      ).toEqual({ recorded: true })
      await finaliseAppSettlements({ persistence: s.f.device.groups, key: source })
      expect((await outbox.list()).map((row) => row.seq)).toEqual([2])
      expect(await outbox.events()).toContainEqual(
        expect.objectContaining({
          kind: 'published',
          occurrence: expect.objectContaining({ topicID: 'owed-topic', position: '000000000001' }),
        }),
      )
      expect(running.frames()).toHaveLength(0)
      expect((await s.f.device.groups.ports(source).control.load()).operations).toEqual([])
    } finally {
      running.owner.dispose()
      await running.owner.drained()
      await s.f.close()
    }
  },
)
