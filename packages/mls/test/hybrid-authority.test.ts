import { audienceConfirmation, capabilityDigest } from '@kokuin/capability'
import {
  createControllerIdentity,
  createInception,
  createRevoke,
  keyTarget,
} from '@kokuin/controller'
import { compositeSign } from '@kokuin/crypto'
import { createMultiKeyIdentity, encodePeer4, encodePublicKey, stringifyToken } from '@kokuin/token'
import { fromUTF, toB64U } from '@sozai/codec'
import { b64uFromJSON } from '@sozai/json'
import { expect, test } from 'vitest'

import { asControllerLog } from '../src/controller-log.js'
import { verifyLeafCredential } from '../src/engine/authentication.js'
import { makeEngineCredential } from '../src/engine/credential.js'
import { decodeCanonicalGroupInfo, isSignedBy } from '../src/engine/recovery.js'
import { treeView } from '../src/engine/tree.js'
import { createGroup } from '../src/group.js'
import { engineContextFor, engineStateFor } from '../src/group-handle.js'
import { exportGroupInfo } from '../src/group-info.js'
import {
  attestTreeTime,
  preservationClock,
  publishControllerLog,
  renewLeaf,
  revokeWithProof,
} from '../src/group-lifecycle.js'
import { signLedgerEntry, verifyLedgerEntry } from '../src/ledger.js'
import {
  createRecoveryRequest,
  openRecoveryGroupInfo,
  sealGroupInfo,
  verifyRecoveryRequest,
} from '../src/recovery.js'
import { openRecoveryVerdict, sealRecoveryVerdict } from '../src/recovery-verdict.js'
import { registryForLog } from '../src/registry.js'
import { fixtureLookup, rememberToken } from './fixtures/capability-tokens.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'

async function device(value: number) {
  return createMultiKeyIdentity({
    writeSeed: new Uint8Array(32).fill(value),
    authoritySeed: new Uint8Array(32).fill(value + 1),
    agreementSeed: new Uint8Array(32).fill(value + 2),
  })
}

test('child capabilities require the grant audience authority key, independently of cnf', async () => {
  const seed = new Uint8Array(32).fill(31)
  const inception = await createInception({ seed, profile: 0 })
  const controller = await createControllerIdentity({
    seed,
    profile: 0,
    log: asControllerLog([inception]),
  })
  const issuer = await device(51)
  const holder = await device(71)
  const claims = {
    sub: controller.id,
    act: 'authenticate',
    res: 'kumiai/mls-leaf',
    iat: 100,
    exp: 200,
  }
  const parent = stringifyToken(
    await controller.signToken({
      payload: {
        ...claims,
        aud: issuer.longForm,
        cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: issuer.writeKey.publicKey }),
      },
    }),
  )
  const child = {
    ...claims,
    aud: holder.id,
    capDigest: capabilityDigest(parent),
    cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: holder.writeKey.publicKey }),
  }
  const holderGrant = rememberToken(
    stringifyToken(
      await controller.signToken({
        payload: {
          ...claims,
          aud: holder.id,
          cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: holder.writeKey.publicKey }),
        },
      }),
    ),
  )
  rememberToken(parent)
  for (const authority of [false, true]) {
    const token = stringifyToken(
      await (authority ? issuer.signAuthorityToken : issuer.signToken)({
        payload: child,
        embedLongForm: true,
      }),
    )
    const credential = makeEngineCredential({
      identity: holder,
      controller: {
        id: controller.id,
        head: fixtureHead([inception]),
        capabilityDigest: rememberToken(token),
        holderGrantDigest: holderGrant,
      },
    })
    const result = verifyLeafCredential({
      credential,
      signaturePublicKey: holder.writeKey.publicKey,
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
      },
    })
    if (authority) await expect(result).resolves.toBeUndefined()
    else await expect(result).rejects.toThrow()
  }
})

test('ledger entries refuse write signatures and accept composite authority signatures', async () => {
  const identity = await device(81)
  const entry = { type: 'test', groupID: 'group', subject: 'subject', value: 1 }
  const write = stringifyToken(await identity.signToken({ payload: entry, embedLongForm: true }))
  expect(await verifyLedgerEntry({ token: write })).toBeNull()
  expect(await verifyLedgerEntry({ token: await signLedgerEntry({ identity, entry }) })).toEqual({
    issuer: identity.id,
    entry,
  })
})

test('recovery rejects write requests and uses the authentication key for composite attestations', async () => {
  const identity = await device(91)
  const { group } = await createGroup({ identity, now: Date.now, groupID: 'hybrid-recovery' })
  const held = await createRecoveryRequest({ group, identity, requestID: 'request' })
  await expect(verifyRecoveryRequest({ token: held.request })).resolves.toMatchObject({
    requestID: 'request',
  })
  const parts = held.request.split('.')
  const payload = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString())
  delete payload.iss
  const write = stringifyToken(await identity.signToken({ payload, embedLongForm: true }))
  await expect(verifyRecoveryRequest({ token: write })).rejects.toThrow()
  const sealed = await sealGroupInfo({ group, identity, request: held.request })
  await expect(
    openRecoveryGroupInfo({
      group,
      sealed,
      requestID: 'request',
      ephemeralPrivateKey: held.ephemeralPrivateKey,
    }),
  ).resolves.toMatchObject({ signer: identity.id })
  const verdict = {
    groupID: group.groupID,
    requestID: 'request',
    position: 'position',
    commitDigest: 'digest',
    verdict: 'refused' as const,
    reason: 'policy' as const,
  }
  const reply = await sealRecoveryVerdict({ group, identity, request: held.request, verdict })
  await expect(
    openRecoveryVerdict({
      group,
      sealed: reply,
      requestID: 'request',
      ephemeralPrivateKey: held.ephemeralPrivateKey,
    }),
  ).resolves.toMatchObject({ signer: identity.id, verdict })
})

test('lifecycle operations reject an authority identity belonging to another member', async () => {
  const identity = await device(121)
  const other = await device(131)
  const { group } = await createGroup({ identity, now: Date.now, groupID: 'identity-mismatch' })
  const params = {
    group,
    identity: other,
    log: { chain: [], events: [] },
    now: Date.now,
    candidateTree: treeView(engineStateFor(group)),
    candidateRegistry: group.registry,
    binding: { id: identity.id, head: { sequence: 0, digest: 'unused' } },
    capabilityTokens: [],
  }
  for (const operation of [
    () => publishControllerLog(params),
    () => preservationClock(params),
    () => attestTreeTime(params),
    () => renewLeaf(params),
    () => revokeWithProof(params),
  ]) {
    await expect(operation()).rejects.toThrow('authority identity must match the group member DID')
  }
})

test('a document sharing the victim leaf key cannot sign a child for the victim grant', async () => {
  const seed = new Uint8Array(32).fill(31)
  const inception = await createInception({ seed, profile: 0 })
  const controller = await createControllerIdentity({
    seed,
    profile: 0,
    log: asControllerLog([inception]),
  })
  const victim = await device(51)
  const attacker = await createMultiKeyIdentity({
    writeSeed: victim.writeKey.privateKey,
    authoritySeed: new Uint8Array(32).fill(222),
    agreementSeed: new Uint8Array(32).fill(224),
  })
  const holder = await device(71)
  const claims = {
    sub: controller.id,
    act: 'authenticate',
    res: 'kumiai/mls-leaf',
    iat: 100,
    exp: 200,
  }
  const parent = stringifyToken(
    await controller.signToken({
      payload: {
        ...claims,
        aud: victim.longForm,
        cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: victim.writeKey.publicKey }),
      },
    }),
  )
  const holderGrant = stringifyToken(
    await controller.signToken({
      payload: {
        ...claims,
        aud: holder.id,
        cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: holder.writeKey.publicKey }),
      },
    }),
  )
  const payload = {
    ...claims,
    aud: holder.id,
    capDigest: rememberToken(parent),
    cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: holder.writeKey.publicKey }),
  }
  for (const spoofIssuer of [false, true]) {
    const signed = await attacker.signAuthorityToken({ payload, embedLongForm: true })
    let token = stringifyToken(signed)
    if (spoofIssuer) {
      if (attacker.authorityKey == null) throw new Error('Missing authority key')
      const data = `${b64uFromJSON(signed.header)}.${b64uFromJSON({ ...signed.payload, iss: victim.longForm })}`
      token = `${data}.${toB64U(compositeSign({ privateKey: attacker.authorityKey.privateKey, message: fromUTF(data) }))}`
    }
    const credential = makeEngineCredential({
      identity: holder,
      controller: {
        id: controller.id,
        head: fixtureHead([inception]),
        capabilityDigest: rememberToken(token),
        holderGrantDigest: rememberToken(holderGrant),
      },
    })
    await expect(
      verifyLeafCredential({
        credential,
        signaturePublicKey: holder.writeKey.publicKey,
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
        },
      }),
    ).rejects.toThrow()
  }
})

test.each(['write', 'kem', 'authority'] as const)(
  'denying the %s key blocks member admission and retention',
  async (purpose) => {
    const epoch = await buildEpoch({ members: 1 })
    const member = epoch.members[0]
    if (member == null) throw new Error('Missing member')
    const key = member.identity.keys.find((key) => key.purpose === purpose)
    if (key == null) throw new Error('Missing device key')
    const revoke = await createRevoke({
      did: epoch.did,
      head: epoch.head,
      parents: [member.add],
      signer: epoch.root,
      target: keyTarget(encodePublicKey(key)),
    })
    const registry = await registryForLog({
      controller: epoch.did,
      log: { chain: epoch.log.chain, events: [...epoch.log.events, revoke] },
      resolveControllerChain: fixtureResolveControllerChain,
    })
    const credential = makeEngineCredential({
      identity: member.identity,
      controller: {
        id: epoch.did,
        head: fixtureHead(epoch.log.chain),
        member: { add: member.add, g: 0 },
        iat: 100,
      },
    })
    for (const mode of ['admit', 'retain'] as const) {
      await expect(
        verifyLeafCredential({
          credential,
          signaturePublicKey: member.identity.writeKey.publicKey,
          deps: {
            directGrantsOnly: () => false,
            resolveControllerChain: fixtureResolveControllerChain,
            tokens: fixtureLookup,
            judging: () => ({ registry, stage: 'full', mode }),
            mayKeepDeniedIssuer: () => mode === 'retain',
          },
        }),
      ).rejects.toMatchObject({ detail: mode === 'admit' ? 'denied-id' : 'member-removed' })
    }
  },
)

test('a device document missing its authority method cannot authorize ledger entries or recovery requests', async () => {
  const identity = await device(141)
  const doc = { ...identity.doc, assertionMethod: [] }
  const { longForm } = encodePeer4(doc)
  const signed = await identity.signAuthorityToken({
    payload: { type: 'test', groupID: 'group', subject: 'subject', value: 1 },
    embedLongForm: true,
  })
  const data = `${b64uFromJSON(signed.header)}.${b64uFromJSON({ ...signed.payload, iss: longForm })}`
  if (identity.authorityKey == null) throw new Error('Missing authority key')
  const token = `${data}.${toB64U(compositeSign({ privateKey: identity.authorityKey.privateKey, message: fromUTF(data) }))}`
  expect(await verifyLedgerEntry({ token })).toBeNull()
  const { group } = await createGroup({ identity, now: Date.now, groupID: 'missing-authority' })
  const held = await createRecoveryRequest({ group, identity, requestID: 'missing' })
  await expect(verifyRecoveryRequest({ token: held.request })).resolves.toMatchObject({
    requestID: 'missing',
  })
  const requestPayload: Record<string, unknown> = JSON.parse(
    Buffer.from(held.request.split('.')[1] ?? '', 'base64url').toString(),
  )
  const requestData = `${b64uFromJSON(signed.header)}.${b64uFromJSON({ ...requestPayload, iss: longForm })}`
  const forged = `${requestData}.${toB64U(compositeSign({ privateKey: identity.authorityKey.privateKey, message: fromUTF(requestData) }))}`
  await expect(verifyRecoveryRequest({ token: forged })).rejects.toThrow()
})

test('GroupInfo refuses a composite public key and accepts the document authentication key', async () => {
  const identity = await device(151)
  const { group } = await createGroup({ identity, now: Date.now, groupID: 'groupinfo-key' })
  const { groupInfo } = await exportGroupInfo({ group })
  const inspected = decodeCanonicalGroupInfo(groupInfo)
  if (identity.authorityKey == null) throw new Error('Missing authority key')
  await expect(
    isSignedBy({
      groupInfo,
      signature: inspected.signature,
      publicKey: identity.authorityKey.publicKey,
      context: engineContextFor(group),
    }),
  ).resolves.toBe(false)
  await expect(
    isSignedBy({
      groupInfo,
      signature: inspected.signature,
      publicKey: identity.writeKey.publicKey,
      context: engineContextFor(group),
    }),
  ).resolves.toBe(true)
})

test('recovery refuses isolated write-signed attestations and verdicts after a valid authority request', async () => {
  const identity = await device(161)
  const { group } = await createGroup({ identity, now: Date.now, groupID: 'isolated-recovery' })
  const held = await createRecoveryRequest({ group, identity, requestID: 'isolated' })
  const writeAuthority = { ...identity, signAuthorityToken: identity.signToken }
  const opening = { group, requestID: 'isolated', ephemeralPrivateKey: held.ephemeralPrivateKey }
  const attestation = await sealGroupInfo({
    group,
    identity: writeAuthority,
    request: held.request,
  })
  await expect(openRecoveryGroupInfo({ ...opening, sealed: attestation })).rejects.toMatchObject({
    reason: 'unauthenticated',
  })
  const verdict = {
    groupID: group.groupID,
    requestID: 'isolated',
    position: 'position',
    commitDigest: 'digest',
    verdict: 'refused' as const,
    reason: 'policy' as const,
  }
  const reply = await sealRecoveryVerdict({
    group,
    identity: writeAuthority,
    request: held.request,
    verdict,
  })
  await expect(openRecoveryVerdict({ ...opening, sealed: reply })).rejects.toThrow()
})
