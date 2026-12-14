import type {
  ConformanceAnchorSlot,
  ConformanceAnchorStore,
  ConformanceAppCursorKey,
  ConformanceAppCursorStore,
  ConformanceRegistrationStore,
} from '@kumiai/rpc-conformance'

export type MemoryPeerStores = {
  registrationStore: ConformanceRegistrationStore
  anchorStore: ConformanceAnchorStore
  appCursorStore: ConformanceAppCursorStore
}

export function createMemoryPeerStoresFixture() {
  let genesis: Uint8Array | null = null
  let slot: ConformanceAnchorSlot | null = null
  const positions = new Map<string, string>()
  let registrationFault: { method: 'put' | 'clear'; landed: boolean } | undefined
  let cursorFault: { landed: boolean } | undefined
  const keyOf = (key: ConformanceAppCursorKey): string =>
    JSON.stringify([
      key.source,
      key.topicID,
      key.authority?.audience,
      key.authority?.chainID,
      key.authority?.nodeID,
    ])
  const registrationWrite = (method: 'put' | 'clear', write: () => void): void => {
    const fault = registrationFault?.method === method ? registrationFault : undefined
    if (fault != null) registrationFault = undefined
    if (fault == null || fault.landed) write()
    if (fault != null) throw new Error('Registration write refused')
  }
  const open = (): MemoryPeerStores => ({
    registrationStore: {
      get: async () => genesis?.slice() ?? null,
      put: async (signedGenesis) => {
        if (
          genesis != null &&
          (genesis.length !== signedGenesis.length ||
            genesis.some((byte, index) => byte !== signedGenesis[index]))
        )
          throw new Error('Conflicting registration')
        registrationWrite('put', () => {
          genesis = signedGenesis.slice()
        })
      },
      clear: async () =>
        registrationWrite('clear', () => {
          genesis = null
        }),
    },
    anchorStore: {
      load: async () => structuredClone(slot),
      save: async (value) => {
        slot = structuredClone(value)
      },
    },
    appCursorStore: {
      load: async (key) => positions.get(keyOf(key)) ?? null,
      save: async (params) => {
        const key = keyOf(params)
        const held = positions.get(key)
        if (held != null && params.position < held) throw new Error('App cursor may not move back')
        const fault = cursorFault
        cursorFault = undefined
        if (fault == null || fault.landed) positions.set(key, params.position)
        if (fault != null) throw new Error('Cursor write refused')
      },
    },
  })
  return {
    stores: open(),
    isolatedHost: () => createMemoryPeerStoresFixture(),
    reopen: async () => open(),
    rejectRegistration: (params: { method: 'put' | 'clear'; landed: boolean }): void => {
      registrationFault = params
    },
    rejectCursor: (params: { landed: boolean }): void => {
      cursorFault = params
    },
  }
}

export function createMemoryPeerStores(): MemoryPeerStores {
  return createMemoryPeerStoresFixture().stores
}
