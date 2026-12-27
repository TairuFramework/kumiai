import { capabilityDigest } from '@kokuin/capability'
import { stringifyToken } from '@kokuin/token'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { fromUTF, toB64U } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

import { readCapability } from '../src/capability.js'
import { decodeCapabilityTokens, tokenClosure, tokenSetOf } from '../src/capability-tokens.js'
import { parseMLSCredentialIdentity } from '../src/credential.js'
import { decodeControlEnvelope } from '../src/envelope.js'
import { createGroup, makeMLSCredential } from '../src/group.js'
import { deserializeGroupState, serializeGroupState } from '../src/group-state.js'
import { signLedgerEntry, verifyLedgerEntry } from '../src/ledger.js'
import { createRecoveryRequest, verifyRecoveryRequest } from '../src/recovery.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { createFixtureIdentity, createSigningIdentity, randomIdentity } from './fixtures/device.js'

const MARKER = 'marker-text'

function failureOf(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('Expected a refusal')
}

function chainText(error: unknown): string {
  const parts: Array<string> = []
  for (let current = error; current != null; ) {
    parts.push(current instanceof Error ? current.message : JSON.stringify(current))
    current = current instanceof Error ? current.cause : undefined
  }
  return parts.join('\n')
}

const signer = await createSigningIdentity({ privateKey: new Uint8Array(32).fill(61) })
const claims = {
  sub: signer.id,
  aud: signer.id,
  act: 'authenticate',
  res: 'kumiai/mls-leaf',
  iat: 2000,
  exp: 3000,
}

async function capability(changes: Record<string, unknown> = {}): Promise<string> {
  return stringifyToken(
    await signer.signAuthorityToken({ embedLongForm: true, payload: { ...claims, ...changes } }),
  )
}

const part = (text: string) => toB64U(fromUTF(text))

describe('readCapability', () => {
  test('reads tokens of the signer with every optional claim', async () => {
    const digest = capabilityDigest('parent')
    const optional = { nbf: 2000, capDigest: digest, mbr: { add: digest, g: 0 }, note: [1] }
    expect(readCapability(await capability()).payload).toMatchObject(claims)
    expect(readCapability(await capability(optional)).payload).toMatchObject(optional)
  })

  test.each([
    ['iat', MARKER],
    ['exp', MARKER],
    ['nbf', MARKER],
    ['capDigest', { text: MARKER }],
    ['mbr', MARKER],
    ['mbr', { add: 1, g: MARKER }],
    ['sub', 1],
    ['act', { text: MARKER }],
  ])('refuses a signed token whose %s is %j', async (claim, value) => {
    const token = await capability({ [claim]: value })
    const error = failureOf(() => readCapability(token))
    expect(error).toBeInstanceOf(Error)
    expect(chainText(error)).not.toContain(MARKER)
  })

  test.each([MARKER, 'null', '[]', '7', `{"iss":"${MARKER}"`])(
    'refuses a payload that is %s without its text',
    async (text) => {
      const [header, , signature] = (await capability()).split('.')
      const error = failureOf(() => readCapability([header, part(text), signature].join('.')))
      expect((error as Error).message).toMatch(/^Invalid (signed )?capability/)
      expect(chainText(error)).not.toContain(MARKER)
    },
  )

  test('refuses a null header', async () => {
    const [, payload, signature] = (await capability()).split('.')
    expect(() => readCapability([part('null'), payload, signature].join('.'))).toThrow(
      /^Invalid (signed )?capability/,
    )
  })
})

test('malformed token sets are refused as invalid capabilities without their text', () => {
  const token = `${part('{}')}.${part(MARKER)}.${part('x')}`
  const lookup = { held: tokenSetOf([token]), carried: tokenSetOf([]) }
  for (const run of [
    () => decodeCapabilityTokens(fromUTF(MARKER)),
    () => tokenClosure({ digest: capabilityDigest(token), lookup }),
  ]) {
    const error = failureOf(run)
    expect(error).toMatchObject({ detail: 'capability-invalid' })
    expect(chainText(error)).not.toContain(MARKER)
  }
})

describe('parseMLSCredentialIdentity', () => {
  test('reads what makeMLSCredential wrote', async () => {
    const identity = await createFixtureIdentity({})
    expect(parseMLSCredentialIdentity(makeMLSCredential({ identity })).id).toBe(identity.id)
  })

  test.each([MARKER, `{"v":"${MARKER}","id":"did:key:z1"}`, 'null', '[]', `["${MARKER}"]`])(
    'refuses %s without its text',
    (text) => {
      const error = failureOf(() => parseMLSCredentialIdentity(fromUTF(text)))
      expect((error as Error).message).toMatch(/^Invalid MLS credential: /)
      expect(chainText(error)).not.toContain(MARKER)
    },
  )
})

test('an unknown control envelope version is refused without its value', () => {
  const result = decodeControlEnvelope(fromUTF(JSON.stringify({ v: MARKER })))
  expect(result).toEqual({ ok: false, reason: 'unsupported control envelope version' })
})

describe('stored group columns', () => {
  async function stored() {
    const identity = await randomIdentity()
    const { group } = await createGroup(
      fixtureOptions({ now: Date.now, identity, groupID: 'columns' }),
    )
    return serializeGroupState(group)
  }

  test('reads the columns that serializeGroupState wrote', async () => {
    const serialized = await stored()
    expect(deserializeGroupState(serialized)).toEqual({
      credential: JSON.parse(serialized.credential),
      ledgerEntries: JSON.parse(serialized.ledgerEntries),
    })
  })

  test.each([
    { credential: MARKER },
    { credential: 'null' },
    { credential: JSON.stringify({ id: MARKER }) },
    { credential: JSON.stringify({ id: 1, groupID: MARKER }) },
    { ledgerEntries: MARKER },
    { ledgerEntries: JSON.stringify([1, MARKER]) },
  ])('refuses %j without its text', async (change) => {
    const serialized = { ...(await stored()), ...change }
    const error = failureOf(() => deserializeGroupState(serialized))
    expect((error as Error).message).toMatch(/^Could not decode persisted /)
    expect(chainText(error)).not.toContain(MARKER)
  })
})

test('a ledger entry keeps a value of any shape and refuses fields of a wrong type', async () => {
  const identity = await createFixtureIdentity({})
  const entry = { type: 'kumiai.role', groupID: 'g', subject: 'did:key:z1', value: [null, 7] }
  const token = await signLedgerEntry({ identity, entry })
  expect((await verifyLedgerEntry({ token }))?.entry).toEqual(entry)
  for (const change of [{ type: 1 }, { groupID: null }, { subject: [MARKER] }, { ord: 1 }]) {
    const signed = await identity.signAuthorityToken({
      embedLongForm: true,
      payload: { ...entry, ...change },
    })
    expect(await verifyLedgerEntry({ token: stringifyToken(signed) })).toBeNull()
  }
})

describe('verifyRecoveryRequest', () => {
  async function fixture() {
    const identity = await randomIdentity()
    const { group } = await createGroup(
      fixtureOptions({ now: Date.now, identity, groupID: 'recovery' }),
    )
    const delegateKey = hubKeyPairFromSeed(new Uint8Array(32).fill(2)).publicKey
    const { request } = await createRecoveryRequest({
      group,
      identity,
      requestID: 'request',
      delegateKey,
    })
    return { identity, request, delegateKey }
  }

  test.each([
    { delegateKey: null },
    { delegateKey: 7 },
    { delegateKey: [MARKER] },
    { delegateKey: `!${MARKER}` },
    { ephemeralKey: `!${MARKER}` },
    { ephemeralKey: { text: MARKER } },
    { requestID: null },
  ])('refuses a signed request with %j as malformed', async (change) => {
    const { identity, request, delegateKey } = await fixture()
    expect(await verifyRecoveryRequest({ token: request })).toMatchObject({ delegateKey })
    const payload = JSON.parse(
      Buffer.from(request.split('.')[1] ?? '', 'base64url').toString('utf8'),
    )
    const signed = await identity.signAuthorityToken({
      embedLongForm: true,
      payload: { ...payload, ...change },
    })
    const error = await verifyRecoveryRequest({ token: stringifyToken(signed) }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    )
    expect(error).toMatchObject({ reason: 'malformed' })
    expect(chainText(error)).not.toMatch(/marker|"m"|letter|prefix|function/i)
  })
})
