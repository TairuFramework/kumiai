import { describe, expect, test } from 'vitest'

import type { GroupAnchor } from '../src/anchor.js'
import * as foldModule from '../src/fold.js'
import { type FoldDrop, type FoldInput, foldLedger, type LedgerReducer } from '../src/fold.js'

type AdminOp = { op: 'grant' | 'revoke' }
type AdminState = { admins: ReadonlySet<string> }

const adminReducer: LedgerReducer<AdminOp, AdminState> = {
  type: 'admin',
  seed(anchor) {
    return { admins: new Set([anchor.creatorDID]) }
  },
  verifyAuthority({ verified, stateSoFar: state }) {
    return state.admins.has(verified.issuer)
  },
  apply({ verified, stateSoFar: state }) {
    const admins = new Set(state.admins)
    if (verified.entry.value.op === 'grant') {
      admins.add(verified.entry.subject)
    } else {
      admins.delete(verified.entry.subject)
    }
    return { admins }
  },
}

const GROUP = 'did:group:g'
const ALICE = 'did:alice'
const BOB = 'did:bob'
const CAROL = 'did:carol'
const DAVE = 'did:dave'

const anchor: GroupAnchor = { creatorDID: ALICE, version: 1 }

type OpParams = {
  issuer: string
  target: string
  action: 'grant' | 'revoke'
  entryID: string
}

function op({ issuer, target, action, entryID }: OpParams): FoldInput<AdminOp> {
  return {
    entryID,
    verified: {
      issuer,
      entry: { type: 'admin', groupID: GROUP, subject: target, value: { op: action } },
    },
  }
}

type GrantParams = {
  issuer: string
  target: string
  entryID: string
}

function grant({ issuer, target, entryID }: GrantParams): FoldInput<AdminOp> {
  return op({ issuer, target, action: 'grant', entryID })
}

type RevokeParams = {
  issuer: string
  target: string
  entryID: string
}

function revoke({ issuer, target, entryID }: RevokeParams): FoldInput<AdminOp> {
  return op({ issuer, target, action: 'revoke', entryID })
}

describe('foldLedger', () => {
  test('a caller defines a reducer, folds a list, and reads the projection', () => {
    const entries: Array<FoldInput<AdminOp>> = [
      grant({ issuer: ALICE, target: BOB, entryID: '1' }),
      grant({ issuer: BOB, target: CAROL, entryID: '2' }),
    ]

    const state = foldLedger({ entries, anchor, reducer: adminReducer })

    expect([...state.admins].sort()).toEqual([ALICE, BOB, CAROL].sort())
  })

  test('folds in caller order, imposing no order of its own', () => {
    const forward: Array<FoldInput<AdminOp>> = [
      grant({ issuer: ALICE, target: BOB, entryID: '1' }),
      revoke({ issuer: ALICE, target: BOB, entryID: '2' }),
    ]
    const reversed: Array<FoldInput<AdminOp>> = [
      revoke({ issuer: ALICE, target: BOB, entryID: '2' }),
      grant({ issuer: ALICE, target: BOB, entryID: '1' }),
    ]

    const forwardState = foldLedger({ entries: forward, anchor, reducer: adminReducer })
    const reversedState = foldLedger({ entries: reversed, anchor, reducer: adminReducer })

    expect([...forwardState.admins]).toEqual([ALICE])
    expect([...reversedState.admins].sort()).toEqual([ALICE, BOB].sort())
    expect(forwardState.admins).not.toEqual(reversedState.admins)
  })

  test('same entries in the same order, built two ways, fold to equal state', () => {
    const built = [
      grant({ issuer: ALICE, target: BOB, entryID: '1' }),
      grant({ issuer: BOB, target: CAROL, entryID: '2' }),
      revoke({ issuer: ALICE, target: BOB, entryID: '3' }),
    ]
    const spread: Array<FoldInput<AdminOp>> = [...built]
    const pushed: Array<FoldInput<AdminOp>> = []
    for (const entry of built) {
      pushed.push(entry)
    }

    const spreadState = foldLedger({ entries: spread, anchor, reducer: adminReducer })
    const pushedState = foldLedger({ entries: pushed, anchor, reducer: adminReducer })

    expect([...spreadState.admins].sort()).toEqual([...pushedState.admins].sort())
  })

  test('authority is checked against state-so-far, so rotation is sound', () => {
    const entries: Array<FoldInput<AdminOp>> = [
      grant({ issuer: ALICE, target: BOB, entryID: '1' }),
      grant({ issuer: BOB, target: CAROL, entryID: '2' }),
      revoke({ issuer: ALICE, target: BOB, entryID: '3' }),
    ]

    const state = foldLedger({ entries, anchor, reducer: adminReducer })

    expect(state.admins.has(CAROL)).toBe(true)
    expect(state.admins.has(BOB)).toBe(false)
    expect(state.admins.has(ALICE)).toBe(true)
  })

  test('an entry of an unrelated type is dropped and leaves state unchanged', () => {
    const unrelated: FoldInput<AdminOp> = {
      entryID: 'x',
      verified: {
        issuer: ALICE,
        entry: { type: 'message', groupID: GROUP, subject: BOB, value: { op: 'grant' } },
      },
    }
    const drops: Array<FoldDrop> = []

    const state = foldLedger({
      entries: [unrelated],
      anchor,
      reducer: adminReducer,
      onDrop: (drop) => drops.push(drop),
    })

    expect([...state.admins]).toEqual([ALICE])
    expect(drops).toHaveLength(1)
    expect(drops[0]).toMatchObject({ entryID: 'x', type: 'message' })
    expect(drops[0]?.reason).toContain('type')
  })

  test('an unauthorized issuer is dropped; the fold runs on and a now-authorized issuer applies', () => {
    const entries: Array<FoldInput<AdminOp>> = [
      grant({ issuer: BOB, target: CAROL, entryID: '1' }),
      grant({ issuer: ALICE, target: BOB, entryID: '2' }),
      grant({ issuer: BOB, target: DAVE, entryID: '3' }),
    ]
    const drops: Array<FoldDrop> = []

    const state = foldLedger({
      entries,
      anchor,
      reducer: adminReducer,
      onDrop: (drop) => drops.push(drop),
    })

    expect(state.admins.has(CAROL)).toBe(false)
    expect(state.admins.has(BOB)).toBe(true)
    expect(state.admins.has(DAVE)).toBe(true)
    expect(drops).toHaveLength(1)
    expect(drops[0]).toMatchObject({ entryID: '1', type: 'admin' })
    expect(drops[0]?.reason).toContain('authorized')
  })

  test('a frozen input array is neither mutated nor a source of error', () => {
    const entries = Object.freeze([
      grant({ issuer: ALICE, target: BOB, entryID: '1' }),
      grant({ issuer: BOB, target: CAROL, entryID: '2' }),
    ]) as ReadonlyArray<FoldInput<AdminOp>>
    const before = [...entries]

    expect(() =>
      foldLedger({ entries: entries as Array<FoldInput<AdminOp>>, anchor, reducer: adminReducer }),
    ).not.toThrow()
    expect([...entries]).toEqual(before)
    expect(entries[0]?.entryID).toBe('1')
    expect(entries[1]?.entryID).toBe('2')
  })

  test('the module surface is replay-only: foldLedger is the only fold entry point', () => {
    const valueExports = Object.keys(foldModule).sort()
    expect(valueExports).toEqual(['foldLedger'])
    expect(typeof foldModule.foldLedger).toBe('function')
    expect(foldModule).not.toHaveProperty('applyEntry')
    expect(foldModule).not.toHaveProperty('foldIncremental')
    expect(foldModule).not.toHaveProperty('watermark')
  })
})
