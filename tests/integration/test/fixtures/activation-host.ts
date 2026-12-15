import { isDeepStrictEqual } from 'node:util'
import type { AdoptionRecord } from '@kumiai/rpc'
import { createMemoryPeerStoresFixture } from '@kumiai/rpc-testing'

export type SourceAssociation = { logSource: string; hubStoreID?: string }

export type ActivationHost = {
  source(params: {
    groupID: string
    requested: SourceAssociation
    anchored: boolean
  }): Promise<SourceAssociation>
  switchSource(params: {
    groupID: string
    next: SourceAssociation
    settleOriginal: () => Promise<void>
    disposeAndDrain: () => Promise<void>
    cleanupRecovery: () => Promise<void>
  }): Promise<void>
}

type Ownership = {
  owner: SourceAssociation
  anchored: boolean
  handoff?: { next: SourceAssociation; complete: boolean }
}

function sameSource(left: SourceAssociation, right: SourceAssociation): boolean {
  return left.logSource === right.logSource && left.hubStoreID === right.hubStoreID
}

function checkSource(source: SourceAssociation): void {
  if (!/^[\x20-\x7e]{1,128}$/.test(source.logSource)) throw new Error('Invalid log source')
  if (source.hubStoreID != null && source.logSource !== `hub:${source.hubStoreID}`)
    throw new Error('Hub source must match store identity')
}

export function createActivationHost(params: {
  read: (key: string) => Promise<Uint8Array | null>
  write: (params: { key: string; value: Uint8Array }) => Promise<void>
}): ActivationHost {
  let tail = Promise.resolve()
  const serialise = <T>(work: () => Promise<T>): Promise<T> => {
    const result = tail.then(work)
    tail = result.then(
      () => {},
      () => {},
    )
    return result
  }
  const keyOf = (groupID: string) => `source:${groupID}`
  const load = async (groupID: string): Promise<Ownership | null> => {
    const bytes = await params.read(keyOf(groupID))
    return bytes == null ? null : JSON.parse(new TextDecoder().decode(bytes))
  }
  const save = async (groupID: string, ownership: Ownership): Promise<void> => {
    await params.write({
      key: keyOf(groupID),
      value: new TextEncoder().encode(JSON.stringify(ownership)),
    })
  }
  return {
    source: (request) =>
      serialise(async () => {
        checkSource(request.requested)
        const saved = await load(request.groupID)
        if (saved == null) {
          const owner = structuredClone(request.requested)
          await save(request.groupID, { owner, anchored: request.anchored })
          return owner
        }
        if (saved.handoff != null && !saved.handoff.complete)
          throw new Error('Source handoff incomplete')
        const owner = saved.handoff?.next ?? saved.owner
        if (!sameSource(owner, request.requested) || saved.anchored !== request.anchored)
          throw new Error('Saved source ownership differs')
        return structuredClone(owner)
      }),
    switchSource: (request) =>
      serialise(async () => {
        checkSource(request.next)
        const saved = await load(request.groupID)
        if (saved == null) throw new Error('Missing source ownership')
        if (saved.anchored) throw new Error('Anchored source reassignment is unsupported')
        if (saved.handoff?.complete && sameSource(saved.handoff.next, request.next)) return
        if (
          saved.handoff != null &&
          !saved.handoff.complete &&
          !sameSource(saved.handoff.next, request.next)
        )
          throw new Error('Another source handoff is incomplete')
        const owner = saved.handoff?.complete ? saved.handoff.next : saved.owner
        if (sameSource(owner, request.next)) return
        const switching: Ownership = {
          owner,
          anchored: false,
          handoff: { next: structuredClone(request.next), complete: false },
        }
        await save(request.groupID, switching)
        await request.settleOriginal()
        await request.disposeAndDrain()
        await request.cleanupRecovery()
        await save(request.groupID, {
          ...switching,
          handoff: { next: structuredClone(request.next), complete: true },
        })
      }),
  }
}

export function createActivationPeerStores() {
  const fixture = createMemoryPeerStoresFixture()
  const duties = new Map<string, AdoptionRecord>()
  const metadata = new Map<string, Uint8Array>()
  const host = createActivationHost({
    read: async (key) => metadata.get(key)?.slice() ?? null,
    write: async ({ key, value }) => {
      metadata.set(key, value.slice())
    },
  })
  return {
    ...fixture.stores,
    adoptionObligations: {
      list: async () => structuredClone([...duties.values()]),
      put: async (record: AdoptionRecord) => {
        const prior = duties.get(record.publishID)
        if (prior != null && !isDeepStrictEqual(prior, record)) throw new Error('Conflicting duty')
        duties.set(record.publishID, structuredClone(record))
      },
      clear: async (publishID: string) => {
        duties.delete(publishID)
      },
    },
    source: host.source,
  }
}
