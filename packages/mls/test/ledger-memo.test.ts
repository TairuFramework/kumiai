import { stringifyToken } from '@kokuin/token'
import { afterEach, describe, expect, test, vi } from 'vitest'

import type { NativeState as EngineState } from '../src/engine/native-state.js'
import {
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import * as ledger from '../src/ledger.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import {
  decodeEngine,
  reconstructGroup as deriveGroup,
  encodeEngine,
  engineCheckpoint,
  engineState,
  restoreFromState,
} from './fixtures/engine.js'

async function fixture(groupID = 'ledger-memo') {
  const identity = await randomIdentity()
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity,
    groupID,
  })
  const restore = (tokens: Array<string>) => {
    const checkpoint = decodeEngine(encodeEngine(engineCheckpoint(group)))
    if (checkpoint == null) throw new Error('invalid stored state')
    return restoreFromState({ ...checkpoint, credential: group.credential, ledgerEntries: tokens })
  }
  const sign = (value: string) =>
    ledger.signLedgerEntry({
      identity,
      entry: {
        type: 'app.value',
        groupID: group.groupID,
        subject: identity.id,
        value,
      },
    })
  return { identity, group, restore, sign }
}

afterEach(() => vi.restoreAllMocks())

describe('verified ledger replay', () => {
  test('reopens and clones verify only new token bytes', async () => {
    const { group, restore, sign } = await fixture()
    const tokens = await Promise.all(['one', 'two', 'three'].map(sign))
    const verify = vi.spyOn(ledger, 'verifyLedgerEntry')
    const first = await restore(tokens)
    expect(verify).toHaveBeenCalledTimes(3)
    verify.mockClear()

    const reopened = await restore(tokens)
    const clone = await deriveGroup({ group: first, state: engineState(group) as EngineState })
    const cloned = await restore(clone.ledgerTokens)
    expect(reopened.ledgerTokens).toEqual(tokens)
    expect(cloned.ledgerTokens).toEqual(tokens)
    expect(verify).not.toHaveBeenCalled()

    tokens.push(await sign('four'))
    const extended = await restore(tokens)
    expect(extended.ledgerTokens).toEqual(tokens)
    expect(verify).toHaveBeenCalledTimes(1)
  })

  test('restoring newly deserialised token arrays reuses verified content', async () => {
    const { restore, sign } = await fixture()
    const tokens = await Promise.all(['one', 'two', 'three'].map(sign))
    const verify = vi.spyOn(ledger, 'verifyLedgerEntry')

    expect((await restore(tokens)).ledgerTokens).toEqual(tokens)
    expect(
      (await restore(JSON.parse(JSON.stringify(tokens)) as Array<string>)).ledgerTokens,
    ).toEqual(tokens)
    expect(verify).toHaveBeenCalledTimes(tokens.length)
  })

  test('does not cache failed token verification', async () => {
    const { restore } = await fixture()
    const verify = vi.spyOn(ledger, 'verifyLedgerEntry')

    expect((await restore(['not-a-token'])).ledgerTokens).toEqual([])
    expect((await restore(['not-a-token'])).ledgerTokens).toEqual([])
    expect(verify).toHaveBeenCalledTimes(2)
  })

  test('rechecks expiry when content is reused by a new token array', async () => {
    const { identity, group, restore } = await fixture()
    const now = Math.floor(Date.now() / 1000)
    const tokens = [
      stringifyToken(
        await identity.signAuthorityToken({
          embedLongForm: true,
          payload: {
            type: 'app.value',
            groupID: group.groupID,
            subject: identity.id,
            value: 'one',
            exp: now + 60,
          },
        }),
      ),
    ]
    expect((await restore(tokens)).ledgerTokens).toEqual(tokens)
    vi.spyOn(Date, 'now').mockReturnValue((now + 61) * 1000)
    expect(
      (await restore(JSON.parse(JSON.stringify(tokens)) as Array<string>)).ledgerTokens,
    ).toEqual([])
  })

  test('a tampered token at a memoised position is dropped', async () => {
    const { restore, sign } = await fixture()
    const original = await sign('one')
    const tokens = [original]
    await restore(tokens)
    expect((await restore(tokens)).ledgerTokens).toEqual([original])

    const start = original.lastIndexOf('.') + 1
    tokens[0] = `${original.slice(0, start)}${original[start] === 'A' ? 'B' : 'A'}${original.slice(start + 1)}`
    const restored = await restore(tokens)
    expect(restored.ledgerTokens).toEqual([])
  })

  test('a different issuer at a memoised position requires its own signature', async () => {
    const { restore, sign, group } = await fixture()
    const original = await sign('one')
    const tokens = [original]
    await restore(tokens)
    const other = await randomIdentity()
    const replacement = await ledger.signLedgerEntry({
      identity: other,
      entry: {
        type: 'app.value',
        groupID: group.groupID,
        subject: other.id,
        value: 'two',
      },
    })
    tokens[0] = replacement
    const restored = await restore(tokens)
    expect(restored.ledger[0]?.verified.issuer).toBe(other.id)
    expect(restored.ledger[0]?.verified.entry.value).toBe('two')

    tokens[0] = `${replacement.slice(0, replacement.lastIndexOf('.'))}${original.slice(original.lastIndexOf('.'))}`
    expect((await restore(tokens)).ledgerTokens).toEqual([])
  })

  test('mutating a returned claim cannot poison a later replay', async () => {
    const { restore, sign } = await fixture()
    const tokens = [await sign('one')]
    const first = await restore(tokens)
    const held = first.ledger[0]
    if (held == null) throw new Error('missing entry')
    expect(() => {
      held.verified.entry.value = 'forged'
    }).toThrow(TypeError)
    expect((await restore(first.ledgerTokens)).ledger[0]?.verified.entry.value).toBe('one')
  })

  test('mutating a memo hit cannot poison a later replay', async () => {
    const { restore, sign } = await fixture()
    const first = await restore([await sign('one')])
    const tokens = first.ledgerTokens
    const verify = vi.spyOn(ledger, 'verifyLedgerEntry')
    const reopened = await restore(tokens)
    expect(verify).not.toHaveBeenCalled()
    const held = reopened.ledger[0]
    if (held == null) throw new Error('missing entry')
    expect(() => {
      held.verified.entry.value = 'forged'
    }).toThrow(TypeError)
    expect((await restore(first.ledgerTokens)).ledger[0]?.verified.entry.value).toBe('one')
    expect(verify).not.toHaveBeenCalled()
  })

  test('a memo hit still rejects entries from another group', async () => {
    const alice = await fixture()
    const bob = await fixture('other-ledger-memo')
    expect(alice.group.groupID).not.toBe(bob.group.groupID)
    const token = await alice.sign('one')
    const first = await alice.restore([token])
    expect(first.ledgerTokens).toEqual([token])
    const tokens = first.ledgerTokens
    const verify = vi.spyOn(ledger, 'verifyLedgerEntry')

    const memoised = await bob.restore(tokens)
    expect(verify).not.toHaveBeenCalled()
    const uncached = await bob.restore([...tokens])
    expect(verify).not.toHaveBeenCalled()
    expect(uncached.ledger).toEqual([])
    expect(memoised.ledger).toEqual(uncached.ledger)
    expect(memoised.ledgerTokens).toEqual([])
  })

  test('re-enacting a token cannot memoise a mutated public claim', async () => {
    const { identity, group, sign } = await fixture()
    const bob = await randomIdentity()
    const { invite } = await createInvite({
      group,
      identity,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
    })
    const added = await commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: bundle.publicPackage,
      invite,
    })
    const bodies = new Map<string, string>()
    const { group: receiver } = await processWelcome({
      identity: bob,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: async (ids) =>
          ids.map((id) => {
            const token = bodies.get(id)
            if (token == null) throw new Error('missing ledger token')
            return token
          }),
      },
    })
    const token = await sign('signed-value')
    bodies.set(ledger.ledgerEntryDigest(token), token)
    const first = await commitLedgerEntries({
      identity: identityForGroup(added.newGroup),
      group: added.newGroup,
      tokens: [token],
    })
    await receiver.processMessage({ message: first.commitMessage })
    const held = receiver.ledger.find((entry) => entry.token === token)
    if (held == null) throw new Error('missing entry')
    expect(() => {
      held.verified.entry.value = 'forged-value'
    }).toThrow(TypeError)

    const second = await commitLedgerEntries({
      identity: identityForGroup(first.newGroup),
      group: first.newGroup,
      tokens: [token],
    })
    await receiver.processMessage({ message: second.commitMessage })
    const checkpoint = decodeEngine(encodeEngine(engineCheckpoint(receiver)))
    if (checkpoint == null) throw new Error('invalid stored state')
    const restored = await restoreFromState({
      ...checkpoint,
      credential: receiver.credential,
      ledgerEntries: receiver.ledgerTokens,
    })
    expect(
      restored.ledger
        .filter((entry) => entry.token === token)
        .map(({ verified }) => verified.entry.value),
    ).toEqual(['signed-value', 'signed-value'])
  })

  test('a memo hit still checks token expiry', async () => {
    const { identity, group, restore } = await fixture()
    const now = Math.floor(Date.now() / 1000)
    const tokens = [
      stringifyToken(
        await identity.signAuthorityToken({
          embedLongForm: true,
          payload: {
            type: 'app.value',
            groupID: group.groupID,
            subject: identity.id,
            value: 'one',
            exp: now + 60,
          },
        }),
      ),
    ]
    expect((await restore(tokens)).ledgerTokens).toEqual(tokens)
    vi.spyOn(Date, 'now').mockReturnValue((now + 61) * 1000)
    expect((await restore(tokens)).ledgerTokens).toEqual([])
  })
})
