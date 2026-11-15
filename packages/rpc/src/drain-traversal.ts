import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubFetchTopicResult } from '@kumiai/hub-tunnel'
import { onAbort, raceSignal, ScheduledTimeout } from '@sozai/async'

import { frameID } from './app-lane.js'
import { asLogPosition, assertForwardPage, assertLogPosition } from './cursor.js'
import type { Obligation, Occurrence } from './drain-obligations.js'
import type { DrainFetchTicket, DrainReservation } from './drain-reservation.js'
import type { IntakeRequest } from './intake-budget.js'

type DrainAttemptOutcome =
  | { kind: 'settled'; frontier: string | null }
  | { kind: 'continue'; reason: 'budget' | 'fetch-capacity' | 'busy'; frontier: string | null }
  | { kind: 'failed'; reason: 'fetch-failed' | 'fetch-stalled' | 'storage-failed' }
  | { kind: 'prefix-unknown' }

export type DrainAttemptResult = DrainAttemptOutcome & { prefixUnknown: boolean }

export type DrainClassification =
  | 'evicted'
  | 'completed'
  | 'invalid'
  | 'skip'
  | { kind: 'evicted'; epoch: number }

export type DrainAttemptParams = {
  obligation: Obligation
  frontier: string | null
  /** Forward the ticket in the mux's drainTicket option. */
  fetch: (
    after: string | null,
    limit: number,
    signal: AbortSignal,
    ticket: DrainFetchTicket,
  ) => Promise<HubFetchTopicResult>
  deadlineMs: number
  reservation: DrainReservation
  stageAllowed?: () => boolean
  stage: (occurrence: Occurrence) => Promise<'staged' | 'settled'>
  /** With several evicted epochs, return the frame's exact epoch. */
  classify: (message: StoredMessage) => DrainClassification
  budget: { pages: number }
}

function validatePage(
  page: HubFetchTopicResult,
  topicID: string,
  frontier: string | null,
  previousHead: string | null | undefined,
): void {
  if (page == null || !Array.isArray(page.messages) || typeof page.gap !== 'boolean')
    throw new Error('Malformed drain page')
  if (page.head !== null) assertLogPosition(page.head)
  if (page.oldest !== null) assertLogPosition(page.oldest)
  const lowerBound = previousHead ?? frontier
  if (lowerBound !== null && (page.head === null || page.head < lowerBound)) {
    throw new Error('Backwards drain head')
  }
  if (page.oldest !== null && (page.head === null || page.oldest > page.head)) {
    throw new Error('Malformed drain oldest')
  }
  for (const message of page.messages) {
    if (
      message == null ||
      message.topicID !== topicID ||
      !(message.payload instanceof Uint8Array) ||
      typeof message.senderDID !== 'string'
    )
      throw new Error('Malformed drain message')
    assertLogPosition(message.sequenceID)
    if (
      page.head === null ||
      page.oldest === null ||
      message.sequenceID > page.head ||
      message.sequenceID < page.oldest
    )
      throw new Error('Message outside drain bounds')
  }
  assertForwardPage(frontier === null ? null : asLogPosition(frontier), page.messages)
  if (
    page.messages.length === 0 &&
    page.head !== null &&
    (frontier === null || frontier < page.head) &&
    (frontier === null
      ? page.oldest !== null
      : !page.gap || (page.oldest !== null && page.oldest > frontier))
  )
    throw new Error('Non-terminal empty drain page')
}

export async function runDrainAttempt(params: DrainAttemptParams): Promise<DrainAttemptResult> {
  const { obligation, reservation } = params
  let frontier = params.frontier
  let targetHead: string | null | undefined
  let previousHead: string | null | undefined
  const state = reservation.state(obligation)
  const prefixUnknown = frontier === null || state.prefixUnknown
  // A later reservation or non-null frontier cannot prove an omitted prefix.
  state.prefixUnknown = prefixUnknown
  const result = (outcome: DrainAttemptOutcome): DrainAttemptResult => ({
    ...outcome,
    prefixUnknown,
  })
  const stageHeld = async () => {
    if (!state.active() || params.stageAllowed?.() === false) return
    for (const retained of state.retained()) {
      const id = JSON.stringify([retained.position, frameID(retained.topicID, retained.bytes)])
      if (!obligation.occurrences.has(id)) obligation.occurrences.set(id, retained)
    }
    for (const [id, occurrence] of [...obligation.occurrences]) {
      await params.stage(occurrence)
      state.settle(occurrence)
      if (obligation.occurrences.get(id) === occurrence) obligation.occurrences.delete(id)
    }
  }
  const observe = (page: HubFetchTopicResult, ticket: IntakeRequest) => {
    if (!state.active() || !Array.isArray(page?.messages)) return
    let observerFailed = false
    for (const message of page.messages) {
      if (
        message == null ||
        message.topicID !== obligation.topicID ||
        !(message.payload instanceof Uint8Array)
      )
        continue
      try {
        assertLogPosition(message.sequenceID)
      } catch {
        continue
      }
      let classification: DrainClassification = 'invalid'
      let epoch: number | null = null
      try {
        const classified = params.classify(message)
        classification = typeof classified === 'string' ? classified : classified.kind
        if (classification === 'evicted') {
          const classifiedEpoch =
            typeof classified === 'string'
              ? obligation.evicted.length === 1
                ? obligation.evicted[0]
                : undefined
              : classified.epoch
          if (
            classifiedEpoch == null ||
            !Number.isSafeInteger(classifiedEpoch) ||
            !obligation.evicted.includes(classifiedEpoch)
          ) {
            throw new Error('Evicted drain frame needs its exact epoch')
          }
          epoch = classifiedEpoch
        }
      } catch {
        classification = 'invalid'
        observerFailed = true
      }
      if (classification === 'completed' || classification === 'skip') continue
      const id = JSON.stringify([message.sequenceID, frameID(message.topicID, message.payload)])
      if (!obligation.occurrences.has(id)) {
        const occurrence: Occurrence = {
          topicID: message.topicID,
          position: message.sequenceID,
          bytes: message.payload,
          epoch,
        }
        state.retain(occurrence)
        obligation.occurrences.set(id, occurrence)
      }
      ticket.observed(message.payload.byteLength)
    }
    if (observerFailed) throw new Error('Drain observation failed')
  }
  try {
    await stageHeld()
  } catch {
    return result({ kind: 'failed', reason: 'storage-failed' })
  }
  for (let pages = 0; pages < params.budget.pages; pages++) {
    const controller = new AbortController()
    const ticket = reservation.reserve(observe)
    if (ticket === null) return result({ kind: 'continue', reason: 'fetch-capacity', frontier })
    const deadline = ScheduledTimeout.in(params.deadlineMs)
    const unsubscribe = onAbort(deadline.signal, () => controller.abort(deadline.signal.reason))
    let response: HubFetchTopicResult
    try {
      // Observation and debt settlement follow the underlying request, even after the deadline.
      const request = Promise.resolve(
        params.fetch(frontier, ticket.limit, controller.signal, ticket),
      )
        .then((page) => {
          ticket.observe(page)
          return page
        })
        .finally(() => ticket.release(0))
      response = await raceSignal(request, controller.signal)
      validatePage(response, obligation.topicID, frontier, previousHead)
    } catch (error) {
      if (controller.signal.aborted) return result({ kind: 'failed', reason: 'fetch-stalled' })
      // A synchronous fetch failure has no underlying request to release the ticket.
      ticket.release(0)
      if (error instanceof Error && error.name === 'AppFetchBusyError') {
        return result({ kind: 'continue', reason: 'busy', frontier })
      }
      return result({ kind: 'failed', reason: 'fetch-failed' })
    } finally {
      unsubscribe()
      deadline.cancel()
    }
    targetHead ??= response.head
    previousHead = response.head
    if (!state.active()) return result({ kind: 'continue', reason: 'budget', frontier })
    try {
      await stageHeld()
    } catch {
      return result({ kind: 'failed', reason: 'storage-failed' })
    }
    const last = response.messages.at(-1)?.sequenceID
    if (last != null) frontier = targetHead !== null && last > targetHead ? targetHead : last
    else if (response.gap || prefixUnknown) frontier = targetHead
    if (targetHead === null || (frontier !== null && frontier >= targetHead)) {
      if (obligation.occurrences.size > 0 || state.retained().length > 0)
        return result({ kind: 'continue', reason: 'budget', frontier })
      return result(prefixUnknown ? { kind: 'prefix-unknown' } : { kind: 'settled', frontier })
    }
  }
  return result({ kind: 'continue', reason: 'budget', frontier })
}
