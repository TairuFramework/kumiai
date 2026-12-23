import type { CryptoProvider } from '@kokuin/crypto'
import type { ResolveControllerChain } from '@kumiai/mls'
import { createMutex } from '@sozai/async'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import type { GroupStateScopes } from './group-state-scopes.js'
import {
  type Entry,
  type GroupHandleRegistryParams,
  type MutexTimeoutScheduler,
  RECEIVE_FLUSH_MS,
} from './registry-types.js'

export type RegistryCoreParams<TScope> = Pick<
  GroupHandleRegistryParams<TScope>,
  'runtime' | 'crypto' | 'scopes' | 'resolveControllerChain'
> & {
  logger: Logger
  mutexTimeoutMs: number
  scheduleMutexTimeout: MutexTimeoutScheduler
}

export class RegistryCore<TScope> {
  #scopes: GroupStateScopes<TScope>
  #logger: Logger
  #entries: Map<string, Entry<TScope>> = new Map()
  #disposed = false
  #runtime: Runtime
  #mutexTimeoutMs: number
  #scheduleMutexTimeout: MutexTimeoutScheduler
  #generations: Map<string, number> = new Map()
  #resolveControllerChain?: ResolveControllerChain
  #crypto: CryptoProvider | undefined

  constructor(params: RegistryCoreParams<TScope>) {
    this.#runtime = params.runtime
    this.#resolveControllerChain = params.resolveControllerChain
    this.#crypto = params.crypto
    this.#scopes = params.scopes
    this.#logger = params.logger
    this.#mutexTimeoutMs = params.mutexTimeoutMs
    this.#scheduleMutexTimeout = params.scheduleMutexTimeout
  }

  get scopes() {
    return this.#scopes
  }

  get logger() {
    return this.#logger
  }

  get entries() {
    return this.#entries
  }

  get disposed() {
    return this.#disposed
  }

  get runtime() {
    return this.#runtime
  }

  get mutexTimeoutMs() {
    return this.#mutexTimeoutMs
  }

  get scheduleMutexTimeout() {
    return this.#scheduleMutexTimeout
  }

  get generations() {
    return this.#generations
  }

  resolverFor(scope: TScope): ResolveControllerChain | undefined {
    return this.#scopes.resolveControllerChain?.(scope) ?? this.#resolveControllerChain
  }

  get crypto() {
    return this.#crypto
  }

  generation(groupID: string): number {
    return this.#generations.get(groupID) ?? 0
  }

  getOrCreateEntry(groupID: string): Entry<TScope> {
    let entry = this.#entries.get(groupID)
    if (entry == null) {
      entry = {
        handle: null,
        mutex: createMutex(),
        senderLease: null,
        senderRenewal: null,
        writeGate: null,
        intent: null,
        durableEpoch: null,
        durableVersion: 0,
        receiverDirty: 0,
        receiverGenerationRanges: new Map(),
        receiverSpentGenerations: new Map(),
        receiverFlushing: 0,
        receiverTimer: null,
        receiverFlush: null,
        uncertainOpen: null,
        uncertainOpenRead: null,
        uncertainOpenDelay: RECEIVE_FLUSH_MS,
        mutations: 0,
        active: false,
        retirement: null,
      }
      this.#entries.set(groupID, entry)
    }
    return entry
  }

  set disposed(value: boolean) {
    this.#disposed = value
  }
}
