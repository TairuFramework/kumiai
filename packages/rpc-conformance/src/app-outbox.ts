import { describe, expect, test } from 'vitest'

export type ConformanceAppOutboxEntry = {
  seq: number
  protocol: string
  prc: string
  data: Uint8Array
  lastAttempt: { epoch: number; floor: string | null; attempts: number } | null
}

export type ConformanceCommitCursor = {
  source: string
  position: string | null
  epoch: number
  stranded?: true
  unproven?: true
  authority?: { audience: string; chainID: string; nodeID: string }
}

export type ConformanceAppOutbox = {
  getCommitCursor(): Promise<ConformanceCommitCursor | null>
  putCommitCursor(cursor: ConformanceCommitCursor | null): Promise<void>
  put(entry: ConformanceAppOutboxEntry): Promise<void>
  list(): Promise<Array<ConformanceAppOutboxEntry>>
  remove(seq: number): Promise<void>
  clear(): Promise<void>
}

export type AppOutboxConformanceParams = {
  label: string
  createOutbox(): ConformanceAppOutbox & { failNextPut(): void }
}

export function testAppOutboxConformance(params: AppOutboxConformanceParams): void {
  describe(`AppOutbox conformance — ${params.label}`, () => {
    test('commit cursor writes are durable, isolated from entries and copied on read', async () => {
      const outbox = params.createOutbox()
      expect(await outbox.getCommitCursor()).toBeNull()
      const cursor = { source: 'loopback:test', position: '000000000004', epoch: 3 }
      await outbox.putCommitCursor(cursor)
      cursor.epoch = 9
      const read = await outbox.getCommitCursor()
      expect(read).toEqual({ source: 'loopback:test', position: '000000000004', epoch: 3 })
      if (read != null) read.epoch = 10
      await outbox.clear()
      expect(await outbox.getCommitCursor()).toEqual({
        source: 'loopback:test',
        position: '000000000004',
        epoch: 3,
      })
      await outbox.putCommitCursor({
        source: 'loopback:test',
        position: null,
        epoch: 3,
        stranded: true,
      })
      expect(await outbox.getCommitCursor()).toEqual({
        source: 'loopback:test',
        position: null,
        epoch: 3,
        stranded: true,
      })
      await outbox.putCommitCursor(null)
      expect(await outbox.getCommitCursor()).toBeNull()
    })
    test('a commit cursor keeps its unproven mark', async () => {
      const outbox = params.createOutbox()
      const cursor = {
        source: 'loopback:test',
        position: '000000000004',
        epoch: 3,
        unproven: true as const,
      }
      await outbox.putCommitCursor(cursor)
      expect(await outbox.getCommitCursor()).toEqual(cursor)
      await outbox.putCommitCursor({ ...cursor, position: null })
      expect(await outbox.getCommitCursor()).toEqual({ ...cursor, position: null })
    })
    test('commit cursor authority owns nested values', async () => {
      const outbox = params.createOutbox()
      const authority = { audience: 'hub', chainID: 'chain', nodeID: 'node' }
      const cursor = { source: 'hub:store', position: '0001', epoch: 1, authority }
      await outbox.putCommitCursor(cursor)
      authority.nodeID = 'mutated'
      const loaded = await outbox.getCommitCursor()
      expect(loaded?.authority?.nodeID).toBe('node')
      if (loaded?.authority != null) loaded.authority.chainID = 'mutated'
      expect((await outbox.getCommitCursor())?.authority?.chainID).toBe('chain')
    })
    test('put is durable on resolution, replaces by sequence and lists ascending', async () => {
      const outbox = params.createOutbox()
      const entry: ConformanceAppOutboxEntry = {
        seq: 9,
        protocol: 'chat',
        prc: 'chat/posted',
        data: new Uint8Array([1, 2]),
        lastAttempt: null,
      }
      await outbox.put(entry)
      expect(await outbox.list()).toEqual([entry])
      const earlier = { ...entry, seq: 2, lastAttempt: { epoch: 3, floor: null, attempts: 1 } }
      await outbox.put(earlier)
      const replacement = { ...entry, lastAttempt: { epoch: 4, floor: 'head', attempts: 2 } }
      await outbox.put(replacement)
      expect(await outbox.list()).toEqual([earlier, replacement])
    })

    test('remove is durable and unknown sequences are harmless; clear is durable', async () => {
      const outbox = params.createOutbox()
      await outbox.put({
        seq: 0,
        protocol: 'chat',
        prc: 'chat/posted',
        data: new Uint8Array([3]),
        lastAttempt: null,
      })
      await outbox.remove(99)
      expect(await outbox.list()).toHaveLength(1)
      await outbox.remove(0)
      expect(await outbox.list()).toEqual([])
      await outbox.put({
        seq: 1,
        protocol: 'chat',
        prc: 'chat/posted',
        data: new Uint8Array([4]),
        lastAttempt: null,
      })
      await outbox.clear()
      expect(await outbox.list()).toEqual([])
    })
    test('a rejected atomic put leaves no new row and preserves an existing row', async () => {
      const outbox = params.createOutbox()
      const entry: ConformanceAppOutboxEntry = {
        seq: 1,
        protocol: 'chat',
        prc: 'chat/posted',
        data: new Uint8Array([5]),
        lastAttempt: null,
      }
      outbox.failNextPut()
      await expect(outbox.put(entry)).rejects.toThrow()
      expect(await outbox.list()).toEqual([])
      await outbox.put(entry)
      outbox.failNextPut()
      await expect(outbox.put({ ...entry, data: new Uint8Array([6]) })).rejects.toThrow()
      expect(await outbox.list()).toEqual([entry])
    })
  })
}
