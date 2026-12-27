import { setImmediate } from 'node:timers/promises'
import { describe, expect, test, vi } from 'vitest'

import { type LaneResult, type PendingCommit, RecoveryRequiredError } from '../src/commit.js'
import {
  type CommitWithRecoveryParams,
  commitThroughPeer,
  commitWithRecovery,
  isRecoveryRequired,
  type LaneResultHandlers,
  type PeerRecoveryResult,
  type RecoveryDriverPeer,
  recoverThroughPeer,
  reissueLedgerTokens,
  settleLaneResult,
} from '../src/commit-driver.js'
import { PeerErrors } from '../src/error-registry.js'

const landed: LaneResult = {}
const build = async (): Promise<PendingCommit> => ({
  commit: new Uint8Array([1]),
  tokens: [],
  bodies: [],
  kind: 'ledger',
  journal: new Uint8Array(),
  hubWitness: null,
  onDiscarded: () => {},
  onAccepted: async () => {},
})

type Step = { error: unknown } | { result: LaneResult }

function fixture(params: { steps: Array<Step>; recovery?: PeerRecoveryResult }) {
  const events: Array<string> = []
  const steps = [...params.steps]
  const commit = vi.fn(async ({ build }: { build: () => Promise<PendingCommit | null> }) => {
    await build()
    events.push('commit')
    const step = steps.shift()
    if (step == null) throw new Error('unexpected commit')
    if ('error' in step) throw step.error
    return step.result
  })
  const recover = vi.fn(async () => {
    events.push('recover')
    return params.recovery ?? { advanced: true, reenact: [] }
  })
  const peer: RecoveryDriverPeer = { commit, recover }
  const handlers: LaneResultHandlers = {
    onLostMembership: vi.fn(async () => {}),
    onLostLedger: vi.fn(async () => {}),
    onRefused: vi.fn(async () => {}),
    onReenact: vi.fn(async () => {}),
    onHousekeepingError: vi.fn(),
  }
  const loadAnchor = vi.fn(async (): Promise<{ pending?: unknown } | null> => null)
  const gatherLedger = vi.fn(async () => {
    events.push('gather')
  })
  return { peer, commit, recover, handlers, loadAnchor, gatherLedger, build, events }
}

function gate(): RecoveryRequiredError {
  return new RecoveryRequiredError('recovery needed')
}

describe('commitWithRecovery', () => {
  test('gather can clear the gate without recovering', async () => {
    const f = fixture({ steps: [{ error: gate() }, { result: landed }] })
    expect(await commitWithRecovery(f)).toBe(landed)
    expect(f.events).toEqual(['commit', 'gather', 'commit'])
  })

  test('recovers after gather cannot clear the gate', async () => {
    const f = fixture({ steps: [{ error: gate() }, { error: gate() }, { result: landed }] })
    expect(await commitWithRecovery(f)).toBe(landed)
    expect(f.events).toEqual(['commit', 'gather', 'commit', 'recover', 'commit'])
  })

  test.each([PeerErrors.create('RECOVERY_REQUIRED'), PeerErrors.params('RECOVERY_REQUIRED')])(
    'accepts a gate reconstructed by reason: %j',
    async (error) => {
      const f = fixture({ steps: [{ error }, { error }, { result: landed }] })
      expect(await commitWithRecovery(f)).toBe(landed)
      expect(f.recover).toHaveBeenCalledOnce()
    },
  )

  test('reissues recovery tokens before retrying the original build', async () => {
    const f = fixture({
      steps: [{ error: gate() }, { error: gate() }, { result: landed }, { result: landed }],
      recovery: { advanced: true, reenact: ['token-1'] },
    })
    f.handlers.onReenact = async (tokens) => {
      f.events.push('reenact')
      return reissueLedgerTokens({
        peer: f.peer,
        tokens,
        readLedger: async () => [],
        tokenID: (token) => token,
        build: () => build,
      })
    }
    expect(await commitWithRecovery(f)).toBe(landed)
    expect(f.events).toEqual([
      'commit',
      'gather',
      'commit',
      'recover',
      'reenact',
      'commit',
      'commit',
    ])
  })

  test('settles recovery tokens before rejecting a nonadvancing recovery', async () => {
    const original = gate()
    const f = fixture({
      steps: [{ error: original }, { error: gate() }],
      recovery: { advanced: false, reenact: ['token-1'] },
    })
    await expect(commitWithRecovery(f)).rejects.toBe(original)
    expect(f.handlers.onReenact).toHaveBeenCalledWith(['token-1'])
    expect(f.recover).toHaveBeenCalledOnce()
    expect(f.commit).toHaveBeenCalledTimes(2)
  })

  test.each([true, false])(
    'awaits recovery reenact completion when advanced is %s',
    async (advanced) => {
      const original = gate()
      const f = fixture({
        steps: [{ error: original }, { error: gate() }, { result: landed }],
        recovery: { advanced, reenact: ['token-1'] },
      })
      const reenact = Promise.withResolvers<void>()
      f.handlers.onReenact = async (tokens) => {
        expect(tokens).toEqual(['token-1'])
        f.events.push('reenact')
        await reenact.promise
        f.events.push('reenact settled')
      }
      let settled = false
      const outcome = commitWithRecovery(f).then(
        (result) => {
          settled = true
          return result
        },
        (error: unknown) => {
          settled = true
          return error
        },
      )
      await setImmediate()
      expect(f.events).toEqual(['commit', 'gather', 'commit', 'recover', 'reenact'])
      expect(settled).toBe(false)
      reenact.resolve()
      expect(await outcome).toBe(advanced ? landed : original)
      expect(f.events).toEqual([
        'commit',
        'gather',
        'commit',
        'recover',
        'reenact',
        'reenact settled',
        ...(advanced ? ['commit'] : []),
      ])
    },
  )

  test.each(['gather', 'recovery'] as const)(
    'settles the %s retry result before returning it',
    async (stage) => {
      const result: LaneResult = {
        lost: { kind: 'ledger', tokens: ['lost'], journal: new Uint8Array() },
        reenact: ['reenact'],
      }
      const f = fixture({
        steps: [
          { error: gate() },
          ...(stage === 'recovery' ? [{ error: gate() }] : []),
          { result },
        ],
      })
      f.handlers.onLostLedger = async (lost) => {
        expect(lost).toBe(result.lost)
        f.events.push('lost')
      }
      f.handlers.onReenact = async (tokens) => {
        expect(tokens).toEqual(['reenact'])
        f.events.push('reenact')
      }
      expect(await commitWithRecovery(f)).toBe(result)
      expect(f.events).toEqual([
        'commit',
        'gather',
        'commit',
        ...(stage === 'recovery' ? ['recover', 'commit'] : []),
        'lost',
        'reenact',
      ])
    },
  )

  test('reports a rejected recovery and preserves the original error', async () => {
    const original = gate()
    const failure = new Error('recover failed')
    const f = fixture({ steps: [{ error: original }, { error: gate() }] })
    f.recover.mockRejectedValue(failure)
    const onRecoveryError = vi.fn()
    await expect(commitWithRecovery({ ...f, onRecoveryError })).rejects.toBe(original)
    expect(onRecoveryError).toHaveBeenCalledWith(failure)
    expect(f.recover).toHaveBeenCalledOnce()
  })

  test('a final gate propagates without recovering again', async () => {
    const final = gate()
    const f = fixture({ steps: [{ error: gate() }, { error: gate() }, { error: final }] })
    await expect(commitWithRecovery(f)).rejects.toBe(final)
    expect(f.recover).toHaveBeenCalledOnce()
    expect(f.commit).toHaveBeenCalledTimes(3)
  })

  test('passes through unrelated errors without gathering or recovering', async () => {
    const error = new Error('failed')
    const f = fixture({ steps: [{ error }] })
    await expect(commitWithRecovery(f)).rejects.toBe(error)
    expect(f.gatherLedger).not.toHaveBeenCalled()
    expect(f.recover).not.toHaveBeenCalled()
  })

  test('pending anchor skips gather and retry', async () => {
    const f = fixture({ steps: [{ error: gate() }, { result: landed }] })
    f.loadAnchor.mockResolvedValue({ pending: {} })
    f.gatherLedger.mockRejectedValue(new Error('gather must not run'))
    expect(await commitWithRecovery(f)).toBe(landed)
    expect(f.gatherLedger).not.toHaveBeenCalled()
    expect(f.events).toEqual(['commit', 'recover', 'commit'])
  })

  test('a recovery hold preserves the original error without recovering', async () => {
    const original = gate()
    const f = fixture({ steps: [{ error: original }, { error: gate() }] })
    await expect(
      commitWithRecovery({
        ...f,
        recoveryHeld: () => {
          f.events.push('hold')
          return true
        },
      }),
    ).rejects.toBe(original)
    expect(f.events).toEqual(['commit', 'gather', 'commit', 'hold'])
    expect(f.recover).not.toHaveBeenCalled()
  })

  test('gather success returns its retry result while recovery is held', async () => {
    const result: LaneResult = { reenact: [] }
    const f = fixture({ steps: [{ error: gate() }, { result }] })
    const recoveryHeld = vi.fn(() => true)
    expect(await commitWithRecovery({ ...f, recoveryHeld })).toBe(result)
    expect(f.events).toEqual(['commit', 'gather', 'commit'])
    expect(recoveryHeld).not.toHaveBeenCalled()
  })

  test('an explicit false hold permits recovery', async () => {
    const f = fixture({ steps: [{ error: gate() }, { error: gate() }, { result: landed }] })
    const recoveryHeld = () => {
      f.events.push('hold')
      return false
    }
    expect(await commitWithRecovery({ ...f, recoveryHeld })).toBe(landed)
    expect(f.events).toEqual(['commit', 'gather', 'commit', 'hold', 'recover', 'commit'])
  })

  test('captures dependencies before awaiting the initial commit', async () => {
    const f = fixture({ steps: [{ error: gate() }, { error: gate() }, { result: landed }] })
    const params: CommitWithRecoveryParams = { ...f }
    const outcome = commitWithRecovery(params)
    const unexpected = async (): Promise<never> => {
      throw new Error('mutated dependency')
    }
    params.peer = { commit: unexpected, recover: unexpected }
    params.build = unexpected
    params.loadAnchor = unexpected
    params.gatherLedger = unexpected
    params.handlers = { ...f.handlers, onReenact: unexpected }
    expect(await outcome).toBe(landed)
    expect(f.events).toEqual(['commit', 'gather', 'commit', 'recover', 'commit'])
  })

  test.each(['anchor', 'gather', 'retry'] as const)(
    'propagates a failure from %s',
    async (stage) => {
      const failure = new Error(stage)
      const f = fixture({ steps: [{ error: gate() }, { error: failure }] })
      if (stage === 'anchor') f.loadAnchor.mockRejectedValue(failure)
      if (stage === 'gather') f.gatherLedger.mockRejectedValue(failure)
      await expect(commitWithRecovery(f)).rejects.toBe(failure)
      expect(f.recover).not.toHaveBeenCalled()
    },
  )
})

test('recovery recognition accepts a matching reason', () => {
  expect(isRecoveryRequired({ name: 'RecoveryRequiredError' })).toBe(false)
  expect(isRecoveryRequired(gate())).toBe(true)
  expect(isRecoveryRequired(Object.assign(gate(), { name: 'RenamedError' }))).toBe(true)
  expect(isRecoveryRequired(PeerErrors.params('RECOVERY_REQUIRED'))).toBe(true)
  for (const value of [
    null,
    undefined,
    'RecoveryRequiredError',
    {},
    new Error('RecoveryRequiredError'),
  ])
    expect(isRecoveryRequired(value)).toBe(false)
})

describe('token reissue and housekeeping', () => {
  test('filters a held snapshot by identity while retaining order and duplicates', async () => {
    const f = fixture({ steps: [{ result: { reenact: ['ignored'] } }] })
    const rebuilt: Array<Array<string>> = []
    const readLedger = vi.fn(async () => ['held:old'])
    expect(
      await reissueLedgerTokens({
        peer: f.peer,
        tokens: ['next:one', 'held:new', 'next:one', 'last:two'],
        readLedger,
        tokenID: (token) => token.split(':')[0] ?? token,
        build: (tokens) => {
          rebuilt.push(tokens)
          return build
        },
      }),
    ).toBe(true)
    expect(rebuilt).toEqual([['next:one', 'next:one', 'last:two']])
    expect(readLedger).toHaveBeenCalledOnce()
    expect(f.commit).toHaveBeenCalledOnce()
    expect(f.handlers.onReenact).not.toHaveBeenCalled()
  })

  test('all held tokens skip building and committing', async () => {
    const f = fixture({ steps: [] })
    const rebuild = vi.fn(() => build)
    expect(
      await reissueLedgerTokens({
        peer: f.peer,
        tokens: ['held'],
        readLedger: async () => ['held'],
        tokenID: (token) => token,
        build: rebuild,
      }),
    ).toBe(false)
    expect(rebuild).not.toHaveBeenCalled()
    expect(f.commit).not.toHaveBeenCalled()
  })

  test.each(['invite', 'remove'] as const)(
    'routes lost %s to membership handling',
    async (kind) => {
      const lost = { kind, journal: new Uint8Array() }
      const f = fixture({ steps: [{ result: { lost } }] })
      await commitThroughPeer(f)
      expect(f.handlers.onLostMembership).toHaveBeenCalledWith(lost)
      expect(f.handlers.onLostLedger).not.toHaveBeenCalled()
    },
  )

  test('a lost renewal reaches the membership handler once and no ledger handler', async () => {
    const lost = { kind: 'renew' as const, journal: new Uint8Array() }
    const f = fixture({ steps: [{ result: { lost } }] })
    await commitThroughPeer(f)
    expect(f.handlers.onLostMembership).toHaveBeenCalledExactlyOnceWith(lost)
    expect(f.handlers.onLostLedger).not.toHaveBeenCalled()
  })

  test.each(['ledger', 'invite', 'remove', 'renew'] as const)(
    'a refused commit reaches onRefused once and no other handler (%s)',
    async (kind) => {
      const lost = { kind, journal: new Uint8Array(), refused: true as const }
      const f = fixture({ steps: [{ result: { lost } }] })
      await commitThroughPeer(f)
      expect(f.handlers.onRefused).toHaveBeenCalledExactlyOnceWith(lost)
      expect(f.handlers.onLostMembership).not.toHaveBeenCalled()
      expect(f.handlers.onLostLedger).not.toHaveBeenCalled()
      expect(f.handlers.onReenact).not.toHaveBeenCalled()
    },
  )

  test.each(['ledger', 'reenact', 'both'] as const)(
    'reissues %s once without processing nested results',
    async (mode) => {
      const lost = { kind: 'ledger' as const, tokens: ['lost'], journal: new Uint8Array() }
      const result: LaneResult = {
        ...(mode !== 'reenact' ? { lost } : {}),
        ...(mode !== 'ledger' ? { reenact: ['reenact'] } : {}),
      }
      const nested: LaneResult = { lost, reenact: ['nested'] }
      const f = fixture({ steps: [{ result }, { result: nested }, { result: nested }] })
      const issued: Array<Array<string>> = []
      const reissue = async (tokens: Array<string>) => {
        return reissueLedgerTokens({
          peer: f.peer,
          tokens,
          readLedger: async () => [],
          tokenID: (token) => token,
          build: (tokens) => {
            issued.push(tokens)
            return build
          },
        })
      }
      f.handlers.onLostLedger = async (lost) => {
        await reissue(lost.tokens)
      }
      f.handlers.onReenact = reissue
      expect(await commitThroughPeer(f)).toBe(result)
      expect(issued).toEqual(
        mode === 'both' ? [['lost'], ['reenact']] : [[mode === 'ledger' ? 'lost' : 'reenact']],
      )
      expect(f.commit).toHaveBeenCalledTimes(mode === 'both' ? 3 : 2)
    },
  )

  test('an all-held reenact list does not reenter the lane', async () => {
    const f = fixture({ steps: [{ result: { reenact: ['held'] } }] })
    f.handlers.onReenact = async (tokens) => {
      return reissueLedgerTokens({
        peer: f.peer,
        tokens,
        readLedger: async () => ['held'],
        tokenID: (token) => token,
        build: () => build,
      })
    }
    await commitThroughPeer(f)
    expect(f.commit).toHaveBeenCalledOnce()
  })

  test('loss failure skips reenact and returns the accepted result', async () => {
    const result: LaneResult = {
      lost: { kind: 'ledger', tokens: ['lost'], journal: new Uint8Array() },
      reenact: ['reenact'],
    }
    const f = fixture({ steps: [{ result }] })
    const error = gate()
    f.handlers.onLostLedger = async () => {
      throw error
    }
    expect(await commitWithRecovery(f)).toBe(result)
    expect(f.handlers.onHousekeepingError).toHaveBeenCalledWith(error)
    expect(f.handlers.onReenact).not.toHaveBeenCalled()
    expect(f.recover).not.toHaveBeenCalled()
  })

  test('empty reenact is skipped and observer exceptions propagate', async () => {
    const f = fixture({ steps: [] })
    await settleLaneResult({ result: { reenact: [] }, handlers: f.handlers })
    expect(f.handlers.onReenact).not.toHaveBeenCalled()
    const error = new Error('observer failed')
    f.handlers.onReenact = async () => {
      throw gate()
    }
    f.handlers.onHousekeepingError = () => {
      throw error
    }
    await expect(
      settleLaneResult({ result: { reenact: ['token'] }, handlers: f.handlers }),
    ).rejects.toBe(error)
  })
})

test('build retry has no attempt ceiling and retries the same deferred build', async () => {
  const error = new Error('conflict')
  const f = fixture({
    steps: [...Array.from({ length: 100 }, () => ({ error })), { result: landed }],
  })
  const retryBuild = vi.fn(async () => true)
  expect(await commitThroughPeer({ ...f, retryBuild })).toBe(landed)
  expect(retryBuild).toHaveBeenCalledTimes(100)
  expect(retryBuild).toHaveBeenCalledWith({ error })
  expect(f.commit.mock.calls.every(([params]) => params.build === build)).toBe(true)
})

test('retryBuild false rethrows and a retry callback rejection propagates', async () => {
  const error = new Error('build failed')
  const f = fixture({ steps: [{ error }] })
  await expect(commitThroughPeer({ ...f, retryBuild: async () => false })).rejects.toBe(error)
  const failure = new Error('retry failed')
  const other = fixture({ steps: [{ error }] })
  await expect(
    commitThroughPeer({
      ...other,
      retryBuild: async () => {
        throw failure
      },
    }),
  ).rejects.toBe(failure)
})

test('raw recovery settles reenact and returns the same result', async () => {
  const recovery = { advanced: false, reenact: ['token'] }
  const f = fixture({ steps: [{ result: landed }], recovery })
  f.handlers.onReenact = vi.fn(async (tokens) => {
    return reissueLedgerTokens({
      peer: f.peer,
      tokens,
      readLedger: async () => [],
      tokenID: (token) => token,
      build: () => build,
    })
  })
  expect(await recoverThroughPeer(f)).toBe(recovery)
  expect(f.commit).toHaveBeenCalledOnce()
  expect(f.handlers.onReenact).toHaveBeenCalledWith(['token'])
  expect(f.recover).toHaveBeenCalledOnce()
  const failure = new Error('recover failed')
  f.recover.mockRejectedValue(failure)
  await expect(recoverThroughPeer(f)).rejects.toBe(failure)
})

test('recovery observer exceptions propagate unguarded', async () => {
  const f = fixture({ steps: [{ error: gate() }, { error: gate() }] })
  f.recover.mockRejectedValue(new Error('recover failed'))
  const failure = new Error('observer failed')
  await expect(
    commitWithRecovery({
      ...f,
      onRecoveryError: () => {
        throw failure
      },
    }),
  ).rejects.toBe(failure)
})

test('token reissue uses the build retry loop', async () => {
  const error = new Error('conflict')
  const f = fixture({ steps: [{ error }, { result: landed }] })
  expect(
    await reissueLedgerTokens({
      peer: f.peer,
      tokens: ['token'],
      readLedger: async () => [],
      tokenID: (token) => token,
      build: () => build,
      retryBuild: async ({ error: caught }) => caught === error,
    }),
  ).toBe(true)
  expect(f.commit).toHaveBeenCalledTimes(2)
})

test('advanced raw recovery waits for reenact before returning its result', async () => {
  const recovery = { advanced: true, reenact: ['token'] }
  const f = fixture({ steps: [], recovery })
  const reenact = Promise.withResolvers<void>()
  f.handlers.onReenact = async (tokens) => {
    expect(tokens).toEqual(['token'])
    f.events.push('reenact')
    await reenact.promise
  }
  let settled = false
  const outcome = recoverThroughPeer(f).then((result) => {
    settled = true
    return result
  })
  await setImmediate()
  expect(f.events).toEqual(['recover', 'reenact'])
  expect(settled).toBe(false)
  reenact.resolve()
  expect(await outcome).toBe(recovery)
})

test('reads reenact once while settling a lane result', async () => {
  const f = fixture({ steps: [] })
  let reads = 0
  const result: LaneResult = {
    get reenact() {
      reads += 1
      return reads === 1 ? ['token'] : []
    },
  }
  await settleLaneResult({ result, handlers: f.handlers })
  expect(f.handlers.onReenact).toHaveBeenCalledWith(['token'])
  expect(reads).toBe(1)
})
