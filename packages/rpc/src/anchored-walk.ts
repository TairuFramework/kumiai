import { normalizeDID } from '@kokuin/token'
import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubChainCapability } from '@kumiai/hub-tunnel'
import { createMutex } from '@sozai/async'

import type { ProvedPosition } from './adoption-types.js'
import { protocol } from './adoption-validation.js'
import type { AppCursorKey } from './app-cursor.js'
import type { AppOutbox, CommitCursor } from './app-outbox.js'
import type { GroupMLS, ProcessCommitResult } from './crypto.js'
import { asLogPosition, assertForwardPage } from './cursor.js'
import type { HubGroupIdentity } from './hub-activation.js'
import type { HubMux } from './hub-mux.js'
import type { HubProofManager } from './hub-proof.js'
import { checkedFetchResult } from './log-delivery.js'
import type { AnchoredCommitInspection, InstalledNodeWatcher } from './node-status.js'
import { inspectAnchoredCommit } from './node-status.js'
import type { TopicBindings } from './topic-bindings.js'

export type AnchoredCommitWalker = {
  isStranded(): boolean
  walk(): Promise<boolean>
  receive(message: StoredMessage): Promise<void>
  replace(): Promise<void>
  adoptRecovery(adopt: () => Promise<boolean>): Promise<boolean>
  replaceAfterRecovery(installed: ProvedPosition): Promise<void>
  drained(): Promise<void>
}
export type AnchoredCommitWalkerParams = {
  source: string
  localDID: string
  identity: HubGroupIdentity
  mux: HubMux
  mls: GroupMLS
  outbox: AppOutbox
  proofs: HubProofManager
  bindings: TopicBindings
  watcher: InstalledNodeWatcher
  drain: () => Promise<void>
  findUndecodable: (message: StoredMessage) => Error | undefined
  apply: (message: StoredMessage) => Promise<ProcessCommitResult>
  afterAdvance: () => Promise<void>
  onWalked: (params: { unsettled: boolean }) => void
  onStranded: () => void
  onError: (error: unknown) => void
  signal: AbortSignal
}
export function createAnchoredCommitWalker(
  params: AnchoredCommitWalkerParams,
): AnchoredCommitWalker {
  const identity = structuredClone(params.identity)
  const localDID = normalizeDID(params.localDID)
  type Selection = { installed: ProvedPosition; after: string | null; prepared: boolean }
  let selected: Selection | undefined
  let connection: HubMux['chain']
  let pendingAdvance: { selection: Selection; position: string; epoch?: number } | undefined
  let generation = 0
  const mutex = createMutex()
  const work = new Set<Promise<unknown>>()
  let rejected: CommitCursor | undefined
  let stranded = false
  let announced = false
  let unsettled = false
  const reported = new Set<string>()
  const key = (installed: ProvedPosition): AppCursorKey => ({
    source: params.source,
    topicID: identity.commitTopicID,
    authority: {
      audience: installed.audience,
      chainID: installed.chainID,
      nodeID: installed.nodeID,
    },
  })
  const enqueue = <TResult>(operation: () => Promise<TResult>): Promise<TResult> => {
    const pending = mutex.run(operation)
    work.add(pending)
    void pending.then(
      () => work.delete(pending),
      () => work.delete(pending),
    )
    return pending
  }
  const context = () => {
    const version = generation
    const chain = params.mux.chain
    if (chain == null || !chain.audience) protocol('Missing authenticated walk capability')
    const audience = normalizeDID(chain.audience)
    const check = () => {
      params.signal.throwIfAborted()
      if (
        generation !== version ||
        params.mux.chain !== chain ||
        normalizeDID(chain.audience) !== audience
      )
        protocol('Incoming walk context changed')
    }
    check()
    return { chain, audience, check }
  }
  const select = async (): Promise<Selection> => {
    const { chain, audience, check } = context()
    if (rejected != null) {
      await params.outbox.putCommitCursor(rejected)
      check()
      rejected = undefined
    }
    const installed = await params.proofs.position()
    check()
    const epoch = await params.mls.readEpoch()
    check()
    if (
      installed.chainID !== identity.chainID ||
      installed.audience !== audience ||
      installed.epoch !== epoch
    )
      protocol('Installed walk position differs')
    const cursor = await params.outbox.getCommitCursor()
    check()
    const matches = (value: CommitCursor) =>
      value.source === params.source &&
      value.epoch === epoch &&
      value.authority?.audience === audience &&
      value.authority.chainID === identity.chainID &&
      value.authority.nodeID === installed.nodeID
    stranded = cursor?.stranded === true
    if (!stranded) announced = false
    const exact = cursor != null && matches(cursor)
    const after = exact && !stranded ? cursor.position : null
    const next: Selection = { installed, after, prepared: false }
    if (cursor != null && !exact && !stranded) {
      if (
        cursor.source === params.source &&
        cursor.authority?.audience === audience &&
        cursor.authority.chainID === identity.chainID &&
        cursor.epoch >= epoch
      ) {
        await params.proofs.checkSaved({ ...cursor.authority, epoch: cursor.epoch })
        check()
      }
      await save({ selection: next, position: null })
      check()
      const saved = await params.outbox.getCommitCursor()
      check()
      if (saved == null || !matches(saved) || saved.position !== null || saved.stranded === true)
        protocol('Child cursor persistence is unresolved')
    }
    connection = chain
    selected = next
    return next
  }
  const save = async ({
    selection,
    position,
    strand = false,
  }: {
    selection: Selection
    position: string | null
    strand?: boolean
  }) => {
    const { check } = context()
    const cursor: CommitCursor = {
      source: params.source,
      position,
      epoch: selection.installed.epoch,
      authority: key(selection.installed).authority,
      ...(strand ? { stranded: true } : {}),
    }
    if (strand) rejected = cursor
    await params.outbox.putCommitCursor(cursor)
    check()
    if (strand) rejected = undefined
    selection.after = position
  }
  const prepare = async (selection: Selection) => {
    const { check } = context()
    const result = await params.bindings.prepare({ tag: identity.commitTag, historical: true })
    check()
    if (result !== 'bound') protocol('Missing guarded commit binding')
    selection.prepared = true
  }
  const appliedPosition = async (selection: Selection): Promise<ProvedPosition> => {
    const { audience, check } = context()
    const epoch = await params.mls.readEpoch()
    check()
    const position = await params.proofs.position()
    check()
    if (
      position.audience !== audience ||
      position.chainID !== identity.chainID ||
      position.epoch !== epoch ||
      epoch <= selection.installed.epoch ||
      position.nodeID === selection.installed.nodeID
    )
      protocol('Incoming apply outcome is unresolved')
    return position
  }
  const finishAdvance = async (): Promise<Selection> => {
    const { check } = context()
    const pending = pendingAdvance
    if (pending == null) protocol('Missing incoming advance')
    const position = await appliedPosition(pending.selection)
    check()
    if (position.epoch !== (pending.epoch ?? pending.selection.installed.epoch + 1))
      protocol('Incoming apply outcome is unresolved')
    const installed = await params.proofs.proveInstalled()
    check()
    if (installed.nodeID !== position.nodeID || installed.epoch !== position.epoch)
      protocol('Applied child differs from installed proof')
    await save({ selection: pending.selection, position: pending.position })
    check()
    selected = undefined
    const next = await select()
    check()
    await prepare(next)
    check()
    await params.afterAdvance()
    check()
    pendingAdvance = undefined
    return next
  }
  const retireUnlanded = async (): Promise<void> => {
    const { audience, check } = context()
    const pending = pendingAdvance
    if (pending == null || pending.epoch != null) return
    const { installed } = pending.selection
    const epoch = await params.mls.readEpoch()
    check()
    const position = await params.proofs.position()
    check()
    if (
      epoch !== installed.epoch ||
      position.epoch !== installed.epoch ||
      position.nodeID !== installed.nodeID ||
      position.chainID !== installed.chainID ||
      position.audience !== audience
    )
      return
    pendingAdvance = undefined
    selected = undefined
  }
  const walk = async (): Promise<boolean> => {
    const { chain, audience, check } = context()
    await retireUnlanded()
    check()
    if (connection !== chain || rejected != null) selected = undefined
    let advanced = pendingAdvance != null
    let current = pendingAdvance == null ? (selected ?? (await select())) : await finishAdvance()
    check()
    if (stranded) return false
    if (!current.prepared) await prepare(current)
    let after = current.after
    unsettled = false
    const strand = async (error: Error): Promise<void> => {
      stranded = true
      await save({ selection: current, position: current.after, strand: true })
      check()
      params.onError(error)
    }
    const pass = async (position: string): Promise<void> => {
      if (!unsettled) await save({ selection: current, position })
      check()
    }
    while (true) {
      check()
      const result = checkedFetchResult(
        await params.mux.fetchTopic({
          topicID: identity.commitTopicID,
          node: current.installed.nodeID,
          requireBound: identity.chainID,
          bound: true,
          ...(after == null ? {} : { after }),
          limit: 100,
        }),
      )
      check()
      params.bindings.acknowledge({
        topicID: identity.commitTopicID,
        chainID: identity.chainID,
        audience,
      })
      const binding = { chainID: identity.chainID, kind: 'commit' as const }
      if (result.gap) {
        await strand(new Error('Anchored commit retention-gap'))
        return advanced
      }
      assertForwardPage(after == null ? null : asLogPosition(after), result.messages)
      let switched = false
      for (const message of result.messages) {
        check()
        let inspection: AnchoredCommitInspection
        let statusLookup = false
        const inspectingChain: HubChainCapability = {
          get audience() {
            return chain.audience
          },
          register: (request) => chain.register(request),
          bind: (request) => chain.bind(request),
          prove: (request) => chain.prove(request),
          control: (request) => chain.control(request),
          info: (request) => {
            statusLookup = true
            return chain.info(request)
          },
        }
        try {
          inspection = await inspectAnchoredCommit({
            message,
            binding,
            identity,
            chain: inspectingChain,
          })
        } catch (error) {
          check()
          params.onError(error)
          if (statusLookup) {
            unsettled = true
            params.watcher.trigger()
            return advanced
          }
          continue
        }
        check()
        const { parent, child } = inspection
        if (parent.state == null || child.state == null) {
          unsettled = true
          params.watcher.trigger()
          return advanced
        }
        if (parent.nodeID !== current.installed.nodeID) {
          params.watcher.trigger()
          continue
        }
        if (parent.state === 'dead') {
          params.watcher.trigger()
          return advanced
        }
        if (
          child.state === 'dead' ||
          (parent.adoptedChild != null && parent.adoptedChild !== child.nodeID)
        ) {
          await pass(message.sequenceID)
          continue
        }
        const isOwnRecovery =
          message.transition?.delegation != null && normalizeDID(message.senderDID) === localDID
        if (isOwnRecovery && parent.adoptedChild == null) {
          unsettled = true
          continue
        }
        const undecodable = params.findUndecodable(message)
        if (undecodable != null) {
          if (parent.adoptedChild != null) {
            await strand(undecodable)
            return advanced
          }
          unsettled = true
          if (!reported.has(message.sequenceID)) {
            reported.add(message.sequenceID)
            params.onError(undecodable)
          }
          continue
        }
        await params.drain()
        check()
        pendingAdvance = { selection: current, position: message.sequenceID }
        let applied: ProcessCommitResult
        try {
          applied = await params.apply(message)
        } catch (error) {
          check()
          params.onError(error)
          throw error
        }
        check()
        if (applied.advanced) {
          pendingAdvance.epoch = applied.epochAfter
          check()
          current = await finishAdvance()
          check()
          advanced = true
          switched = true
          unsettled = false
          break
        }
        pendingAdvance = undefined
        check()
        if (applied.refusal != null) {
          await strand(new Error(`Anchored commit refused: ${applied.refusal}`))
          return advanced
        }
        await pass(message.sequenceID)
      }
      if (switched) {
        after = current.after
        continue
      }
      if (result.messages.length === 0 || result.messages.at(-1)?.sequenceID === result.head)
        return advanced
      after = result.messages.at(-1)?.sequenceID ?? after
    }
  }
  const settledWalk = async (): Promise<boolean> => {
    const advanced = await walk()
    params.onWalked({ unsettled: unsettled && !stranded })
    if (stranded && !announced) {
      announced = true
      params.onStranded()
    }
    return advanced
  }
  return {
    isStranded: () => stranded || rejected != null,
    walk: () => enqueue(settledWalk),
    adoptRecovery: (adopt) => enqueue(adopt),
    replaceAfterRecovery: (installed) => {
      generation++
      selected = undefined
      return enqueue(async () => {
        const { chain, audience, check } = context()
        await params.proofs.checkSaved()
        check()
        const current = await params.proofs.position()
        check()
        const epoch = await params.mls.readEpoch()
        check()
        if (
          installed.audience !== audience ||
          installed.chainID !== identity.chainID ||
          installed.epoch !== epoch ||
          current.audience !== installed.audience ||
          current.chainID !== installed.chainID ||
          current.nodeID !== installed.nodeID ||
          current.epoch !== installed.epoch
        )
          protocol('Recovery walk position differs')
        const cursor: CommitCursor = {
          source: params.source,
          position: null,
          epoch,
          authority: key(installed).authority,
        }
        const matches = (value: CommitCursor | null) =>
          value?.source === cursor.source &&
          value.epoch === cursor.epoch &&
          value.position === null &&
          value.stranded !== true &&
          value.authority?.audience === audience &&
          value.authority.chainID === installed.chainID &&
          value.authority.nodeID === installed.nodeID
        const previous = await params.outbox.getCommitCursor()
        check()
        if (!matches(previous)) await params.outbox.putCommitCursor(cursor)
        check()
        const saved = await params.outbox.getCommitCursor()
        check()
        if (!matches(saved)) protocol('Recovery cursor persistence is unresolved')
        rejected = undefined
        pendingAdvance = undefined
        stranded = false
        announced = false
        connection = chain
        selected = { installed: structuredClone(installed), after: null, prepared: false }
      })
    },
    receive: (message) =>
      enqueue(async () => {
        const { check } = context()
        const current = selected ?? (await select())
        check()
        if (
          message.topicID !== identity.commitTopicID ||
          message.nodeID !== current.installed.nodeID
        ) {
          params.watcher.trigger()
          return
        }
        await settledWalk()
      }),
    replace: () => {
      generation++
      selected = undefined
      if (pendingAdvance?.epoch != null) pendingAdvance = undefined
      return enqueue(async () => {
        const { check } = context()
        await retireUnlanded()
        check()
        const pending = pendingAdvance
        if (pending != null) {
          const position = await appliedPosition(pending.selection)
          check()
          if (position.epoch === pending.selection.installed.epoch + 1) {
            await finishAdvance()
            return
          }
          pendingAdvance = undefined
        }
        await select()
      })
    },
    async drained() {
      while (work.size > 0) await Promise.allSettled([...work])
    },
  }
}
