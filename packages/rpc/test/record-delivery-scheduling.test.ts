import { expect, test } from 'vitest'

import { nextTurnDelay } from '../src/record-delivery-executor.js'

// Cross every accepted presence/expiry class with every boolean combination.
const cases = [null, 0, 17].flatMap((discoveryBackoff) =>
  [null, 0, 23].flatMap((finishBackoff) =>
    [null, 0, 31].flatMap((dispatchBackoff) =>
      [null, 0, 47].flatMap((waitingPoll) =>
        [false, true].flatMap((finishingDebt) =>
          [false, true].flatMap((requested) =>
            [false, true].map((expedite) => {
              const state = {
                discoveryBackoff,
                finishBackoff,
                dispatchBackoff,
                waitingPoll,
                finishingDebt,
                requested,
                expedite,
              }
              // Precedence is the contract: failed finish, new finishing proof,
              // discovery, dispatch (only this may be expedited), request, wait, park.
              const priorities = [
                finishBackoff,
                finishingDebt ? 0 : null,
                discoveryBackoff,
                dispatchBackoff === null ? null : expedite ? 0 : dispatchBackoff,
                requested ? 0 : null,
                waitingPoll,
              ]
              return { state, expected: priorities.find((value) => value !== null) ?? 'park' }
            }),
          ),
        ),
      ),
    ),
  ),
)

test.each(cases)('next turn $state -> $expected', ({ state, expected }) => {
  expect(nextTurnDelay(state)).toBe(expected)
})

test.each(cases)('next turn invariants $state', ({ state }) => {
  const result = nextTurnDelay(state)
  if (state.finishBackoff !== null && state.finishBackoff > 0) expect(result).toBeGreaterThan(0)
  if (
    state.finishBackoff === null &&
    !state.finishingDebt &&
    state.discoveryBackoff !== null &&
    state.discoveryBackoff > 0
  )
    expect(result).toBeGreaterThan(0)
  const toggled = nextTurnDelay({ ...state, expedite: !state.expedite })
  const dispatchDecides =
    state.finishBackoff === null &&
    !state.finishingDebt &&
    state.discoveryBackoff === null &&
    state.dispatchBackoff !== null
  if (!dispatchDecides) expect(toggled).toBe(result)
  else if (state.dispatchBackoff !== 0) expect(toggled).not.toBe(result)
  const empty =
    state.finishBackoff === null &&
    state.discoveryBackoff === null &&
    state.dispatchBackoff === null &&
    state.waitingPoll === null &&
    !state.finishingDebt &&
    !state.requested
  // Expedite alone is a wake hint, not work: it cannot keep an empty task alive.
  expect(result === 'park').toBe(empty)
})
