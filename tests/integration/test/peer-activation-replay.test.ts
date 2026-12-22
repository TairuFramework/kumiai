import type { MultiKeyIdentity } from '@kokuin/token'
import { StaleEpochError } from '@kumiai/hub-protocol'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import { signLedgerEntry } from '@kumiai/mls'
import type { HandleAccess } from '@kumiai/mls-rpc'
import { buildLedgerCommit, buildRemoveCommit } from '@kumiai/mls-rpc'
import { decodeCommitFrame, decodeHandshakeFrame, HubActivationError } from '@kumiai/rpc'
import { afterEach, expect, test } from 'vitest'

import { encodeJournal } from './app-lane-e2e.js'
import { activationScenario, withholdLiveCommitTraffic } from './fixtures/activation-peer.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

function removal(params: { identity: MultiKeyIdentity; access: HandleAccess; memberDID: string }) {
  return buildRemoveCommit({
    ...params,
    prepare: async () => ({
      ledgerEntries: [],
      options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
    }),
  })
}

test.each([
  ['ordinary', 'complete'],
  ['registry', 'complete'],
  ['ordinary', 'same-peer'],
  ['registry', 'same-peer'],
  ['ordinary', 'reopen'],
  ['registry', 'reopen'],
] as const)(
  'a different winner applied during refresh settles the losing journal across reopen (%s, %s)',
  async (variant, resume) => {
    let mode: 'healthy' | 'crash' | 'stale' = 'healthy'
    let parentEpoch = 0
    let interrupted = false
    let settling = false
    const order: Array<string> = []
    const f = await activationScenario({
      variant,
      cleanup,
      approveController: true,
      creatorHooks: {
        hub: (adapter) => {
          const hub = withholdLiveCommitTraffic(adapter)
          return {
            ...hub,
            fetchTopic: async (request) => {
              if (
                mode === 'stale' &&
                resume !== 'complete' &&
                !interrupted &&
                f.creator.crypto.epoch() > parentEpoch
              ) {
                expect((await f.creator.stores.stores.anchorStore.load())?.proved?.epoch).toBe(
                  parentEpoch + 1,
                )
                interrupted = true
                throw new Error('Child fetch interrupted')
              }
              return hub.fetchTopic(request)
            },
            publish: async (request) => {
              if (request.transition != null) {
                if (mode === 'crash') throw new Error('Publication interrupted')
                if (mode === 'stale') throw new StaleEpochError()
              }
              return hub.publish(request)
            },
          }
        },
        params: (params) => {
          const journal = params.journal
          const duties = params.adoptionObligations
          if (journal == null || duties == null) throw new Error('Missing durable stores')
          return {
            ...params,
            journal: {
              ...journal,
              clear: async (publishID) => {
                if (settling) {
                  expect(
                    (await duties.list()).some((duty) => duty.publishID === publishID.publishID),
                  ).toBe(true)
                  order.push('journal.clear')
                }
                await journal.clear(publishID)
              },
            },
            adoptionObligations: {
              ...duties,
              clear: async (publishID) => {
                if (settling) order.push('duty.clear')
                await duties.clear(publishID)
              },
            },
          }
        },
      },
    })
    await f.creator.peer.resync()
    const bob = await f.invite({ member: f.creator, permission: 'admin' })
    await bob.peer.resync()
    parentEpoch = f.creator.crypto.epoch()
    mode = 'crash'
    await expect(
      f.creator.peer.commit({
        build: removal({
          identity: f.creator.identity,
          access: f.creator.access,
          memberDID: bob.identity.id,
        }),
      }),
    ).rejects.toThrow('Publication interrupted')
    const original = await f.creator.journal.get()
    if (original == null) throw new Error('Missing journal')
    const token = await signLedgerEntry({
      identity: bob.identity,
      entry: {
        type: 'activation.winner',
        groupID: 'activation-scenario',
        subject: bob.identity.id,
        value: 'winner',
      },
    })
    await bob.peer.commit({
      build: buildLedgerCommit({
        identity: bob.identity,
        access: bob.access,
        tokens: [token],
        options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
      }),
    })
    mode = 'stale'
    settling = true
    if (resume !== 'complete') {
      await expect(f.creator.peer.replay()).rejects.toThrow('Child fetch interrupted')
      expect(interrupted).toBe(true)
      expect(f.creator.crypto.epoch()).toBe(parentEpoch + 1)
      expect(await f.creator.journal.get()).toEqual(original)
      expect(original.acceptedAs).toBeUndefined()
      expect((await f.creator.stores.stores.anchorStore.load())?.proved?.epoch).toBe(
        parentEpoch + 1,
      )
      expect(order).toEqual([])
      mode = 'healthy'
      if (resume === 'reopen') await f.creator.restart()
    }
    const result = await f.creator.peer.replay()
    expect(result.lost).toEqual({ kind: original.kind, journal: original.journal })
    expect(f.creator.crypto.epoch()).toBe(parentEpoch + 1)
    expect(await f.creator.journal.get()).toBeNull()
    expect(order[0]).toBe('journal.clear')
    settling = false
    mode = 'healthy'
    await f.creator.peer.resync()
    await f.creator.restart()
    await f.creator.peer.replay()
    expect(await f.creator.journal.get()).toBeNull()
    expect(f.creator.crypto.epoch()).toBe(parentEpoch + 1)
  },
)

test.each(['ordinary', 'registry'] as const)(
  'accepted replay survives repeated landed adoption faults without another rotation (%s)',
  async (variant) => {
    let armed = false
    let adoptionHits = 0
    const adopt = async (operation: () => Promise<void>) => {
      await operation()
      if (armed) {
        adoptionHits++
        throw new Error('Adoption landed then interrupted')
      }
    }
    const f = await activationScenario({
      variant,
      cleanup,
      approveController: true,
      creatorHooks: {
        hub: withholdLiveCommitTraffic,
        params: (params) => ({
          ...params,
          adoptJournalled: (bytes) => adopt(() => params.adoptJournalled(bytes)),
        }),
      },
    })
    await f.creator.peer.resync()
    const bob = await f.invite({ member: f.creator })
    await bob.peer.resync()
    await bob.close()
    const parentEpoch = f.creator.crypto.epoch()
    const build = removal({
      identity: f.creator.identity,
      access: f.creator.access,
      memberDID: bob.identity.id,
    })
    armed = true
    await expect(
      f.creator.peer.commit({
        build: async () => {
          const pending = await build()
          return { ...pending, onAccepted: () => adopt(pending.onAccepted) }
        },
      }),
    ).rejects.toThrow('Adoption landed then interrupted')
    const accepted = await f.creator.journal.get()
    expect(accepted?.acceptedAs).toBeDefined()
    expect(f.creator.crypto.epoch()).toBe(parentEpoch + 1)
    const hitsBeforeRestart = adoptionHits
    await f.creator.restart().catch(() => {})
    expect(adoptionHits).toBeGreaterThan(hitsBeforeRestart)
    expect(await f.creator.journal.get()).toEqual(accepted)
    expect((await f.creator.stores.stores.anchorStore.load())?.pending).toBeUndefined()
    armed = false
    await f.creator.restart()
    await f.creator.peer.replay()
    expect(await f.creator.journal.get()).toBeNull()
    expect((await f.creator.stores.stores.anchorStore.load())?.proved?.epoch).toBe(parentEpoch + 1)
  },
)

test.each([
  ['ordinary', 'stale'],
  ['registry', 'stale'],
  ['ordinary', 'plain'],
  ['registry', 'plain'],
] as const)(
  'a lost publish reply replays acceptance without walking over the own commit (%s, %s)',
  async (variant, replayPath) => {
    let mode: 'healthy' | 'lost' | 'replay' = 'healthy'
    const attempts: Array<HubPublishParams> = []
    const positions: Array<string> = []
    const fetched: Array<string> = []
    let replies = 0
    let acceptedMarks = 0
    let provedAtClear: number | undefined
    const f = await activationScenario({
      variant,
      cleanup,
      approveController: true,
      creatorHooks: {
        hub: (adapter) => {
          const hub = withholdLiveCommitTraffic(adapter)
          return {
            ...hub,
            fetchTopic: async (request) => {
              const result = await hub.fetchTopic(request)
              if (mode === 'replay')
                fetched.push(...result.messages.map((message) => message.sequenceID))
              return result
            },
            publish: async (request) => {
              if (request.transition == null || mode === 'healthy') return hub.publish(request)
              attempts.push(request)
              if (mode === 'replay' && replayPath === 'stale' && attempts.length === 2)
                throw new StaleEpochError()
              const result = await hub.publish(request)
              positions.push(result.sequenceID)
              if (mode === 'lost') throw new Error('Publish reply lost')
              replies++
              return result
            },
          }
        },
        params: (params) => {
          const journal = params.journal
          if (journal == null) throw new Error('Missing journal')
          return {
            ...params,
            journal: {
              ...journal,
              markAccepted: async (accepted) => {
                if (mode === 'replay') {
                  expect(replies).toBe(1)
                  acceptedMarks++
                }
                await journal.markAccepted(accepted)
              },
              clear: async (publishID) => {
                if (mode === 'replay')
                  provedAtClear = (await params.anchorStore?.load())?.proved?.epoch
                await journal.clear(publishID)
              },
            },
          }
        },
      },
    })
    await f.creator.peer.resync()
    const bob = await f.invite({ member: f.creator })
    await bob.peer.resync()
    await bob.close()
    const parentEpoch = f.creator.crypto.epoch()
    mode = 'lost'
    await expect(
      f.creator.peer.commit({
        build: removal({
          identity: f.creator.identity,
          access: f.creator.access,
          memberDID: bob.identity.id,
        }),
      }),
    ).rejects.toThrow('Publish reply lost')
    const original = await f.creator.journal.get()
    expect(original?.acceptedAs).toBeUndefined()
    expect(original).not.toBeNull()
    mode = 'replay'
    await f.creator.peer.replay()
    expect(attempts).toHaveLength(replayPath === 'stale' ? 3 : 2)
    for (const attempt of attempts) {
      expect(attempt.publishID).toBe(original?.publishID)
      expect(attempt.expectedHead).toBe(original?.expectedHead)
      expect(attempt.transition).toEqual(original?.transition)
      expect(decodeCommitFrame(decodeHandshakeFrame(attempt.payload).payload).commit).toEqual(
        original?.commit,
      )
    }
    expect(positions).toHaveLength(2)
    expect(positions[1]).toBe(positions[0])
    expect(fetched).not.toContain(positions[0])
    expect(acceptedMarks).toBe(1)
    expect(provedAtClear).toBe(parentEpoch + 1)
    expect(f.creator.crypto.epoch()).toBe(parentEpoch + 1)
    expect(await f.creator.journal.get()).toBeNull()
    expect((await f.creator.outbox.getCommitCursor())?.stranded).not.toBe(true)
    await f.creator.restart()
    expect(await f.creator.journal.get()).toBeNull()
    expect((await f.creator.outbox.getCommitCursor())?.stranded).not.toBe(true)
  },
)

test.each(['ordinary', 'registry'] as const)(
  'an original dispatch landing during a refresh walk fails closed (%s)',
  async (variant) => {
    let mode: 'healthy' | 'held' | 'race' = 'healthy'
    let dispatch: HubPublishParams | undefined
    let landed: string | undefined
    let acceptedMarks = 0
    let clears = 0
    const f = await activationScenario({
      variant,
      cleanup,
      approveController: true,
      creatorHooks: {
        hub: (adapter) => {
          const hub = withholdLiveCommitTraffic(adapter)
          return {
            ...hub,
            publish: async (request) => {
              if (request.transition == null || mode === 'healthy') return hub.publish(request)
              if (mode === 'held') {
                dispatch = request
                throw new Error('Dispatch held')
              }
              throw new StaleEpochError()
            },
            fetchTopic: async (request) => {
              if (mode === 'race' && dispatch != null) {
                const original = dispatch
                dispatch = undefined
                landed = (await hub.publish(original)).sequenceID
              }
              return hub.fetchTopic(request)
            },
          }
        },
        params: (params) => {
          const journal = params.journal
          if (journal == null) throw new Error('Missing journal')
          return {
            ...params,
            journal: {
              ...journal,
              markAccepted: async (accepted) => {
                if (mode === 'race') acceptedMarks++
                await journal.markAccepted(accepted)
              },
              clear: async (publishID) => {
                if (mode === 'race') clears++
                await journal.clear(publishID)
              },
            },
          }
        },
      },
    })
    await f.creator.peer.resync()
    const bob = await f.invite({ member: f.creator })
    await bob.peer.resync()
    await bob.close()
    const parentEpoch = f.creator.crypto.epoch()
    mode = 'held'
    await expect(
      f.creator.peer.commit({
        build: removal({
          identity: f.creator.identity,
          access: f.creator.access,
          memberDID: bob.identity.id,
        }),
      }),
    ).rejects.toThrow('Dispatch held')
    const original = await f.creator.journal.get()
    expect(original).not.toBeNull()
    mode = 'race'
    const error = await f.creator.peer.replay().catch((cause: unknown) => cause)
    expect(error instanceof StaleEpochError || error instanceof HubActivationError).toBe(true)
    expect(landed).toBeDefined()
    expect(acceptedMarks).toBe(0)
    expect(clears).toBe(0)
    expect(await f.creator.journal.get()).toEqual(original)
    expect((await f.creator.outbox.getCommitCursor())?.stranded).toBe(true)
    expect(f.creator.crypto.epoch()).toBe(parentEpoch)
  },
)
