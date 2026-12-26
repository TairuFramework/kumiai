import { equalBytes } from '@sozai/bytes'

import type { GroupMLS } from './crypto.js'
import type { PeerState } from './peer-state.js'
import {
  type OwedEntriesIntent,
  type RecoveryJournal,
  settleOwedIntent,
} from './recovery-journal.js'
import type { RecoveryConsistencyError } from './recovery-publication.js'
import {
  decodeOwedIntent,
  encodeOwedIntent,
  type OpenRecoveryRecord,
  RecoveryRecordError,
} from './recovery-record.js'

export type OwedIntentHost =
  | { mls: GroupMLS; recoveryJournal: RecoveryJournal }
  | { mls?: undefined; recoveryJournal?: undefined }

export type OwedIntentParams = {
  state: PeerState
  host: OwedIntentHost
  reportedBlocks: Map<string, string | null>
  assertLive: () => void
  blockRecovery: (
    error: RecoveryConsistencyError | RecoveryRecordError,
    source?: 'record' | 'intent',
  ) => void
}

export type SettleClosedIntentParams = {
  port: GroupMLS
  unadopted: string | null
  keepBootstrap: boolean
}

export type OwedIntent = {
  isUncertain: () => boolean
  loadIntent: () => Promise<void>
  updateIntent: (
    recoveryJournal: RecoveryJournal,
    next: (current: OwedEntriesIntent | null) => OwedEntriesIntent | null,
  ) => Promise<void>
  settleHeldEntries: (params: { port: GroupMLS; bootstrapEntries?: Array<string> }) => Promise<void>
  settleClosed: (params: SettleClosedIntentParams) => Promise<void>
  drainOwed: () => Promise<Array<string>>
  release: (tokens: Array<string>) => Promise<void>
  retainUnadoptedIntent: (
    record: OpenRecoveryRecord,
    recoveryJournal: RecoveryJournal,
  ) => Promise<void>
  readIntentBytes: () => Promise<Uint8Array | null>
}

export function createOwedIntent(params: OwedIntentParams): OwedIntent {
  const { state, reportedBlocks, assertLive, blockRecovery } = params
  const { mls, recoveryJournal } = params.host
  const handedOwed = new Set<string>()
  let owedIntent: OwedEntriesIntent | null = null
  let intentUncertain = false
  let intentChain: Promise<void> = Promise.resolve()

  const mirrorIntent = (intent: OwedEntriesIntent | null): void => {
    owedIntent = intent
    state.awaitingBootstrap = intent?.awaitingBootstrap ?? null
    state.inFlightEntries = intent?.inFlight ?? state.awaitingBootstrap?.entries ?? null
  }

  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = intentChain.then(operation)
    intentChain = result.then(
      () => {},
      () => {},
    )
    return result
  }

  const readIntent = async (recoveryJournal: RecoveryJournal): Promise<void> => {
    const bytes = await recoveryJournal.getIntent()
    const intent = bytes == null ? null : decodeOwedIntent(bytes)
    mirrorIntent(intent)
    intentUncertain = false
    state.intentBlock = null
    reportedBlocks.delete('intent')
  }

  const reloadIntent = async (): Promise<void> => {
    if (mls == null) return
    try {
      await readIntent(recoveryJournal)
    } catch (error) {
      if (!(error instanceof RecoveryRecordError)) throw error
      blockRecovery(error, 'intent')
    }
  }

  const writeIntent = async (
    recoveryJournal: RecoveryJournal,
    next: (current: OwedEntriesIntent | null) => OwedEntriesIntent | null,
  ): Promise<void> => {
    try {
      if (intentUncertain) await reloadIntent()
      if (state.intentBlock != null) throw state.intentBlock
      const intent = next(owedIntent)
      if (intent === owedIntent) return
      if (intent == null) {
        if (owedIntent != null) await recoveryJournal.clearIntent()
      } else {
        const content = encodeOwedIntent(intent)
        if (owedIntent != null && equalBytes(content, encodeOwedIntent(owedIntent))) return
        await recoveryJournal.putIntent(content)
      }
      mirrorIntent(intent)
    } catch (error) {
      intentUncertain = true
      throw error
    }
  }

  const updateIntent: OwedIntent['updateIntent'] = (recoveryJournal, next) =>
    enqueue(() => writeIntent(recoveryJournal, next))

  const settleHeldEntries = async ({
    port,
    bootstrapEntries,
  }: {
    port: GroupMLS
    bootstrapEntries?: Array<string>
  }): Promise<void> => {
    if (recoveryJournal == null) return
    if (bootstrapEntries == null && !intentUncertain && !owedIntent?.owed.length) return
    const held = new Set(await port.getLedger())
    assertLive()
    await updateIntent(recoveryJournal, (current) => {
      const settled =
        bootstrapEntries == null ? current : settleOwedIntent({ current, owed: bootstrapEntries })
      if (settled == null) return null
      const owed = settled.owed.filter((token) => !held.has(token))
      if (owed.length === 0 && settled.awaitingBootstrap == null && settled.inFlight == null)
        return null
      return owed.length === settled.owed.length ? settled : { ...settled, owed }
    })
  }

  const settleClosed = async ({
    port,
    unadopted,
    keepBootstrap,
  }: SettleClosedIntentParams): Promise<void> => {
    if (recoveryJournal == null) return
    await enqueue(async () => {
      const inFlight = state.inFlightEntries ?? []
      await readIntent(recoveryJournal)
      state.inFlightEntries = inFlight
      const held = new Set(await port.getLedger())
      assertLive()
      await writeIntent(recoveryJournal, (current) => {
        const awaiting = current?.awaitingBootstrap ?? null
        const kept = keepBootstrap && awaiting?.publishID !== unadopted ? awaiting : null
        const entries = new Set([
          ...(current?.owed ?? []),
          ...(awaiting?.entries ?? []),
          ...(current?.inFlight ?? []),
          ...inFlight,
        ])
        const owed = [...entries].filter((token) => !held.has(token))
        return owed.length === 0 && kept == null ? null : { owed, awaitingBootstrap: kept }
      })
      state.inFlightEntries = state.awaitingBootstrap?.entries ?? null
    })
    assertLive()
  }

  const drainOwed = async (): Promise<Array<string>> => {
    if (mls == null || state.intentBlock != null) return []
    try {
      return await enqueue(async () => {
        if (intentUncertain) await reloadIntent()
        if (state.intentBlock != null) return []
        const reenact = [...new Set(owedIntent?.owed ?? [])].filter(
          (token) => !handedOwed.has(token),
        )
        for (const token of reenact) handedOwed.add(token)
        return reenact
      })
    } catch {
      return []
    }
  }

  const release = async (tokens: Array<string>): Promise<void> => {
    if (recoveryJournal == null) return
    const released = new Set(tokens)
    try {
      await updateIntent(recoveryJournal, (current) => {
        if (current == null) return null
        const owed = current.owed.filter((token) => !released.has(token))
        if (owed.length === current.owed.length) return current
        if (owed.length === 0 && current.awaitingBootstrap == null && current.inFlight == null)
          return null
        return { ...current, owed }
      })
    } catch (error) {
      if (error instanceof RecoveryRecordError) return
      throw error
    }
  }

  const retainUnadoptedIntent = async (
    record: OpenRecoveryRecord,
    recoveryJournal: RecoveryJournal,
  ): Promise<void> => {
    await enqueue(async () => {
      if (intentUncertain) await readIntent(recoveryJournal)
      if (owedIntent?.awaitingBootstrap?.publishID !== record.publishID) return
      await writeIntent(recoveryJournal, (current) => ({
        owed: current?.owed ?? [],
        inFlight: [
          ...new Set([
            ...(current?.inFlight ?? []),
            ...(current?.awaitingBootstrap?.entries ?? []),
          ]),
        ],
        awaitingBootstrap: null,
      }))
    })
  }

  return {
    isUncertain: () => intentUncertain,
    loadIntent: () => enqueue(reloadIntent),
    updateIntent,
    settleHeldEntries,
    settleClosed,
    drainOwed,
    release,
    retainUnadoptedIntent,
    readIntentBytes: () =>
      enqueue(async () => {
        if (intentUncertain) await reloadIntent()
        if (state.intentBlock != null) throw state.intentBlock
        return owedIntent == null ? null : encodeOwedIntent(owedIntent)
      }),
  }
}
