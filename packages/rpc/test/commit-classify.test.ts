import { describe, expect, test } from 'vitest'

import {
  type CommitClassifierState,
  classifyCommit,
  digestAppliedCommit,
  UNKNOWN_FRAME_VERSION,
} from '../src/classify.js'

const s3Commit = new Uint8Array([3, 3, 3])
const s4Commit = new Uint8Array([4, 4, 4])
const otherCommit = new Uint8Array([7, 7, 7])

function bob(overrides: Partial<CommitClassifierState> = {}): CommitClassifierState {
  return {
    localDID: 'bob',
    epoch: 5,
    appliedByEpoch: new Map([
      [3, { sequenceID: 's3', digest: digestAppliedCommit(s3Commit) }],
      [4, { sequenceID: 's4', digest: digestAppliedCommit(s4Commit) }],
    ]),
    ...overrides,
  }
}

describe('the cursor table', () => {
  test('a frame at this peer’s epoch, from another member, is handed to the port', () => {
    expect(
      classifyCommit({
        header: { epoch: 5, committerDID: 'alice' },
        sequenceID: 's9',
        commitDigest: null,
        state: bob(),
      }),
    ).toEqual({
      row: 'apply',
    })
  })

  test('a frame from an epoch BELOW this peer’s, that it holds no record for, is history', () => {
    expect(
      classifyCommit({
        header: { epoch: 1, committerDID: 'alice' },
        sequenceID: 's1',
        commitDigest: null,
        state: bob(),
      }),
    ).toEqual({
      row: 'history',
    })
  })

  test('a frame from an epoch AHEAD of this peer’s is proof the group moved on without it', () => {
    expect(
      classifyCommit({
        header: { epoch: 6, committerDID: 'alice' },
        sequenceID: 's9',
        commitDigest: null,
        state: bob(),
      }),
    ).toEqual({
      row: 'ahead',
    })
  })

  test('a second, different commit at an epoch this peer enacted is a fork', () => {
    expect(
      classifyCommit({
        header: { epoch: 3, committerDID: 'alice' },
        sequenceID: 's7',
        commitDigest: digestAppliedCommit(otherCommit),
        state: bob(),
      }),
    ).toEqual({
      row: 'fork',
      appliedSequenceID: 's3',
      branch: 'winning',
    })
    expect(
      classifyCommit({
        header: { epoch: 3, committerDID: 'alice' },
        sequenceID: 's1',
        commitDigest: digestAppliedCommit(otherCommit),
        state: bob(),
      }),
    ).toEqual({
      row: 'fork',
      appliedSequenceID: 's3',
      branch: 'losing',
    })
  })

  test('the SAME commit at an epoch this peer enacted is not a fork', () => {
    expect(
      classifyCommit({
        header: { epoch: 3, committerDID: 'alice' },
        sequenceID: 's3',
        commitDigest: digestAppliedCommit(s3Commit),
        state: bob(),
      }),
    ).toEqual({
      row: 'history',
    })
  })

  test('the same commit re-served at ANOTHER position is history, above or below the original', () => {
    const replay = digestAppliedCommit(s3Commit)
    expect(
      classifyCommit({
        header: { epoch: 3, committerDID: 'alice' },
        sequenceID: 's7',
        commitDigest: replay,
        state: bob(),
      }),
    ).toEqual({
      row: 'history',
    })
    expect(
      classifyCommit({
        header: { epoch: 3, committerDID: 'alice' },
        sequenceID: 's1',
        commitDigest: replay,
        state: bob(),
      }),
    ).toEqual({
      row: 'history',
    })
  })

  test('the SAME position naming a DIFFERENT commit still forks — the digest is the test, not the position', () => {
    expect(
      classifyCommit({
        header: { epoch: 3, committerDID: 'alice' },
        sequenceID: 's3',
        commitDigest: digestAppliedCommit(otherCommit),
        state: bob(),
      }),
    ).toEqual({
      row: 'fork',
      appliedSequenceID: 's3',
      branch: 'winning',
    })
  })

  test('a genuinely different commit still forks, at a position either side of the record', () => {
    const other = digestAppliedCommit(otherCommit)
    expect(
      classifyCommit({
        header: { epoch: 3, committerDID: 'alice' },
        sequenceID: 's7',
        commitDigest: other,
        state: bob(),
      }),
    ).toEqual({
      row: 'fork',
      appliedSequenceID: 's3',
      branch: 'winning',
    })
    expect(
      classifyCommit({
        header: { epoch: 3, committerDID: 'alice' },
        sequenceID: 's1',
        commitDigest: other,
        state: bob(),
      }),
    ).toEqual({
      row: 'fork',
      appliedSequenceID: 's3',
      branch: 'losing',
    })
  })

  test('with no digest to compare, it is always history — miss a fork, never invent one', () => {
    expect(
      classifyCommit({
        header: { epoch: 3, committerDID: 'alice' },
        sequenceID: 's3',
        commitDigest: null,
        state: bob(),
      }),
    ).toEqual({
      row: 'history',
    })
    expect(
      classifyCommit({
        header: { epoch: 3, committerDID: 'alice' },
        sequenceID: 's7',
        commitDigest: null,
        state: bob(),
      }),
    ).toEqual({
      row: 'history',
    })
  })

  test("this peer's own commit, at the epoch it is still at, heals", () => {
    expect(
      classifyCommit({
        header: { epoch: 5, committerDID: 'bob' },
        sequenceID: 's9',
        commitDigest: null,
        state: bob(),
      }),
    ).toEqual({
      row: 'own-unmerged',
    })
  })

  test('bytes that are not a commit are poison', () => {
    expect(
      classifyCommit({ header: null, sequenceID: 's9', commitDigest: null, state: bob() }),
    ).toEqual({ row: 'poison' })
  })

  test('a frame in a wire version this build cannot read is AHEAD, and not poison', () => {
    expect(
      classifyCommit({
        header: UNKNOWN_FRAME_VERSION,
        sequenceID: 's9',
        commitDigest: null,
        state: bob(),
      }),
    ).toEqual({ row: 'ahead' })
    expect(
      classifyCommit({
        header: UNKNOWN_FRAME_VERSION,
        sequenceID: 's9',
        commitDigest: null,
        state: bob(),
      }),
    ).not.toEqual({ row: 'poison' })
  })

  test('it is ahead whatever this peer’s epoch is: no epoch was readable to compare', () => {
    for (const epoch of [0, 1, 5, 99]) {
      expect(
        classifyCommit({
          header: UNKNOWN_FRAME_VERSION,
          sequenceID: 's9',
          commitDigest: null,
          state: bob({ epoch }),
        }),
      ).toEqual({
        row: 'ahead',
      })
    }
  })

  describe('the epoch is cleartext and the committer needs a key, so the rows split on which they use', () => {
    test('a frame AHEAD is ahead on its epoch alone', () => {
      expect(
        classifyCommit({
          header: { epoch: 6 },
          sequenceID: 's9',
          commitDigest: null,
          state: bob(),
        }),
      ).toEqual({ row: 'ahead' })
    })

    test('a frame BELOW is history on its epoch alone', () => {
      expect(
        classifyCommit({
          header: { epoch: 1 },
          sequenceID: 's1',
          commitDigest: null,
          state: bob(),
        }),
      ).toEqual({ row: 'history' })
    })

    test('the fork check runs on the epoch and the commit, and never on the committer', () => {
      expect(
        classifyCommit({
          header: { epoch: 3 },
          sequenceID: 's7',
          commitDigest: digestAppliedCommit(otherCommit),
          state: bob(),
        }),
      ).toEqual({
        row: 'fork',
        appliedSequenceID: 's3',
        branch: 'winning',
      })
      expect(
        classifyCommit({
          header: { epoch: 3 },
          sequenceID: 's1',
          commitDigest: digestAppliedCommit(otherCommit),
          state: bob(),
        }),
      ).toEqual({
        row: 'fork',
        appliedSequenceID: 's3',
        branch: 'losing',
      })
    })

    test('at this peer’s OWN epoch a missing committer is poison — never own-unmerged, never apply', () => {
      expect(
        classifyCommit({
          header: { epoch: 5 },
          sequenceID: 's9',
          commitDigest: null,
          state: bob(),
        }),
      ).toEqual({ row: 'poison' })
    })

    test('an EXTERNAL header buys no exemption: no committer at this epoch is still poison', () => {
      expect(
        classifyCommit({
          header: { epoch: 5, external: true },
          sequenceID: 's9',
          commitDigest: null,
          state: bob(),
        }),
      ).toEqual({
        row: 'poison',
      })
      expect(
        classifyCommit({
          header: { epoch: 5, external: true },
          sequenceID: 's9',
          commitDigest: null,
          state: bob(),
        }),
      ).not.toEqual({
        row: 'own-unmerged',
      })
      expect(
        classifyCommit({
          header: { epoch: 5, committerDID: 'zoe', external: true },
          sequenceID: 's9',
          commitDigest: null,
          state: bob(),
        }),
      ).toEqual({ row: 'apply' })
    })

    test('own-unmerged still requires the committer, and still only its own', () => {
      expect(
        classifyCommit({
          header: { epoch: 5, committerDID: 'bob' },
          sequenceID: 's9',
          commitDigest: null,
          state: bob(),
        }),
      ).toEqual({
        row: 'own-unmerged',
      })
      expect(
        classifyCommit({
          header: { epoch: 5, committerDID: 'mallory' },
          sequenceID: 's9',
          commitDigest: null,
          state: bob(),
        }),
      ).toEqual({
        row: 'apply',
      })
    })
  })

  describe('the rows are evaluated in the order written', () => {
    test('epoch is settled before authorship: this peer’s own commit at an epoch it has PASSED is history', () => {
      expect(
        classifyCommit({
          header: { epoch: 2, committerDID: 'bob' },
          sequenceID: 's2',
          commitDigest: null,
          state: bob(),
        }),
      ).toEqual({
        row: 'history',
      })
      expect(
        classifyCommit({
          header: { epoch: 3, committerDID: 'bob' },
          sequenceID: 's7',
          commitDigest: digestAppliedCommit(otherCommit),
          state: bob(),
        }),
      ).toEqual({
        row: 'fork',
        appliedSequenceID: 's3',
        branch: 'winning',
      })
    })

    test('“ahead” is settled before “history”, and a Welcome joiner still reads history as history', () => {
      const joiner: CommitClassifierState = {
        localDID: 'dave',
        epoch: 4,
        appliedByEpoch: new Map(),
      }
      expect(
        classifyCommit({
          header: { epoch: 0, committerDID: 'alice' },
          sequenceID: 's1',
          commitDigest: null,
          state: joiner,
        }),
      ).toEqual({
        row: 'history',
      })
      expect(
        classifyCommit({
          header: { epoch: 3, committerDID: 'alice' },
          sequenceID: 's4',
          commitDigest: null,
          state: joiner,
        }),
      ).toEqual({
        row: 'history',
      })
      expect(
        classifyCommit({
          header: { epoch: 4, committerDID: 'alice' },
          sequenceID: 's5',
          commitDigest: null,
          state: joiner,
        }),
      ).toEqual({
        row: 'apply',
      })
      const risen: CommitClassifierState = { ...joiner, epoch: 5 }
      expect(
        classifyCommit({
          header: { epoch: 5, committerDID: 'alice' },
          sequenceID: 's6',
          commitDigest: null,
          state: risen,
        }),
      ).toEqual({
        row: 'apply',
      })
    })

    test('history is settled before the fork check: no record for that epoch is not a fork', () => {
      const joiner = bob({ appliedByEpoch: new Map() })
      expect(
        classifyCommit({
          header: { epoch: 3, committerDID: 'alice' },
          sequenceID: 's3',
          commitDigest: null,
          state: joiner,
        }),
      ).toEqual({
        row: 'history',
      })
    })

    test('authorship is settled before applicability: a frame this peer will refuse is still handed to the port', () => {
      expect(
        classifyCommit({
          header: { epoch: 5, committerDID: 'mallory' },
          sequenceID: 's9',
          commitDigest: null,
          state: bob(),
        }),
      ).toEqual({
        row: 'apply',
      })
    })

    test('the committer is the only identity the table reads, and it comes from the commit', () => {
      const own = classifyCommit({
        header: { epoch: 5, committerDID: 'bob' },
        sequenceID: 's9',
        commitDigest: null,
        state: bob(),
      })
      const foreign = classifyCommit({
        header: { epoch: 5, committerDID: 'mallory' },
        sequenceID: 's9',
        commitDigest: null,
        state: bob(),
      })
      expect(own).toEqual({ row: 'own-unmerged' })
      expect(foreign).toEqual({ row: 'apply' })
    })
  })
})
