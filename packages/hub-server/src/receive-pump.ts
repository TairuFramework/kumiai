import type {
  ChainProofRecord,
  ChainView,
  HubStore,
  ReadScope,
  StoredMessage,
} from '@kumiai/hub-protocol'
import { classifyFrame, NodeUnknownError, readScope } from '@kumiai/hub-protocol'

import type { ChainCache } from './chain-cache.js'

export type ReceiveCreditParams = {
  frames: number
  bytes: number
  timeout: number
  onTimeout(): void
}

type CreditWaiter = { bytes: number; resolve(acquired: boolean): void }

export class ReceiveCredit {
  #params: ReceiveCreditParams
  #frames = 0
  #bytes = 0
  #closed = false
  #waiters: Array<CreditWaiter> = []
  #timer: ReturnType<typeof setTimeout> | undefined

  constructor(params: ReceiveCreditParams) {
    this.#params = params
  }

  acquire(bytes: number): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false)

    return new Promise((resolve) => {
      this.#waiters.push({ bytes, resolve })
      this.#wake()
    })
  }

  release(bytes: number): void {
    if (this.#closed) return
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#frames--
    this.#bytes -= bytes
    this.#wake()
  }

  close(): void {
    this.#closed = true
    clearTimeout(this.#timer)
    this.#frames = 0
    this.#bytes = 0

    for (const waiter of this.#waiters.splice(0)) waiter.resolve(false)
  }

  #wake(): void {
    if (this.#closed) return

    while (this.#waiters.length > 0) {
      const waiter = this.#waiters[0]
      if (waiter == null) break
      if (
        this.#frames !== 0 &&
        (this.#frames >= this.#params.frames || this.#bytes + waiter.bytes > this.#params.bytes)
      )
        break

      this.#waiters.shift()
      this.#frames++
      this.#bytes += waiter.bytes
      waiter.resolve(true)
    }

    if (this.#waiters.length === 0) {
      clearTimeout(this.#timer)
      this.#timer = undefined
    } else if (this.#timer === undefined) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined
        this.#params.onTimeout()
        this.#wake()
      }, this.#params.timeout)
    }
  }
}

export type ReceivePumpParams = {
  store: HubStore
  cache: ChainCache
  did: string
  chainID: string
  credit: ReceiveCredit
  bytes(message: StoredMessage): number
  write(message: StoredMessage, bytes: number): Promise<void>
  report(error: unknown): void
  finish(): void
  active(): boolean
}

export class ReceivePump {
  #params: ReceivePumpParams
  #view: ChainView | null = null
  #scope: ReadScope | null = null
  #proved = false
  #proof: ChainProofRecord | null = null
  #generation = 0
  #loadedGeneration = -1
  #running = false
  #rerun = false
  #delivered = new Set<string>()
  #acked = new Set<string>()

  constructor(params: ReceivePumpParams) {
    this.#params = params
  }

  acknowledged(sequenceIDs: Array<string>): void {
    for (const id of sequenceIDs) {
      if (this.#delivered.delete(id)) this.#acked.add(id)
    }
  }

  proved(): void {
    this.#generation++
    this.trigger()
  }

  trigger(): void {
    if (!this.#params.active()) return
    this.#rerun = true
    if (this.#running) return
    this.#running = true
    void this.#run()
      .catch((error: unknown) => {
        if (this.#params.active()) {
          this.#params.report(error)
          if (!(error instanceof NodeUnknownError)) this.#params.finish()
        }
      })
      .finally(() => {
        this.#running = false
        if (this.#rerun && this.#params.active()) this.trigger()
      })
  }

  async #reload(): Promise<void> {
    const { store, cache, did, chainID } = this.#params
    do {
      const generation = this.#generation
      let view = await cache.view(chainID)
      if (!this.#params.active()) return
      const proof = await store.getProof({ chainID, did })
      if (!this.#params.active()) return
      if (generation !== this.#generation) continue
      let scope: ReadScope | null = null
      if (view != null && proof != null) {
        try {
          scope = readScope(view, proof)
        } catch (error) {
          if (!(error instanceof NodeUnknownError)) throw error
          view = await cache.view(chainID)
          if (!this.#params.active()) return
          scope = view == null ? null : readScope(view, proof)
        }
      }
      this.#proof = proof
      this.#view = view
      this.#scope = scope
      this.#proved = proof != null && (proof.rendezvous || proof.latestNode != null)
      this.#loadedGeneration = generation
    } while (this.#loadedGeneration !== this.#generation && this.#params.active())
  }

  async #classify(message: StoredMessage): Promise<'write' | 'hold' | 'drop'> {
    if (this.#loadedGeneration !== this.#generation) await this.#reload()
    if (!this.#params.active() || this.#view == null || !this.#proved) return 'hold'
    if (message.nodeID === null) {
      const binding =
        message.binding === undefined
          ? await this.#params.cache.binding(message.topicID)
          : message.binding
      if (binding?.kind !== 'rendezvous') throw new NodeUnknownError('Missing bound frame node')
      return 'write'
    }
    if (message.nodeID === undefined) throw new NodeUnknownError('Missing bound frame node')
    if (this.#scope == null) return 'hold'

    try {
      return classifyFrame({
        view: this.#view,
        scope: this.#scope,
        frame: { nodeID: message.nodeID, sequenceID: message.sequenceID },
      })
    } catch (error) {
      if (!(error instanceof NodeUnknownError)) throw error
      await this.#reload()
      if (!this.#params.active() || this.#view == null || this.#scope == null) return 'hold'
      return classifyFrame({
        view: this.#view,
        scope: this.#scope,
        frame: { nodeID: message.nodeID, sequenceID: message.sequenceID },
      })
    }
  }

  async #run(): Promise<void> {
    const params = this.#params
    do {
      this.#rerun = false
      const generation = this.#generation
      await this.#reload()
      if (!params.active()) return
      const acked = new Set(this.#acked)
      const stillPending = new Set<string>()
      let from: string | undefined
      scan: while (params.active()) {
        const page = await params.store.fetchPending({
          recipientDID: params.did,
          chainID: params.chainID,
          limit: 50,
          ...(from == null ? {} : { from }),
        })
        if (!params.active()) return
        for (const message of page.messages) {
          if (!params.active()) return
          if (acked.has(message.sequenceID)) stillPending.add(message.sequenceID)
          if (
            message.sequenceID === from ||
            this.#delivered.has(message.sequenceID) ||
            this.#acked.has(message.sequenceID)
          )
            continue
          let classification: 'write' | 'hold' | 'drop'
          try {
            classification = await this.#classify(message)
          } catch (error) {
            if (!(error instanceof NodeUnknownError)) throw error
            if (params.active()) params.report(error)
            continue
          }
          if (!params.active()) return
          if (generation !== this.#generation) break scan
          if (classification === 'hold') continue
          if (classification === 'drop') {
            const proof = this.#proof
            const current = await params.store.getProof({
              chainID: params.chainID,
              did: params.did,
            })
            if (!params.active()) return
            if (
              generation !== this.#generation ||
              current?.firstNode !== proof?.firstNode ||
              current?.latestNode !== proof?.latestNode ||
              current?.rendezvous !== proof?.rendezvous
            ) {
              this.#rerun = true
              break scan
            }
            await params.store.ack({
              recipientDID: params.did,
              sequenceIDs: [message.sequenceID],
            })
            continue
          }
          const proof = this.#proof
          const bytes = params.bytes(message)
          if (!(await params.credit.acquire(bytes))) return
          if (!params.active()) return
          let transferred = false
          try {
            if (generation !== this.#generation) break scan
            const current = await params.store.getProof({
              chainID: params.chainID,
              did: params.did,
            })
            if (!params.active()) return
            if (
              generation !== this.#generation ||
              current?.firstNode !== proof?.firstNode ||
              current?.latestNode !== proof?.latestNode ||
              current?.rendezvous !== proof?.rendezvous
            ) {
              this.#rerun = true
              break scan
            }
            this.#delivered.add(message.sequenceID)
            transferred = true
            await params.write(message, bytes)
          } catch (error) {
            if (!(error instanceof NodeUnknownError)) throw error
            if (params.active()) params.report(error)
          } finally {
            if (!transferred && params.active()) params.credit.release(bytes)
          }
        }
        if (!page.hasMore || page.cursor == null) {
          for (const id of acked) {
            if (!stillPending.has(id)) this.#acked.delete(id)
          }
          break
        }
        from = page.cursor
      }
    } while (this.#rerun && params.active())
  }
}
