import { createIdentity, now } from '@kokuin/token'
import { nodeTypes } from 'ts-mls'
import { describe, expect, test } from 'vitest'

import { parseMLSCredentialIdentity } from '../src/credential.js'
import { makeEngineCredential as makeMLSCredential } from '../src/engine/credential.js'
import type { NativeState as EngineState } from '../src/engine/native-state.js'
import { createGroup } from '../src/group-create.js'
import {
  assertBindingAuthorTime,
  createKeyPackageBundle,
  createLastResortKeyPackageBundle,
} from '../src/group-credential.js'
import { buildBoundLeaf } from './fixtures/bound-leaf.js'
import { fixtureLookup, fixtureOptions, rememberToken } from './fixtures/capability-tokens.js'
import {
  reconstructGroup as deriveGroup,
  engineKeyPackage,
  engineState,
} from './fixtures/engine.js'

const enc = (obj: unknown) => new TextEncoder().encode(JSON.stringify(obj))

const validController = {
  id: 'did:kokuin:abc',
  prefix: [{ event: { v: 1, t: 'icp' }, sigs: ['x'] }],
  capabilityDigest: rememberToken('ey.token'),
}

const membershipController = {
  id: validController.id,
  prefix: validController.prefix,
  member: { add: 'member-add', g: 0 },
  iat: 100,
}

test('parser accepts a membership binding', () => {
  const parsed = parseMLSCredentialIdentity(
    enc({ id: 'did:key:zDevice', controller: membershipController }),
  )
  expect(parsed.controller).toEqual(membershipController)
  expect(parsed.controller?.capabilityDigest).toBeUndefined()
})

test.each([
  [
    'parser refuses a binding with neither capability nor member',
    { ...membershipController, member: undefined },
  ],
  [
    'parser refuses a binding with both',
    { ...membershipController, capabilityDigest: rememberToken('ey.token') },
  ],
  ['parser refuses a membership binding without iat', { ...membershipController, iat: undefined }],
])('%s', (_, controller) => {
  expect(() => parseMLSCredentialIdentity(enc({ id: 'did:key:zDevice', controller }))).toThrow(
    'Invalid MLS credential',
  )
})

test.each([
  null,
  [],
  { add: '', g: 0 },
  { add: 'member-add', g: -1 },
  { add: 'member-add', g: 0.5 },
  { add: 'member-add', g: Number.MAX_SAFE_INTEGER + 1 },
  { add: 'member-add', g: '0' },
  { add: 'member-add', g: 0, extra: true },
  { add: 'member-add' },
])('parser refuses an invalid member claim %j', (member) => {
  expect(() =>
    parseMLSCredentialIdentity(
      enc({ id: 'did:key:zDevice', controller: { ...membershipController, member } }),
    ),
  ).toThrow('Invalid MLS credential')
})

test.each([
  { ...membershipController, holderGrantDigest: rememberToken('ey.token') },
  { ...membershipController, iat: '100' },
  { ...membershipController, iat: null },
])('parser refuses invalid membership evidence %j', (controller) => {
  expect(() => parseMLSCredentialIdentity(enc({ id: 'did:key:zDevice', controller }))).toThrow(
    'Invalid MLS credential',
  )
})

test('bindingOfDID returns the membership form', async () => {
  const identity = await createIdentity({
    keys: [{ purpose: 'sig', alg: 'EdDSA', privateKey: new Uint8Array(32).fill(41) }],
    didMethod: 'key',
  })
  const { group } = await createGroup(
    fixtureOptions({ now: Date.now, identity, groupID: 'membership-reader' }),
  )
  const controller = { ...membershipController, prefix: [] }
  const ratchetTree = engineState(group).ratchetTree.map((node) =>
    node?.nodeType === nodeTypes.leaf
      ? { ...node, leaf: { ...node.leaf, credential: makeMLSCredential({ identity, controller }) } }
      : node,
  )
  const bound = await deriveGroup({
    capabilityTokens: [...fixtureLookup().held.values()],
    group,
    state: { ...engineState(group), ratchetTree } as EngineState,
  })
  expect(bound.bindingOfDID(identity.id)).toEqual({
    controller: controller.id,
    prefix: [],
    member: { add: 'member-add', g: 0 },
    iat: 100,
    leafKey: identity.publicKey,
  })
  expect(bound.bindingOfDID(identity.id)?.capabilityDigest).toBeUndefined()
})

test('assertBindingAuthorTime checks membership issuance without a capability expiry', () => {
  const controller = { ...membershipController, prefix: [], iat: now() }
  expect(() =>
    assertBindingAuthorTime({ tokens: fixtureLookup(), controller, nowSeconds: now() }),
  ).not.toThrow()
  expect(() =>
    assertBindingAuthorTime({
      tokens: fixtureLookup(),
      controller: { ...controller, iat: now() + 600 },
      nowSeconds: now(),
    }),
  ).toThrow()
})

describe('parseMLSCredentialIdentity controller', () => {
  test('accepts a well-formed controller binding', () => {
    const parsed = parseMLSCredentialIdentity(
      enc({ id: 'did:key:zDevice', controller: validController }),
    )
    expect(parsed.controller).toEqual(validController)
  })

  test('floating identity has no controller', () => {
    const parsed = parseMLSCredentialIdentity(enc({ id: 'did:key:zDevice' }))
    expect(parsed.controller).toBeUndefined()
  })

  test('rejects a non-object controller', () => {
    expect(() => parseMLSCredentialIdentity(enc({ id: 'did:key:z', controller: 'nope' }))).toThrow()
  })

  test('rejects a controller with a non-string id', () => {
    expect(() =>
      parseMLSCredentialIdentity(
        enc({ id: 'did:key:z', controller: { ...validController, id: 5 } }),
      ),
    ).toThrow()
  })

  test('rejects a controller with a non-string capability', () => {
    expect(() =>
      parseMLSCredentialIdentity(
        enc({ id: 'did:key:z', controller: { ...validController, capabilityDigest: 5 } }),
      ),
    ).toThrow()
  })

  test('rejects a controller with a non-array prefix', () => {
    expect(() =>
      parseMLSCredentialIdentity(
        enc({ id: 'did:key:z', controller: { ...validController, prefix: {} } }),
      ),
    ).toThrow()
  })
})

test('bound constructors preserve the authenticated controller binding', async () => {
  const leaf = await buildBoundLeaf()
  const identity = await createIdentity({
    keys: [{ purpose: 'sig', alg: 'EdDSA', privateKey: new Uint8Array(32).fill(41) }],
    didMethod: 'key',
  })
  const controller = parseMLSCredentialIdentity(leaf.identity).controller
  if (controller == null) throw new Error('fixture has no controller binding')
  const credential = makeMLSCredential({ identity, controller })
  expect(
    parseMLSCredentialIdentity((credential as { identity: Uint8Array }).identity).controller,
  ).toEqual(controller)
  for (const construct of [createKeyPackageBundle, createLastResortKeyPackageBundle]) {
    const bundle = await construct(fixtureOptions({ now: Date.now, identity, controller }))
    expect(
      parseMLSCredentialIdentity(
        (engineKeyPackage(bundle.publicPackage).leafNode.credential as { identity: Uint8Array })
          .identity,
      ).controller,
    ).toEqual(controller)
  }
})

test('bound constructors refuse expired and future-issued capabilities', async () => {
  const identity = await createIdentity({
    keys: [{ purpose: 'sig', alg: 'EdDSA', privateKey: new Uint8Array(32).fill(41) }],
    didMethod: 'key',
  })
  const timestamp = now()
  for (const capabilityOverrides of [
    { iat: timestamp - 3600, exp: timestamp },
    { iat: timestamp - 3600, exp: timestamp - 1 },
    { iat: timestamp + 600, exp: timestamp + 3600 },
  ]) {
    const leaf = await buildBoundLeaf({ capabilityOverrides })
    const controller = parseMLSCredentialIdentity(leaf.identity).controller
    if (controller == null) throw new Error('fixture has no controller binding')
    await expect(
      createGroup(fixtureOptions({ now: Date.now, identity, groupID: 'bad-time', controller })),
    ).rejects.toThrow()
    for (const construct of [createKeyPackageBundle, createLastResortKeyPackageBundle]) {
      await expect(
        construct(fixtureOptions({ now: Date.now, identity, controller })),
      ).rejects.toThrow()
    }
  }
})

test.each(['holderGrant', 'capability'])('parser rejects the old %s field', (field) => {
  expect(() =>
    parseMLSCredentialIdentity(
      enc({ id: 'did:key:zDevice', controller: { ...validController, [field]: 'old-token' } }),
    ),
  ).toThrow('Invalid MLS credential')
})

test.each(['A'.repeat(64), 'a'.repeat(63), 'not-a-digest'])(
  'parser rejects non-pattern digests',
  (capabilityDigest) => {
    expect(() =>
      parseMLSCredentialIdentity(
        enc({ id: 'did:key:zDevice', controller: { ...validController, capabilityDigest } }),
      ),
    ).toThrow('Invalid MLS credential')
  },
)
