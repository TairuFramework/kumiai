import type { MultiKeyIdentity } from '@kokuin/token'
import { commitLedgerEntries, signLedgerEntry } from '@kumiai/mls'
import type { HandleAccess } from '@kumiai/mls-rpc'
import { guardedReplace, withRotationSigner } from '@kumiai/mls-rpc'
import type {
  AnchorStore,
  CommitJournal,
  GroupCrypto,
  GroupPeer,
  RecoveryJournal,
} from '@kumiai/rpc'
import { afterEach, expect, vi } from 'vitest'

import type { Protocols } from '../app-lane-e2e.js'
import { encodeJournal } from '../app-lane-e2e.js'

type CommitBoundary =
  | 'obligation.put'
  | 'journal.put'
  | 'publish'
  | 'markAccepted'
  | 'adopt'
  | 'prove'
  | 'slot.save'
  | 'journal.clear'
  | 'app.open'
  | 'cursor.save'
  | 'pending.complete'
  | 'slot.pending'
  | 'slot.capture'
  | 'slot.keep'

type FaultTiming = 'before' | 'landed'

export class CommitBoundaryFault extends Error {
  override name = 'CommitBoundaryFault'
}

export class CommitFault {
  #active = false
  #hits = 0
  #boundary: CommitBoundary
  #timing: FaultTiming
  constructor(params: { boundary: CommitBoundary; timing: FaultTiming }) {
    this.#boundary = params.boundary
    this.#timing = params.timing
  }
  arm(): void {
    this.#active = true
  }
  disarm(): void {
    this.#active = false
  }
  get hits(): number {
    return this.#hits
  }
  get active(): boolean {
    return this.#active
  }
  async invoke<TResult>(
    boundary: CommitBoundary,
    operation: () => Promise<TResult>,
  ): Promise<TResult> {
    if (!this.#active || boundary !== this.#boundary) return operation()
    this.#hits++
    if (this.#timing === 'landed') await operation()
    throw new CommitBoundaryFault(`${boundary} ${this.#timing}`)
  }
}

export class ProcessCrash<TBoundary extends string> {
  #armed = false
  #down = false
  #crashed = Promise.withResolvers<void>()
  #boundary: TBoundary
  #timing: FaultTiming
  constructor(params: { boundary: TBoundary; timing: FaultTiming }) {
    this.#boundary = params.boundary
    this.#timing = params.timing
  }
  get crashed(): Promise<void> {
    return this.#crashed.promise
  }
  arm(): void {
    this.#armed = true
  }
  revive(): void {
    this.#armed = false
    this.#down = false
  }
  async invoke<TResult>(boundary: TBoundary, operation: () => Promise<TResult>): Promise<TResult> {
    if (this.#down) throw new CommitBoundaryFault(`${boundary} after crash`)
    if (!this.#armed || boundary !== this.#boundary) return operation()
    if (this.#timing === 'landed') await operation()
    this.#down = true
    this.#crashed.resolve()
    throw new CommitBoundaryFault(`${boundary} ${this.#timing}`)
  }
}

type RecoveredMember = {
  crypto: GroupCrypto
  stores: { stores: { anchorStore: AnchorStore } }
  journal: Pick<CommitJournal, 'get'>
  recoveryJournal: Pick<RecoveryJournal, 'get' | 'getIntent'>
}

export async function expectRecovered(params: {
  member: RecoveredMember
  epoch: number
  nodeID: string
}): Promise<void> {
  const { member, epoch, nodeID } = params
  await expect.poll(() => member.crypto.epoch(), { timeout: 15_000 }).toBe(epoch)
  await expect
    .poll(async () => (await member.stores.stores.anchorStore.load())?.proved, { timeout: 15_000 })
    .toMatchObject({ epoch, nodeID })
  expect(await member.journal.get()).toBeNull()
  expect(await member.recoveryJournal.get()).toBeNull()
  expect(await member.recoveryJournal.getIntent()).toBeNull()
}

export const cleanup: Array<() => Promise<unknown>> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const close of cleanup.splice(0).reverse()) await close()
})

type CommitMember = {
  identity: MultiKeyIdentity
  access: HandleAccess
  peer: Pick<GroupPeer<Protocols>, 'commit'>
}

export async function advance(member: CommitMember): Promise<void> {
  const token = await signLedgerEntry({
    identity: member.identity,
    entry: {
      type: 'activation.crash',
      groupID: await member.access.read((handle) => handle.groupID),
      subject: member.identity.id,
      value: crypto.randomUUID(),
    },
  })
  await member.peer.commit({
    build: () =>
      member.access.read(async (parent) => {
        const result = await commitLedgerEntries({
          identity: member.identity,
          group: parent,
          tokens: [token],
          yield: false,
        })
        return withRotationSigner({
          parent,
          child: result.newGroup,
          pending: {
            commit: result.commitMessage,
            bodies: [token],
            tokens: result.carriedTokens,
            kind: 'ledger',
            journal: encodeJournal(result.newGroup),
            onAccepted: () => guardedReplace({ access: member.access, next: result.newGroup }),
          },
        })
      }),
  })
}
