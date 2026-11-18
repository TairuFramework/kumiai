import { encodeEventFrame } from '@kumiai/broadcast'
import {
  controlBatch,
  decodeCommitFrame,
  decodeHandshakeFrame,
  encodeAppAAD,
  protocolTopic,
} from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import { setupLiveSwitch, source } from './fixtures/live-switch.js'
import { openedDeliveryContext } from './fixtures/ownership-context.js'
import { startLeaseRotationPeer } from './fixtures/registry-lease-rotation.js'

test.each(['real-mls', 'double'] as const)(
  'owed outbox settles through a suspended peer: %s',
  async (mode) => {
    const s = await setupLiveSwitch(false, undefined, true, { mode, context: 'supplied' })
    const outbox = s.f.device.groups.ports(source).outbox
    await outbox.put({
      seq: 1,
      protocol: 'chat',
      prc: 'posted',
      data: encodeEventFrame({ prc: 'posted', data: { text: 'owed' } }),
      status: 'accepted',
      lastAttempt: null,
    })
    const record = outbox.recordSettlement.bind(outbox)
    const certify = vi.spyOn(outbox, 'recordSettlement').mockImplementation(async (...args) => {
      await record(...args)
      throw new Error('Crash after durable certificate, before outbox removal')
    })
    const first = await startLeaseRotationPeer({
      mode,
      fixture: s.f,
      key: source,
      outbox,
      openedDeliveryContext,
    })
    let running: Awaited<ReturnType<typeof startLeaseRotationPeer>> | undefined
    try {
      await first.owner.ready
      await vi.waitFor(async () => expect(await outbox.loadSettlement(1)).not.toBeNull())
      expect(first.frames()).toHaveLength(1)
      const owed = await outbox.loadSettlement(1)
      if (owed === null) throw new Error('Missing real publication certificate')
      const published = first.frames()[0]
      if (published === undefined) throw new Error('Missing handed-off frame')
      first.owner.dispose()
      await first.owner.drained()
      certify.mockRestore()
      first.hub.published.length = 0
      await outbox.put({
        seq: 2,
        protocol: 'chat',
        prc: 'posted',
        data: encodeEventFrame({ prc: 'posted', data: { text: 'unpublished' } }),
        status: 'accepted',
        lastAttempt: null,
      })

      let fetchedOwed = false
      const fetchTopic = first.hub.fetchTopic.bind(first.hub)
      const fetch = vi.spyOn(first.hub, 'fetchTopic').mockImplementation(async (request) => {
        const page = await fetchTopic(request)
        if (
          request.topicID === owed.topicID &&
          page.messages.some(
            (message) =>
              message.sequenceID === owed.sequenceID &&
              message.payload.length === published.payload.length &&
              message.payload.every((value, index) => value === published.payload[index]),
          )
        )
          fetchedOwed = true
        return page
      })
      const put = vi.spyOn(outbox, 'recordSettlement')
      running = await startLeaseRotationPeer({
        mode,
        fixture: s.f,
        key: source,
        outbox,
        openedDeliveryContext,
        suspendControl: true,
        hub: first.hub,
      })
      await running.owner.ready
      await vi.waitFor(async () => expect((await outbox.list()).map((row) => row.seq)).toEqual([2]))
      await vi.waitFor(() =>
        expect(fetchedOwed, 'suspended peer fetched the actual owed attempt').toBe(true),
      )
      expect(fetch).toHaveBeenCalled()
      expect(put).not.toHaveBeenCalled()
      expect(await outbox.events()).toContainEqual(expect.objectContaining({ kind: 'published' }))
      expect(running.frames()).toHaveLength(0)
      expect((await s.f.device.groups.ports(source).control.load()).operations).toEqual([])
    } finally {
      certify.mockRestore()
      first.owner.dispose()
      running?.owner.dispose()
      await first.owner.drained()
      await running?.owner.drained()
      await s.f.close()
    }
  },
)

test.each(['buffered', 'portable'] as const)(
  'frozen real source opens app frames with incomplete control: %s',
  async (route) => {
    const s = await setupLiveSwitch(false, undefined, true, {
      mode: 'real-mls',
      context: 'supplied',
    })
    const ports = s.f.device.groups.ports(source)
    await ports.control.apply(
      {
        cursor: { epoch: 1, position: null, incomplete: true, stranded: true },
        strand: { reason: 'retention-gap' },
      },
      crypto.randomUUID(),
    )
    const delivered: Array<unknown> = []
    const controls = vi.fn()
    const ping = vi.fn()
    const running = await startLeaseRotationPeer({
      onPing: ping,
      mode: 'real-mls',
      fixture: s.f,
      key: source,
      outbox: ports.outbox,
      suspendControl: true,
      openedDeliveryContext,
      configureMLS(mls) {
        if (route === 'portable') vi.spyOn(mls, 'isLedgerComplete').mockResolvedValue(false)
        vi.spyOn(mls, 'processCommit').mockImplementation(async () => {
          controls()
          throw new Error('Frozen control')
        })
        return route === 'portable'
          ? Object.assign(
              Object.create(Object.getPrototypeOf(mls), Object.getOwnPropertyDescriptors(mls)),
              mls,
            )
          : mls
      },
      handler: (context) => {
        delivered.push(context.data)
      },
    })
    try {
      await running.owner.ready
      const peer = running.owner.peer()
      if (peer === null) throw new Error('Missing source peer')
      await peer.replay()
      expect(controlBatch(running.mls()) !== undefined).toBe(route === 'buffered')
      expect(await running.mls().isLedgerComplete()).toBe(route === 'buffered')
      const exported = await running.crypto.exportSecret({ label: 'kumiai/app-topic/v1' })
      const topicID = protocolTopic({
        secret: exported.secret,
        epoch: exported.epoch,
        protocol: 'chat',
      })
      const payload = await s.responder.encrypt({
        plaintext: encodeEventFrame({ prc: 'posted', data: { text: 'frozen source' } }),
        aad: encodeAppAAD({ topicID, intent: 'log' }),
      })
      await running.hub.publish({
        senderDID: s.responderIdentity.id,
        topicID,
        payload,
        retain: 'log',
      })
      await vi.waitFor(() => expect(delivered).toEqual([{ text: 'frozen source' }]))
      const second = await s.responder.encrypt({
        plaintext: encodeEventFrame({ prc: 'posted', data: { text: 'next source frame' } }),
        aad: encodeAppAAD({ topicID, intent: 'log' }),
      })
      await running.hub.publish({
        senderDID: s.responderIdentity.id,
        topicID,
        payload: second,
        retain: 'log',
      })
      await vi.waitFor(() =>
        expect(delivered).toEqual([{ text: 'frozen source' }, { text: 'next source frame' }]),
      )
      const marker = await s.responder.encrypt({
        plaintext: encodeEventFrame({ prc: 'ping', data: {} }),
        aad: encodeAppAAD({ topicID, intent: 'ephemeral' }),
      })
      await running.hub.publish({ senderDID: s.responderIdentity.id, topicID, payload: marker })
      await vi.waitFor(() => expect(ping).toHaveBeenCalledTimes(1))
      let outcome: string | undefined
      void peer
        .drainSource({
          key: source,
          lifecycleGeneration: 0,
          transition: crypto.randomUUID(),
          path: 'replacement',
          fromEpoch: 1,
          toEpoch: 2,
          removal: false,
          evicted: [1],
        })
        .then((result) => {
          outcome = result.kind
        })
      await vi.waitFor(() => expect(outcome).toBe('proven'))
      expect(controls).toHaveBeenCalledTimes(0)
      expect((await ports.control.load()).cursor).toMatchObject({ incomplete: true, epoch: 1 })
      expect(await running.mls().readEpoch()).toBe(1)
    } finally {
      running.owner.dispose()
      await running.owner.drained()
      await s.f.close()
    }
  },
)

test.each(['remote', 'self-hint'] as const)(
  'frozen real source cannot prove a later epoch frame drained: %s',
  async (senderHint) => {
    const s = await setupLiveSwitch(false, undefined, true, {
      mode: 'real-mls',
      context: 'supplied',
    })
    const delivered: Array<unknown> = []
    const running = await startLeaseRotationPeer({
      mode: 'real-mls',
      fixture: s.f,
      key: source,
      outbox: s.f.device.groups.ports(source).outbox,
      suspendControl: true,
      openedDeliveryContext,
      handler: (context) => {
        delivered.push(context.data)
      },
    })
    try {
      await running.owner.ready
      const peer = running.owner.peer()
      if (peer === null) throw new Error('Missing source')
      await peer.replay()
      const exported = await running.crypto.exportSecret({ label: 'kumiai/app-topic/v1' })
      const topicID = protocolTopic({
        secret: exported.secret,
        epoch: exported.epoch,
        protocol: 'chat',
      })
      const aad = encodeAppAAD({ topicID, intent: 'log' })
      const current = await s.responder.encrypt({
        plaintext: encodeEventFrame({ prc: 'posted', data: { order: 1 } }),
        aad,
      })
      await running.hub.publish({
        senderDID: s.responderIdentity.id,
        topicID,
        payload: current,
        retain: 'log',
      })
      await vi.waitFor(() => expect(delivered).toEqual([{ order: 1 }]))
      const following = await s.responder.encrypt({
        plaintext: encodeEventFrame({ prc: 'posted', data: { order: 3 } }),
        aad,
      })
      await s.responder.processMessage({
        message: decodeCommitFrame(decodeHandshakeFrame(s.recovery.record.payload).payload).commit,
      })
      expect(s.responder.epoch).toBe(2n)
      const future = await s.responder.encrypt({
        plaintext: encodeEventFrame({ prc: 'posted', data: { order: 2 } }),
        aad,
      })
      expect(running.crypto.frameEpoch(future)).toBe(2)
      await running.hub.publish({
        senderDID: senderHint === 'self-hint' ? s.f.identity.id : s.responderIdentity.id,
        topicID,
        payload: future,
        retain: 'log',
      })
      await running.hub.publish({
        senderDID: s.responderIdentity.id,
        topicID,
        payload: following,
        retain: 'log',
      })
      let outcome: string | undefined
      void peer
        .drainSource({
          key: source,
          lifecycleGeneration: 0,
          transition: crypto.randomUUID(),
          path: 'replacement',
          fromEpoch: 1,
          toEpoch: 2,
          removal: false,
          evicted: [1],
        })
        .then((result) => {
          outcome = result.kind
        })
      await vi.waitFor(() =>
        expect(
          outcome !== undefined ||
            peer
              .appDrain()
              ?.topics.some(
                (topic) =>
                  topic.reason === 'storage-failed' || topic.reason === 'source-unreadable',
              ),
        ).toBe(true),
      )
      expect(peer.appDrain()?.topics).toContainEqual(
        expect.objectContaining({ reason: 'source-unreadable' }),
      )
      await expect(peer.skipAppDrain()).rejects.toMatchObject({
        name: 'AppDrainUnknownExtentError',
      })
      expect(outcome, 'unreadable frozen-epoch suffix is never proven').toBeUndefined()
      expect(delivered).toEqual([{ order: 1 }])
      expect(await running.mls().readEpoch()).toBe(1)
      await peer.skipAppDrain({ unknownExtent: true })
      await vi.waitFor(() => expect(outcome).toBe('exempt'))
    } finally {
      running.owner.dispose()
      await running.owner.drained()
      await s.f.close()
    }
  },
)
