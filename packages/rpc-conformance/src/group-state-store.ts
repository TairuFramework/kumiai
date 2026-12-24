import { describe, expect, test } from 'vitest'

import type { ConformancePendingAppFrame } from './pending-group-crypto.js'

export type ConformanceGroupState = {
  mlsState: Uint8Array
  credential: string
  epoch: number
  capabilityTokens: string
  capabilityTokenHistory: string
  ledgerEntries: string
}

export type ConformanceGroupStateVersion = { epoch: number; stateVersion: number }

export type ConformanceStoredGroupState =
  | {
      deleted: false
      serialized: ConformanceGroupState
      stateVersion: number
      senderGenerationHWM: number
    }
  | { deleted: true; epoch: number; stateVersion: number }

export type ConformanceGroupStateStore = {
  get(
    groupID: string,
    options?: { includeDeleted?: boolean },
  ): Promise<ConformanceStoredGroupState | undefined>
  save(params: {
    groupID: string
    serialized: ConformanceGroupState
    stateVersion: number
    expected: ConformanceGroupStateVersion | null
  }): Promise<boolean>
  saveOpened(params: {
    groupID: string
    serialized: ConformanceGroupState
    stateVersion: number
    expected: ConformanceGroupStateVersion
    record: ConformancePendingAppFrame
  }): Promise<boolean>
  delete(params: { groupID: string; expected: ConformanceGroupStateVersion }): Promise<boolean>
  listGroupIDs(): Promise<Array<string>>
  reserveSenderGenerations(params: {
    groupID: string
    epoch: number
    current: number
    size: number
    expectedHWM: number
    senderState?: { mlsState: Uint8Array; stateVersion: number }
  }): Promise<number | null>
}

export type GroupStateStoreConformanceParams<TStore extends ConformanceGroupStateStore> = {
  label: string
  createStore(): TStore | Promise<TStore>
  listOpened(store: TStore, groupID: string): Promise<Array<ConformancePendingAppFrame>>
}

function state(epoch: number, byte: number): ConformanceGroupState {
  return {
    mlsState: new Uint8Array([byte, byte + 1, byte + 2]),
    credential: JSON.stringify({ id: `credential-${byte}` }),
    epoch,
    ledgerEntries: JSON.stringify([`token-${byte}`]),
    capabilityTokens: JSON.stringify([`capability-${byte}`]),
    capabilityTokenHistory: JSON.stringify([[String(epoch - 1), [`old-capability-${byte}`]]]),
  }
}

function record(frameID: string, byte: number): ConformancePendingAppFrame {
  return {
    frame: { id: frameID, topicID: 'topic', protocol: 'protocol', segment: 0, position: '1' },
    payload: new Uint8Array([byte]),
    senderDID: 'did:key:sender',
  }
}

export function testGroupStateStoreConformance<TStore extends ConformanceGroupStateStore>(
  params: GroupStateStoreConformanceParams<TStore>,
): void {
  describe(`GroupStateStore conformance — ${params.label}`, () => {
    test('a saveOpened at the expected version stores the state and the record together', async () => {
      const store = await params.createStore()
      await store.save({ groupID: 'g', serialized: state(1, 10), stateVersion: 0, expected: null })
      await store.reserveSenderGenerations({
        groupID: 'g',
        epoch: 1,
        current: 0,
        size: 64,
        expectedHWM: 0,
      })
      const r1 = record('f1', 1)
      expect(
        await store.saveOpened({
          groupID: 'g',
          serialized: state(1, 20),
          stateVersion: 1,
          expected: { epoch: 1, stateVersion: 0 },
          record: r1,
        }),
      ).toBe(true)
      expect(await store.get('g')).toMatchObject({
        deleted: false,
        serialized: state(1, 20),
        stateVersion: 1,
        senderGenerationHWM: 64,
      })
      expect(await params.listOpened(store, 'g')).toEqual([r1])
    })

    test('a saveOpened at a stale version stores neither the state nor the record', async () => {
      const store = await params.createStore()
      await store.save({ groupID: 'g', serialized: state(1, 10), stateVersion: 0, expected: null })
      expect(
        await store.saveOpened({
          groupID: 'g',
          serialized: state(1, 20),
          stateVersion: 6,
          expected: { epoch: 1, stateVersion: 5 },
          record: record('f1', 1),
        }),
      ).toBe(false)
      expect(await store.get('g')).toMatchObject({ serialized: state(1, 10), stateVersion: 0 })
      expect(await params.listOpened(store, 'g')).toEqual([])
    })

    test('a saveOpened with a known frame ID keeps the first record', async () => {
      const store = await params.createStore()
      await store.save({ groupID: 'g', serialized: state(1, 10), stateVersion: 0, expected: null })
      const first = record('f1', 1)
      expect(
        await store.saveOpened({
          groupID: 'g',
          serialized: state(1, 20),
          stateVersion: 1,
          expected: { epoch: 1, stateVersion: 0 },
          record: first,
        }),
      ).toBe(true)
      expect(
        await store.saveOpened({
          groupID: 'g',
          serialized: state(1, 30),
          stateVersion: 2,
          expected: { epoch: 1, stateVersion: 1 },
          record: record('f1', 2),
        }),
      ).toBe(true)
      expect(await store.get('g')).toMatchObject({ serialized: state(1, 30), stateVersion: 2 })
      expect(await params.listOpened(store, 'g')).toEqual([first])
    })

    test('a save with a credential or ledger column that is not JSON is refused', async () => {
      const store = await params.createStore()
      await expect(
        store.save({
          groupID: 'g',
          serialized: { ...state(1, 10), credential: 'not json' },
          stateVersion: 0,
          expected: null,
        }),
      ).rejects.toThrow()
      await expect(
        store.save({
          groupID: 'g',
          serialized: { ...state(1, 10), ledgerEntries: 'not json' },
          stateVersion: 0,
          expected: null,
        }),
      ).rejects.toThrow()
      expect(await store.get('g', { includeDeleted: true })).toBeUndefined()
    })

    test.each(['capabilityTokens', 'capabilityTokenHistory'] as const)(
      'a malformed %s column is refused without saving',
      async (column) => {
        const store = await params.createStore()
        await expect(
          store.save({
            groupID: 'g',
            serialized: { ...state(1, 10), [column]: 'not json' },
            stateVersion: 0,
            expected: null,
          }),
        ).rejects.toThrow()
        expect(await store.get('g', { includeDeleted: true })).toBeUndefined()
      },
    )

    test('an empty store has no rows', async () => {
      const store = await params.createStore()
      expect(await store.get('g')).toBeUndefined()
      expect(await store.get('g', { includeDeleted: true })).toBeUndefined()
      expect(await store.listGroupIDs()).toEqual([])
    })

    test('an insert-only save stores a copy once and refuses a second insert', async () => {
      const store = await params.createStore()
      const first = state(1, 10)
      expect(
        await store.save({ groupID: 'g', serialized: first, stateVersion: 0, expected: null }),
      ).toBe(true)
      first.mlsState[0] = 99
      const read = await store.get('g')
      expect(read).toEqual({
        deleted: false,
        serialized: state(1, 10),
        stateVersion: 0,
        senderGenerationHWM: 0,
      })
      if (read?.deleted === false) read.serialized.mlsState[0] = 98
      expect(await store.get('g')).toMatchObject({ serialized: state(1, 10) })
      expect(
        await store.save({
          groupID: 'g',
          serialized: state(1, 20),
          stateVersion: 0,
          expected: null,
        }),
      ).toBe(false)
      expect(await store.get('g')).toMatchObject({ serialized: state(1, 10), stateVersion: 0 })
      expect(await store.listGroupIDs()).toEqual(['g'])
    })

    test('a compare-and-swap save replaces only the expected row', async () => {
      const store = await params.createStore()
      await store.save({ groupID: 'g', serialized: state(1, 10), stateVersion: 0, expected: null })
      expect(
        await store.save({
          groupID: 'g',
          serialized: state(1, 20),
          stateVersion: 2,
          expected: { epoch: 1, stateVersion: 1 },
        }),
      ).toBe(false)
      expect(
        await store.save({
          groupID: 'g',
          serialized: state(3, 20),
          stateVersion: 1,
          expected: { epoch: 2, stateVersion: 0 },
        }),
      ).toBe(false)
      expect(await store.get('g')).toMatchObject({ serialized: state(1, 10), stateVersion: 0 })
      expect(
        await store.save({
          groupID: 'g',
          serialized: state(1, 20),
          stateVersion: 1,
          expected: { epoch: 1, stateVersion: 0 },
        }),
      ).toBe(true)
      expect(await store.get('g')).toMatchObject({ serialized: state(1, 20), stateVersion: 1 })
      expect(
        await store.save({
          groupID: 'missing',
          serialized: state(1, 30),
          stateVersion: 1,
          expected: { epoch: 1, stateVersion: 0 },
        }),
      ).toBe(false)
      expect(await store.get('missing')).toBeUndefined()
    })

    test('a save below the expected epoch is refused before the version is checked', async () => {
      const store = await params.createStore()
      await store.save({ groupID: 'g', serialized: state(2, 10), stateVersion: 0, expected: null })
      expect(
        await store.save({
          groupID: 'g',
          serialized: state(1, 20),
          stateVersion: 0,
          expected: { epoch: 2, stateVersion: 0 },
        }),
      ).toBe(false)
      await expect(
        store.save({
          groupID: 'g',
          serialized: state(2, 20),
          stateVersion: 0,
          expected: { epoch: 2, stateVersion: 0 },
        }),
      ).rejects.toThrow()
      expect(await store.get('g')).toMatchObject({ serialized: state(2, 10), stateVersion: 0 })
    })

    test('the sender high-water mark survives a save in the same epoch and resets on a new one', async () => {
      const store = await params.createStore()
      await store.save({ groupID: 'g', serialized: state(1, 10), stateVersion: 0, expected: null })
      expect(
        await store.reserveSenderGenerations({
          groupID: 'g',
          epoch: 1,
          current: 4,
          size: 8,
          expectedHWM: 0,
        }),
      ).toBe(12)
      await store.save({
        groupID: 'g',
        serialized: state(1, 20),
        stateVersion: 1,
        expected: { epoch: 1, stateVersion: 0 },
      })
      expect(await store.get('g')).toMatchObject({ senderGenerationHWM: 12 })
      await store.save({
        groupID: 'g',
        serialized: state(2, 30),
        stateVersion: 2,
        expected: { epoch: 1, stateVersion: 1 },
      })
      expect(await store.get('g')).toMatchObject({ senderGenerationHWM: 0 })
    })

    test('a delete tombstones the expected row, advancing its version', async () => {
      const store = await params.createStore()
      await store.save({ groupID: 'g', serialized: state(3, 10), stateVersion: 4, expected: null })
      await store.save({ groupID: 'h', serialized: state(1, 20), stateVersion: 0, expected: null })
      expect(await store.delete({ groupID: 'g', expected: { epoch: 3, stateVersion: 3 } })).toBe(
        false,
      )
      expect(await store.delete({ groupID: 'g', expected: { epoch: 3, stateVersion: 4 } })).toBe(
        true,
      )
      expect(await store.get('g')).toBeUndefined()
      expect(await store.get('g', { includeDeleted: true })).toEqual({
        deleted: true,
        epoch: 3,
        stateVersion: 5,
      })
      expect(await store.listGroupIDs()).toEqual(['h'])
      expect(await store.delete({ groupID: 'g', expected: { epoch: 3, stateVersion: 5 } })).toBe(
        false,
      )
      expect(await store.delete({ groupID: 'x', expected: { epoch: 1, stateVersion: 0 } })).toBe(
        false,
      )
    })

    test('a tombstone refuses an insert-only save but a compare-and-swap save revives it', async () => {
      const store = await params.createStore()
      await store.save({ groupID: 'g', serialized: state(3, 10), stateVersion: 0, expected: null })
      await store.delete({ groupID: 'g', expected: { epoch: 3, stateVersion: 0 } })
      expect(
        await store.save({
          groupID: 'g',
          serialized: state(4, 20),
          stateVersion: 0,
          expected: null,
        }),
      ).toBe(false)
      expect(
        await store.save({
          groupID: 'g',
          serialized: state(4, 20),
          stateVersion: 2,
          expected: { epoch: 3, stateVersion: 1 },
        }),
      ).toBe(true)
      expect(await store.get('g')).toEqual({
        deleted: false,
        serialized: state(4, 20),
        stateVersion: 2,
        senderGenerationHWM: 0,
      })
      expect(await store.listGroupIDs()).toEqual(['g'])
    })

    test('a reservation raises the mark to at least current plus size', async () => {
      const store = await params.createStore()
      await store.save({ groupID: 'g', serialized: state(1, 10), stateVersion: 0, expected: null })
      type ReserveParams = {
        current: number
        size: number
        expectedHWM: number
      }

      const reserve = ({ current, size, expectedHWM }: ReserveParams) =>
        store.reserveSenderGenerations({ groupID: 'g', epoch: 1, current, size, expectedHWM })
      expect(await reserve({ current: 0, size: 10, expectedHWM: 0 })).toBe(10)
      expect(await reserve({ current: 2, size: 3, expectedHWM: 0 })).toBeNull()
      expect(await reserve({ current: 2, size: 3, expectedHWM: 10 })).toBe(10)
      expect(await reserve({ current: 9, size: 5, expectedHWM: 10 })).toBe(14)
      expect(await store.get('g')).toMatchObject({ senderGenerationHWM: 14, stateVersion: 0 })
    })

    test('racing reservations from one mark grant their range once', async () => {
      const store = await params.createStore()
      await store.save({ groupID: 'g', serialized: state(1, 10), stateVersion: 0, expected: null })
      const outcomes = await Promise.allSettled(
        Array.from({ length: 8 }, () =>
          store.reserveSenderGenerations({
            groupID: 'g',
            epoch: 1,
            current: 0,
            size: 64,
            expectedHWM: 0,
          }),
        ),
      )
      const granted = outcomes.flatMap((outcome) =>
        outcome.status === 'fulfilled' && outcome.value != null ? [outcome.value] : [],
      )
      expect(granted).toEqual([64])
      expect(await store.get('g')).toMatchObject({ senderGenerationHWM: 64 })
    })

    test('a reservation throws on a stale epoch, a missing or deleted row, or bad arguments', async () => {
      const store = await params.createStore()
      await store.save({ groupID: 'g', serialized: state(2, 10), stateVersion: 0, expected: null })
      type ReserveParams = {
        groupID: string
        epoch: number
        current: number
        size: number
      }

      const reserve = ({ groupID, epoch, current, size }: ReserveParams) =>
        store.reserveSenderGenerations({ groupID, epoch, current, size, expectedHWM: 0 })
      await expect(reserve({ groupID: 'g', epoch: 1, current: 0, size: 1 })).rejects.toThrow()
      await expect(reserve({ groupID: 'missing', epoch: 2, current: 0, size: 1 })).rejects.toThrow()
      await expect(reserve({ groupID: 'g', epoch: 2, current: -1, size: 1 })).rejects.toThrow()
      await expect(reserve({ groupID: 'g', epoch: 2, current: 0, size: 0 })).rejects.toThrow()
      await expect(reserve({ groupID: 'g', epoch: 2, current: 0.5, size: 1 })).rejects.toThrow()
      await store.delete({ groupID: 'g', expected: { epoch: 2, stateVersion: 0 } })
      await expect(reserve({ groupID: 'g', epoch: 2, current: 0, size: 1 })).rejects.toThrow()
    })

    test('a reservation stores the sender state only at the expected version, without moving it', async () => {
      const store = await params.createStore()
      await store.save({ groupID: 'g', serialized: state(1, 10), stateVersion: 3, expected: null })
      const stale = new Uint8Array([7, 7, 7])
      await store.reserveSenderGenerations({
        groupID: 'g',
        epoch: 1,
        current: 0,
        size: 4,
        expectedHWM: 0,
        senderState: { mlsState: stale, stateVersion: 2 },
      })
      expect(await store.get('g')).toMatchObject({ serialized: state(1, 10), stateVersion: 3 })
      const fresh = new Uint8Array([8, 8, 8])
      await store.reserveSenderGenerations({
        groupID: 'g',
        epoch: 1,
        current: 4,
        size: 4,
        expectedHWM: 4,
        senderState: { mlsState: fresh, stateVersion: 3 },
      })
      fresh[0] = 0
      expect(await store.get('g')).toEqual({
        deleted: false,
        serialized: { ...state(1, 10), mlsState: new Uint8Array([8, 8, 8]) },
        stateVersion: 3,
        senderGenerationHWM: 8,
      })
    })
  })
}
