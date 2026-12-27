import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import type { JSONValue } from '@sozai/json'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import {
  buildCurrentGroupAnchorExtension,
  buildGroupAnchorExtension,
  decodeGroupAnchor,
  readHubAnchorKeys,
} from '../src/anchor.js'
import { MLSErrors } from '../src/error-registry.js'
import { createGroup } from '../src/group-create.js'
import { restoreGroupState, serializeGroupState } from '../src/group-state.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { randomIdentity } from './fixtures/device.js'
import { bindingFor, inception } from './fixtures/lifecycle-ledger.js'

const jsonValues: Array<JSONValue> = [
  null,
  false,
  true,
  0,
  -1.5,
  'text',
  [],
  [null, { nested: true }],
  {},
]

test.each(jsonValues.map((anchorApp) => ({ anchorApp })))(
  'every JSON value round trips in the immutable anchor: $anchorApp',
  async ({ anchorApp }) => {
    const identity = await randomIdentity()
    const { group } = await createGroup(
      fixtureOptions({ identity, groupID: 'anchor-app', now: Date.now, anchorApp }),
    )
    expect(group.anchor.app).toEqual(anchorApp)
    const restored = await restoreGroupState({ serialized: serializeGroupState(group) })
    expect(restored.anchor.app).toEqual(anchorApp)
  },
)

test('automatic, supplied and controller anchors preserve their other fields', async () => {
  const identity = await randomIdentity()
  const extension = buildCurrentGroupAnchorExtension({
    creatorDID: identity.id,
    creatorManaged: true,
    app: { saved: [1, 2] },
  })
  const expected = decodeGroupAnchor(extension.data)
  for (const anchorApp of [undefined, { saved: [1, 2] }]) {
    const { group } = await createGroup(
      fixtureOptions({
        identity,
        groupID: 'supplied-app',
        now: Date.now,
        extensions: [extension],
        anchorApp,
      }),
    )
    expect(group.anchor).toEqual(expected)
  }
  const empty = buildCurrentGroupAnchorExtension({ creatorDID: identity.id, creatorManaged: true })
  const { group } = await createGroup(
    fixtureOptions({
      identity,
      groupID: 'filled-app',
      now: Date.now,
      extensions: [empty],
      anchorApp: false,
    }),
  )
  expect(group.anchor).toEqual({ ...decodeGroupAnchor(empty.data), app: false })
  const controlled = await createGroup(
    fixtureOptions({
      identity,
      groupID: 'controller-app',
      now: Date.now,
      controller: await bindingFor({ identity }),
      controllerLog: { chain: [inception], events: [] },
      leafLifetime: 7200,
      trustedGrantLifetime: 14400,
      directGrantsOnly: true,
      anchorApp: { control: true },
    }),
  )
  expect(controlled.group.anchor).toMatchObject({
    creatorDID: identity.id,
    leafLifetime: 7200,
    trustedGrantLifetime: 14400,
    directGrantsOnly: true,
    app: { control: true },
  })
  expect(controlled.group.anchor.salt).toBeTypeOf('string')
})

test('a supplied app conflict is refused', async () => {
  const identity = await randomIdentity()
  const result = createGroup(
    fixtureOptions({
      identity,
      groupID: 'conflict-app',
      now: Date.now,
      extensions: [buildCurrentGroupAnchorExtension({ creatorDID: identity.id, app: null })],
      anchorApp: false,
    }),
  )
  await expect(result).rejects.toSatisfy((error: unknown) =>
    MLSErrors.isDirect(error, 'ANCHOR_APP_MISMATCH'),
  )
})

test('mutating the creation input changes no anchor', async () => {
  const identity = await randomIdentity()
  const anchorApp = { nested: ['original'] }
  const creating = createGroup(
    fixtureOptions({ identity, groupID: 'detached-app', now: Date.now, anchorApp }),
  )
  anchorApp.nested[0] = 'changed'
  const { group } = await creating
  expect(group.anchor.app).toEqual({ nested: ['original'] })
  const read = group.anchor.app as typeof anchorApp
  expect(() => read.nested.push('also changed')).toThrow(TypeError)
  expect(group.anchor.app).toEqual({ nested: ['original'] })
})

test('a runtime callback cannot mutate the creation input before encoding', async () => {
  const identity = await randomIdentity()
  const anchorApp = { nested: ['original'] }
  const runtime = createRuntime({
    getRandomValues: (array) => {
      anchorApp.nested[0] = 'changed'
      const bytes = crypto.getRandomValues(new Uint8Array(array.byteLength))
      new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(bytes)
      return array
    },
  })
  const { group } = await createGroup(
    fixtureOptions({ identity, groupID: 'callback-app', now: Date.now, runtime, anchorApp }),
  )
  expect(anchorApp.nested).toEqual(['changed'])
  expect(group.anchor.app).toEqual({ nested: ['original'] })
})

test('supplied controller fields and hub keys survive app attachment', async () => {
  const identity = await randomIdentity()
  const controller = await bindingFor({ identity })
  const anchor = {
    creatorDID: identity.id,
    version: 1,
    controller: controller.id,
    leafLifetime: 7200,
    trustedGrantLifetime: 14400,
    directGrantsOnly: true as const,
    salt: decodeGroupAnchor(buildCurrentGroupAnchorExtension({ creatorDID: identity.id }).data)
      ?.salt,
    app: { a: 1, b: null },
  }
  const { group } = await createGroup(
    fixtureOptions({
      identity,
      groupID: 'supplied-controller-app',
      now: Date.now,
      controller,
      controllerLog: { chain: [inception], events: [] },
      leafLifetime: 7200,
      trustedGrantLifetime: 14400,
      directGrantsOnly: true,
      extensions: [buildGroupAnchorExtension(anchor)],
      anchorApp: { b: null, a: 1 },
    }),
  )
  expect(group.anchor).toEqual(anchor)
  const hub = {
    genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(81)).publicKey,
    initialControllerKey: hubKeyPairFromSeed(new Uint8Array(32).fill(82)).publicKey,
  }
  const extension = buildCurrentGroupAnchorExtension({ creatorDID: identity.id, hub })
  for (const extensions of [undefined, [extension]]) {
    const created = await createGroup(
      fixtureOptions({
        identity,
        groupID: 'hub-app',
        now: Date.now,
        hub,
        extensions,
        anchorApp: { saved: true },
      }),
    )
    expect(created.group.anchor.app).toEqual({ saved: true })
    expect(readHubAnchorKeys(created.group.anchor)).toEqual(hub)
    expect(created.group.anchor.salt).toBeUndefined()
  }
})

const cyclic: Record<string, unknown> = {}
cyclic.self = cyclic

test.each(
  [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    cyclic,
    () => {},
    new Array(2),
    new Date(),
    { nested: undefined },
  ].map((anchorApp) => ({ anchorApp })),
)('invalid app data is refused before creation: $anchorApp', async ({ anchorApp }) => {
  const identity = await randomIdentity()
  await expect(
    createGroup(
      fixtureOptions({
        identity,
        groupID: 'invalid-app',
        now: Date.now,
        anchorApp: anchorApp as JSONValue,
      }),
    ),
  ).rejects.toSatisfy((error: unknown) => MLSErrors.isDirect(error, 'ANCHOR_APP_INVALID'))
})
