import { encodeMultibase, stringifyToken } from '@kokuin/token'
import { expect, test } from 'vitest'

import { createGroup, exportGroupInfo } from '../src/group.js'
import type { RecoveryRequest } from '../src/recovery.js'
import {
  createRecoveryRequest,
  openRecoveryGroupInfo,
  openSealedLedger,
  RECOVERY_REQUEST_TYPE,
  RecoveryRequestError,
  SEALED_GROUP_INFO_VERSION,
  SealedGroupInfoError,
  sealGroupInfo,
  sealLedger,
  verifyRecoveryRequest,
} from '../src/recovery.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { randomIdentity } from './fixtures/device.js'

test('recoveryRoundTripOnXWing', async () => {
  const identity = await randomIdentity()
  const { group } = await createGroup(
    fixtureOptions({ identity, now: Date.now, groupID: 'recovery-xwing' }),
  )
  const { request, ephemeralPublicKey, ephemeralPrivateKey } = await createRecoveryRequest({
    group,
    identity,
    requestID: 'xwing-round-trip',
  })
  expect(ephemeralPublicKey).toHaveLength(1216)
  expect(ephemeralPrivateKey).toHaveLength(32)
  const verified = await verifyRecoveryRequest({ token: request, crypto: group.crypto })
  expect(verified.ephemeralPublicKey).toEqual(ephemeralPublicKey)
  const sealed = await sealGroupInfo({ group, identity, request })
  const opened = await openRecoveryGroupInfo({
    group,
    sealed,
    requestID: 'xwing-round-trip',
    ephemeralPrivateKey,
  })
  expect(opened.groupInfo).toEqual((await exportGroupInfo({ group })).groupInfo)
  const sealedLedger = await sealLedger({ group, request })
  expect(
    await openSealedLedger({
      group,
      sealed: sealedLedger,
      requestID: 'xwing-round-trip',
      ephemeralPrivateKey,
    }),
  ).toEqual(await group.getLedger())
})

test('recoveryRefusesClassicalKey', async () => {
  const identity = await randomIdentity()
  const signed = await identity.signAuthorityToken<RecoveryRequest>({
    payload: {
      type: RECOVERY_REQUEST_TYPE,
      groupID: 'recovery-classical',
      requestID: 'classical-key',
      ephemeralKey: encodeMultibase(new Uint8Array(32)),
    },
    embedLongForm: true,
  })
  await expect(verifyRecoveryRequest({ token: stringifyToken(signed) })).rejects.toMatchObject({
    constructor: RecoveryRequestError,
    reason: 'malformed',
  })
})

test('recoveryRefusesShortEnc', async () => {
  const identity = await randomIdentity()
  const { group } = await createGroup(
    fixtureOptions({ identity, now: Date.now, groupID: 'recovery-short-enc' }),
  )
  const sealed = new Uint8Array(1 + 32 + 16)
  sealed[0] = SEALED_GROUP_INFO_VERSION
  await expect(
    openRecoveryGroupInfo({
      group,
      sealed,
      requestID: 'short-enc',
      ephemeralPrivateKey: new Uint8Array(0),
    }),
  ).rejects.toMatchObject({ constructor: SealedGroupInfoError, reason: 'malformed' })
})
