import type { StoredMessage } from '@kumiai/hub-protocol'

export type ClientEntry = {
  did: string
  sendMessage: ((message: StoredMessage) => void) | null
  endReceive: (() => void) | null
  token: symbol | null
}

export type HubClientRegistryBindReceiveWriterParams = {
  did: string
  writer: (message: StoredMessage) => void
  endReceive: () => void
}

export type HubClientRegistryReleaseReceiveWriterParams = {
  did: string
  token: symbol
}

export class HubClientRegistry {
  #clients = new Map<string, ClientEntry>()

  register(did: string): ClientEntry {
    const existing = this.#clients.get(did)
    if (existing != null) {
      return existing
    }
    const entry: ClientEntry = { did, sendMessage: null, endReceive: null, token: null }
    this.#clients.set(did, entry)
    return entry
  }

  unregister(did: string): void {
    this.#clients.delete(did)
  }

  unregisterIfIdle(did: string): void {
    const entry = this.#clients.get(did)
    if (entry != null && entry.sendMessage == null) {
      this.#clients.delete(did)
    }
  }

  bindReceiveWriter({ did, writer, endReceive }: HubClientRegistryBindReceiveWriterParams): {
    token: symbol
    evicted: (() => void) | null
  } {
    const entry = this.#clients.get(did)
    if (entry == null) return { token: Symbol('unbound'), evicted: null }
    const evicted = entry.endReceive
    const token = Symbol('receive')
    entry.sendMessage = writer
    entry.endReceive = endReceive
    entry.token = token
    return { token, evicted }
  }

  releaseReceiveWriter({ did, token }: HubClientRegistryReleaseReceiveWriterParams): void {
    const entry = this.#clients.get(did)
    if (entry == null || entry.token !== token) return
    entry.sendMessage = null
    entry.endReceive = null
    entry.token = null
  }

  getClient(did: string): ClientEntry | undefined {
    return this.#clients.get(did)
  }

  isOnline(did: string): boolean {
    return this.#clients.get(did)?.sendMessage != null
  }

  isWriterBound(did: string): boolean {
    return this.#clients.get(did)?.sendMessage != null
  }
}
