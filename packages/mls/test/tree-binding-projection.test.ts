import { nodeTypes } from 'ts-mls'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { makeEngineCredential as makeMLSCredential } from '../src/engine/credential.js'
import type { NativeState as EngineState } from '../src/engine/native-state.js'
import { fixtureLookup } from './fixtures/capability-tokens.js'
import {
  reconstructGroup as deriveGroup,
  engineState,
  restoreFromState,
} from './fixtures/engine.js'
import {
  agent,
  lowLevelWelcome,
  pipelineGroup,
  timedBinding,
} from './fixtures/lifecycle-pipeline.js'

beforeEach(() => vi.spyOn(Date, 'now').mockReturnValue(150_000))
afterEach(() => vi.restoreAllMocks())

test.each([true, false])(
  'restoring an unparseable leaf refuses the token projection without mutating the source registry (standard: %s)',
  async (standard) => {
    const setup = await pipelineGroup({ standard })
    const target = await agent(51)
    const { author: group } = await lowLevelWelcome({
      group: setup.group,
      identity: target,
      binding: await timedBinding({ identity: target, iat: 100, exp: 200 }),
    })
    const state = structuredClone(engineState(group))
    const own = state.ratchetTree[state.privatePath.leafIndex * 2]
    if (own?.nodeType !== nodeTypes.leaf) throw new Error('Missing own leaf')
    own.leaf.credential = makeMLSCredential({ identity: setup.identity })
    const leafIndex = group.listMembers().find((member) => member.id === target.id)?.leafIndex
    if (leafIndex == null) throw new Error('Missing target leaf')
    const node = state.ratchetTree[leafIndex * 2]
    if (node?.nodeType !== nodeTypes.leaf || !('identity' in node.leaf.credential)) {
      throw new Error('Missing basic credential')
    }
    node.leaf.credential.identity = new TextEncoder().encode('not-json-garbage')
    const registry = structuredClone(group.registry)
    await expect(
      deriveGroup({
        capabilityTokens: [...fixtureLookup().held.values()],
        group,
        state: structuredClone(state) as EngineState,
      }),
    ).rejects.toThrow('Invalid MLS credential')
    await expect(
      restoreFromState({
        state,
        credential: group.credential,
        ledgerEntries: group.ledgerTokens,
      }),
    ).rejects.toThrow('Invalid MLS credential')
    expect(group.registry).toEqual(registry)
  },
)
