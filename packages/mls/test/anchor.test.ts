import { createIdentity, randomIdentity } from '@kokuin/token'
import { describe, expect, test } from 'vitest'

import {
  buildCurrentGroupAnchorExtension,
  buildGroupAnchorExtension,
  controlCapabilities,
  decodeGroupAnchor,
  encodeGroupAnchor,
  GROUP_ANCHOR_EXTENSION_TYPE,
  type GroupAnchor,
  LEDGER_HEAD_EXTENSION_TYPE,
  RESERVED_EXTENSION_TYPE,
  readGroupAnchor,
  readGroupAnchorExtension,
} from '../src/anchor.js'
import { parseMLSCredentialIdentity } from '../src/credential.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import { buildBoundLeaf } from './fixtures/bound-leaf.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'

describe('group anchor', () => {
  test('an anchor with a structured app survives createGroup → readGroupAnchor', async () => {
    const alice = randomIdentity()
    const app = {
      recoverySecret: 'c2VjcmV0',
      peers: ['did:example:a', 'did:example:b'],
      note: 'café ☕ — naïve',
      nested: { count: 3, flag: false },
    }
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1, app }

    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'anchored',
        extensions: [buildGroupAnchorExtension(anchor)],
        capabilities: controlCapabilities(),
      }),
    )

    const read = readGroupAnchor(group)
    expect(read).not.toBeNull()
    expect(read?.creatorDID).toBe(alice.id)
    expect(read?.version).toBe(1)
    expect(read?.app).toEqual(app)
  })

  test('an anchor with no app round-trips and reads back with app undefined', async () => {
    const alice = randomIdentity()
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 2 }

    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'no-app',
        extensions: [buildGroupAnchorExtension(anchor)],
        capabilities: controlCapabilities(),
      }),
    )

    const read = readGroupAnchor(group)
    expect(read?.creatorDID).toBe(alice.id)
    expect(read?.version).toBe(2)
    expect(read?.app).toBeUndefined()
  })

  test('a future-version anchor carrying an app joins but reads back with app withheld', async () => {
    const alice = randomIdentity()
    const app = { recoverySecret: 'v2-seed', shape: 'unknown-to-v1' }
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 2, app }

    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'future-anchor',
        extensions: [buildGroupAnchorExtension(anchor)],
        capabilities: controlCapabilities(),
      }),
    )

    const read = readGroupAnchor(group)
    expect(read?.creatorDID).toBe(alice.id)
    expect(read?.version).toBe(2)
    expect(read?.app).toBeUndefined()
  })

  test('createGroup without extensions auto-anchors with the default creator anchor', async () => {
    const alice = randomIdentity()
    const { group } = await createGroup(
      fixtureOptions({ now: Date.now, identity: alice, groupID: 'plain' }),
    )
    const read = readGroupAnchor(group)
    expect(read?.creatorDID).toBe(alice.id)
    expect(read?.version).toBe(1)
    expect(read?.app).toBeUndefined()
    expect(readGroupAnchorExtension(group)).not.toBeNull()
  })

  test('createGroup fails closed when the anchor extension is present but undecodable', async () => {
    const alice = randomIdentity()
    const corrupt = {
      type: GROUP_ANCHOR_EXTENSION_TYPE,
      data: new Uint8Array([0xff, 0xff, 0xff]),
    }
    await expect(
      createGroup(
        fixtureOptions({
          now: Date.now,
          identity: alice,
          groupID: 'corrupt',
          extensions: [corrupt],
          capabilities: controlCapabilities(),
        }),
      ),
    ).rejects.toThrow(/group anchor extension present but could not be decoded/)
  })

  test('createGroup rejects a caller-supplied anchor whose creatorDID is not the creating identity', async () => {
    const alice = randomIdentity()
    const mallory = randomIdentity()
    const anchor: GroupAnchor = { creatorDID: mallory.id, version: 1 }

    await expect(
      createGroup(
        fixtureOptions({
          now: Date.now,
          identity: alice,
          groupID: 'wrong-creator',
          extensions: [buildGroupAnchorExtension(anchor)],
          capabilities: controlCapabilities(),
        }),
      ),
    ).rejects.toThrow(
      new RegExp(
        `createGroup: the anchor's creatorDID \\(${mallory.id}\\) must be the creating identity \\(${alice.id}\\)`,
      ),
    )
  })

  test('decodeGroupAnchor returns null (never throws) on malformed bytes or wrong shape', () => {
    const enc = (s: string) => new TextEncoder().encode(s)
    expect(decodeGroupAnchor(enc('not json {'))).toBeNull()
    expect(decodeGroupAnchor(new Uint8Array([0xff, 0xfe, 0x00]))).toBeNull()
    expect(decodeGroupAnchor(enc('42'))).toBeNull()
    expect(decodeGroupAnchor(enc('"a string"'))).toBeNull()
    expect(decodeGroupAnchor(enc('null'))).toBeNull()
    expect(decodeGroupAnchor(enc(JSON.stringify({ version: 1 })))).toBeNull()
    expect(decodeGroupAnchor(enc(JSON.stringify({ creatorDID: 'did:x', version: '1' })))).toBeNull()
  })

  test('decodeGroupAnchor withholds app when version is above CURRENT_VERSION', () => {
    const future = encodeGroupAnchor({
      creatorDID: 'did:example:alice',
      version: 2,
      app: { recoverySecret: 'v2-seed', shape: 'unknown-to-v1' },
    })
    const decoded = decodeGroupAnchor(future)
    expect(decoded).not.toBeNull()
    expect(decoded?.creatorDID).toBe('did:example:alice')
    expect(decoded?.version).toBe(2)
    expect(decoded?.app).toBeUndefined()
    expect('app' in (decoded as object)).toBe(false)
  })

  test('decodeGroupAnchor keeps app for a version below CURRENT_VERSION', () => {
    const older = encodeGroupAnchor({
      creatorDID: 'did:example:alice',
      version: 0,
      app: { note: 'still readable' },
    })
    const decoded = decodeGroupAnchor(older)
    expect(decoded?.version).toBe(0)
    expect(decoded?.app).toEqual({ note: 'still readable' })
  })

  test('decodeGroupAnchor keeps app at the current version', () => {
    const current = encodeGroupAnchor({
      creatorDID: 'did:example:alice',
      version: 1,
      app: { recoverySecret: 'v1-seed' },
    })
    const decoded = decodeGroupAnchor(current)
    expect(decoded?.version).toBe(1)
    expect(decoded?.app).toEqual({ recoverySecret: 'v1-seed' })
  })

  test('controlCapabilities advertises all three extension types, exactly once each', () => {
    expect(GROUP_ANCHOR_EXTENSION_TYPE).toBe(0xf100)
    expect(LEDGER_HEAD_EXTENSION_TYPE).toBe(0xf101)
    expect(RESERVED_EXTENSION_TYPE).toBe(0xf102)

    const caps = controlCapabilities()
    expect(caps.extensions).toContain(GROUP_ANCHOR_EXTENSION_TYPE)
    expect(caps.extensions).toContain(LEDGER_HEAD_EXTENSION_TYPE)
    expect(caps.extensions).toContain(RESERVED_EXTENSION_TYPE)

    const occurrences = (type: number) => caps.extensions.filter((e) => e === type).length
    expect(occurrences(GROUP_ANCHOR_EXTENSION_TYPE)).toBe(1)
    expect(occurrences(LEDGER_HEAD_EXTENSION_TYPE)).toBe(1)
    expect(occurrences(RESERVED_EXTENSION_TYPE)).toBe(1)
  })

  test('an anchored group invites and admits a member who reads the same anchor', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const app = { recoverySecret: 'seed', epoch0Admin: 'alice' }
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1, app }

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'anchored-shared',
        extensions: [buildGroupAnchorExtension(anchor)],
        capabilities: controlCapabilities(),
      }),
    )

    const bobBundle = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: bob,
        capabilities: controlCapabilities(),
      }),
    )

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })

    const { welcomeMessage, commitMessage } = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobBundle.publicPackage,
      invite,
    })
    expect(commitMessage).toBeInstanceOf(Uint8Array)

    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobBundle,
    })

    const bobAnchor = readGroupAnchor(bobGroup)
    expect(bobAnchor?.creatorDID).toBe(alice.id)
    expect(bobAnchor?.version).toBe(1)
    expect(bobAnchor?.app).toEqual(app)
  })

  test('a GCE builder copies the anchor extension verbatim, never a re-encode', async () => {
    const alice = randomIdentity()
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1, app: { recoverySecret: 's' } }
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'verbatim',
        extensions: [buildGroupAnchorExtension(anchor)],
        capabilities: controlCapabilities(),
      }),
    )

    const extension = readGroupAnchorExtension(group)
    expect(extension).not.toBeNull()
    expect(extension?.type).toBe(GROUP_ANCHOR_EXTENSION_TYPE)
    const verbatim = extension?.data
    if (!(verbatim instanceof Uint8Array)) throw new Error('expected raw extension bytes')

    const decoded = readGroupAnchor(group)
    if (decoded == null) throw new Error('expected a decodable anchor')
    const reEncoded = encodeGroupAnchor(decoded)

    expect(verbatim).toEqual(readGroupAnchorExtension(group)?.data)
    expect(reEncoded).toBeInstanceOf(Uint8Array)
  })
})

test('strictLifecycleAnchorNumbers', () => {
  const base = { creatorDID: 'did:key:zCreator', version: 1, controller: 'did:kokuin:profile' }
  for (const [field, maximum] of [
    ['leafLifetime', 604_800],
    ['trustedGrantLifetime', 31_536_000],
  ] as const) {
    for (const value of [
      0,
      -1,
      maximum + 1,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.NaN,
      1.5,
      '3600',
      null,
    ]) {
      expect(
        decodeGroupAnchor(new TextEncoder().encode(JSON.stringify({ ...base, [field]: value }))),
      ).toBeNull()
    }
    for (const value of [1, maximum]) {
      expect(
        decodeGroupAnchor(new TextEncoder().encode(JSON.stringify({ ...base, [field]: value }))),
      ).toMatchObject({ [field]: value })
    }
  }
  for (const controller of [null, 42, '', 'did:key:zForeign']) {
    expect(
      decodeGroupAnchor(new TextEncoder().encode(JSON.stringify({ ...base, controller }))),
    ).toBeNull()
  }
})

async function suppliedAnchorFixture() {
  const leaf = await buildBoundLeaf()
  const identity = await createIdentity({
    keys: [{ purpose: 'sig', alg: 'EdDSA', privateKey: new Uint8Array(32).fill(41) }],
    didMethod: 'key',
  })
  const controller = parseMLSCredentialIdentity(leaf.identity).controller
  if (controller == null) throw new Error('fixture has no controller binding')
  return { identity, controller }
}

test('a binding enriches an app-bearing supplied anchor with explicit lifecycle defaults', async () => {
  const { identity, controller } = await suppliedAnchorFixture()
  const app = { recoverySecret: 'c2VjcmV0', nested: { label: 'agents' } }
  const supplied = buildCurrentGroupAnchorExtension({ creatorDID: identity.id, app })
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'supplied-lifecycle',
      controller,
      controllerLog: { chain: controller.prefix, events: [] },
      extensions: [supplied],
    }),
  )
  expect(readGroupAnchor(group)).toEqual({
    creatorDID: identity.id,
    version: 1,
    app,
    controller: controller.id,
    leafLifetime: 86_400,
    trustedGrantLifetime: 2_592_000,
  })
  expect(decodeGroupAnchor(supplied.data as Uint8Array)?.controller).toBeUndefined()
})

test('enrichment preserves a supplied version and app while materialising missing lifetimes', async () => {
  const { identity, controller } = await suppliedAnchorFixture()
  const app = { recoverySecret: 'future-seed' }
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'supplied-partial-lifecycle',
      controller,
      controllerLog: { chain: controller.prefix, events: [] },
      leafLifetime: 7200,
      trustedGrantLifetime: 86_400,
      extensions: [
        buildGroupAnchorExtension({
          creatorDID: identity.id,
          version: 2,
          app,
          controller: controller.id,
        }),
      ],
    }),
  )
  const bytes = readGroupAnchorExtension(group)?.data
  if (!(bytes instanceof Uint8Array)) throw new Error('expected anchor bytes')
  expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({
    creatorDID: identity.id,
    version: 2,
    app,
    controller: controller.id,
    leafLifetime: 7200,
    trustedGrantLifetime: 86_400,
  })
})

test.each([
  { controller: 'did:kokuin:foreign' },
  { leafLifetime: 7200 },
  { trustedGrantLifetime: 86_400 },
])('supplied lifecycle fields must agree with creation defaults: %j', async (fields) => {
  const { identity, controller } = await suppliedAnchorFixture()
  await expect(
    createGroup(
      fixtureOptions({
        now: Date.now,
        identity,
        groupID: 'supplied-default-conflict',
        controller,
        controllerLog: { chain: controller.prefix, events: [] },
        extensions: [buildGroupAnchorExtension({ creatorDID: identity.id, version: 1, ...fields })],
      }),
    ),
  ).rejects.toThrow()
})

test.each([{ leafLifetime: 86_400 }, { trustedGrantLifetime: 2_592_000 }])(
  'supplied lifecycle fields must agree with explicit options: %j',
  async (fields) => {
    const { identity, controller } = await suppliedAnchorFixture()
    await expect(
      createGroup(
        fixtureOptions({
          now: Date.now,
          identity,
          groupID: 'supplied-option-conflict',
          controller,
          controllerLog: { chain: controller.prefix, events: [] },
          leafLifetime: 7200,
          trustedGrantLifetime: 86_400,
          extensions: [
            buildGroupAnchorExtension({
              creatorDID: identity.id,
              version: 1,
              controller: controller.id,
              ...fields,
            }),
          ],
        }),
      ),
    ).rejects.toThrow()
  },
)

test('a supplied controller refuses creation without a binding', async () => {
  const { identity, controller } = await suppliedAnchorFixture()
  await expect(
    createGroup(
      fixtureOptions({
        now: Date.now,
        identity,
        groupID: 'supplied-floating-creator',
        extensions: [
          buildGroupAnchorExtension({
            creatorDID: identity.id,
            version: 1,
            controller: controller.id,
          }),
        ],
      }),
    ),
  ).rejects.toThrow('floating-refused')
})

test('a supplied standard anchor keeps its exact bytes without a binding', async () => {
  const identity = randomIdentity()
  const bytes = new TextEncoder().encode(
    JSON.stringify(
      { app: { recoverySecret: 'seed' }, version: 1, creatorDID: identity.id },
      null,
      2,
    ),
  )
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'supplied-standard-bytes',
      extensions: [{ type: GROUP_ANCHOR_EXTENSION_TYPE, data: bytes }],
    }),
  )
  expect(readGroupAnchorExtension(group)?.data).toEqual(bytes)
})
