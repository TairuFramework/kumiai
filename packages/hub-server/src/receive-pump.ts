import type { FetchResult, HubStore, StoredMessage, ViewExpectation } from '@kumiai/hub-protocol'
import { HubErrors, NodeUnknownError } from '@kumiai/hub-protocol'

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

  acquire(bytes: number): boolean | Promise<boolean> {
    if (this.#closed) return false
    if (
      this.#waiters.length === 0 &&
      (this.#frames === 0 ||
        (this.#frames < this.#params.frames && this.#bytes + bytes <= this.#params.bytes))
    ) {
      this.#frames++
      this.#bytes += bytes
      return true
    }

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
  #generation = 0
  #running = false
  #rerun = false
  #delivered = new Set<string>()
  #acked = new Set<string>()
  #scan: { generation: number; expect: ViewExpectation; from?: string } | undefined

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
          if (!HubErrors.isDirect(error, 'NODE_UNKNOWN')) this.#params.finish()
        }
      })
      .finally(() => {
        this.#running = false
        if (this.#rerun && this.#params.active()) this.trigger()
      })
  }

  async #expectation(): Promise<ViewExpectation | null> {
    const { store, did, chainID } = this.#params
    const version = await store.getChainVersion({ chainID })
    if (!this.#params.active() || version == null) return null
    const proof = await store.getProof({ chainID, did })
    return proof == null ? null : { version, proof: { did, revision: proof.revision } }
  }

  async #run(): Promise<void> {
    const params = this.#params
    do {
      this.#rerun = false
      const generation = this.#generation
      const expect = await this.#expectation()
      if (!params.active()) return
      if (expect == null) continue
      const acked = new Set(this.#acked)
      const stillPending = new Set<string>()
      const previous = this.#scan
      let from =
        previous?.generation === generation &&
        previous.expect.version === expect.version &&
        previous.expect.proof.revision === expect.proof.revision
          ? previous.from
          : undefined
      this.#scan = undefined
      scan: while (params.active()) {
        if (generation !== this.#generation) break
        let page: FetchResult
        try {
          page = await params.store.fetchPending({
            recipientDID: params.did,
            chainID: params.chainID,
            expect,
            limit: 50,
            ...(from == null ? {} : { from }),
          })
        } catch (error) {
          if (!HubErrors.isDirect(error, 'STALE_VIEW')) throw error
          this.#rerun = true
          break
        }
        if (!params.active()) return
        const currentPage = await this.#expectation()
        if (!params.active()) return
        if (
          generation !== this.#generation ||
          currentPage?.version !== expect.version ||
          currentPage?.proof.revision !== expect.proof.revision
        ) {
          this.#rerun = true
          break
        }
        for (const message of page.messages) {
          if (!params.active()) return
          if (acked.has(message.sequenceID)) stillPending.add(message.sequenceID)
          if (
            message.sequenceID === from ||
            this.#delivered.has(message.sequenceID) ||
            this.#acked.has(message.sequenceID)
          )
            continue
          const binding =
            message.binding === undefined
              ? await params.cache.binding(message.topicID)
              : message.binding
          if (!params.active()) return
          if (binding?.kind !== 'rendezvous' && message.nodeID == null) {
            params.report(new NodeUnknownError('Missing bound frame node'))
            continue
          }
          if (generation !== this.#generation) break scan
          const bytes = params.bytes(message)
          const acquired = params.credit.acquire(bytes)
          const waited = typeof acquired !== 'boolean'
          if (!(await acquired)) return
          let transferred = false
          try {
            if (!params.active()) return
            const current = waited ? await this.#expectation() : expect
            if (!params.active()) return
            if (
              generation !== this.#generation ||
              current?.version !== expect.version ||
              current?.proof.revision !== expect.proof.revision
            ) {
              this.#rerun = true
              break scan
            }
            this.#delivered.add(message.sequenceID)
            transferred = true
            await params.write(message, bytes)
          } finally {
            if (!transferred && params.active()) params.credit.release(bytes)
          }
        }
        if (!page.hasMore || page.cursor == null || page.cursor === from) {
          this.#scan = { generation, expect, from: page.scannedThrough ?? page.cursor ?? from }
          for (const id of acked) if (!stillPending.has(id)) this.#acked.delete(id)
          break
        }
        from = page.cursor
      }
    } while (this.#rerun && params.active())
  }
}
