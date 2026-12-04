import { describe, expect, test } from 'vitest'

import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'

describe('memory double slot model', () => {
  test('remove frees a slot and the next add reuses it (ascending order preserved)', async () => {
    const g = createMemoryGroupMLS({ localDID: 'alice', members: ['alice', 'bob', 'carol'] })
    expect(g.leaves()).toEqual(['alice', 'bob', 'carol'])

    g.adopt(g.buildCommit([], { removes: ['bob'] }))
    expect(g.leaves()).toEqual(['alice', 'carol'])

    g.adopt(g.buildCommit([], { adds: ['dave'] }))
    expect(g.leaves()).toEqual(['alice', 'dave', 'carol'])
  })
})
