import { randomBytes } from 'node:crypto'
import { foldLog, pruneLog, snapshotOf } from '@kokuin/controller'
import { normalizeDID } from '@kokuin/token'
import {
  decodeHubStatement,
  deriveChainID,
  hubKeyPairFromSeed,
  type SignedHubStatement,
  signHubStatement,
} from '@kumiai/hub-chain'
import { MAX_KEY_PACKAGE_LENGTH, MAX_PAYLOAD_LENGTH } from '@kumiai/hub-protocol'
import {
  createGroup,
  createKeyPackageBundle,
  DEVICE_ENTRY_TYPE,
  decodeHubControllerChain,
  encodeHubControllerChain,
  exportGroupInfo,
  HISTORY_HORIZON,
  HUB_CONTROLLER_EXTENSION_TYPE,
  historySize,
  makeMLSCredential,
  mintLeafCapability,
  signLedgerEntry,
  verifyHubControllerChain,
  verifyLedgerEntry,
} from '@kumiai/mls'
import { encodeLedgerEntries } from '@kumiai/rpc'
import { toB64, toB64U } from '@sozai/codec'
import { expect, test } from 'vitest'

import { sealEntries } from '../src/crypto.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import {
  agent,
  bindingFor,
  buildEpoch,
  createEpochRotator,
  trustedGrant,
} from './fixtures/controller.js'

function assertRecordBudget(bytes: Uint8Array): void {
  expect(toB64(bytes).length * 1.25).toBeLessThanOrEqual(MAX_PAYLOAD_LENGTH)
  expect(bytes.length * 1.25).toBeLessThanOrEqual(1024 * 1024)
  expect(toB64U(bytes).length * 1.25).toBeLessThanOrEqual(1_398_102)
}

test('three-key inception ledger and KeyPackage fit record budgets with margin', async () => {
  const holder = await agent(41)
  const recipient = await agent(62)
  const epoch = await buildEpoch({ members: 10 })
  const signerGrant = await trustedGrant(holder, epoch.log.chain)
  const trusted = await trustedGrant(recipient, epoch.log.chain)
  const leafCapability = await mintLeafCapability({
    now: Date.now,
    signer: holder,
    controllerID: epoch.did,
    audience: recipient.id,
    leafKey: recipient.writeKey.publicKey,
    exp: Math.floor(Date.now() / 1000) + 3600,
    parent: signerGrant,
  })
  const binding = await bindingFor({
    identity: recipient,
    prefix: epoch.log.chain,
    issuer: { identity: holder, parent: signerGrant },
  })
  const credential = makeMLSCredential({ identity: recipient, controller: binding })
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ now: Date.now, identity: recipient, controller: binding }),
  )
  expect(recipient.doc.verificationMethod).toHaveLength(3)
  expect(credential.length * 1.25).toBeLessThanOrEqual(MAX_KEY_PACKAGE_LENGTH)
  expect(toB64(bundle.publicPackage).length * 1.25).toBeLessThanOrEqual(MAX_KEY_PACKAGE_LENGTH)
  const groupID = 'own-agents-size-budget'
  const entry = await signLedgerEntry({
    identity: holder,
    entry: {
      type: DEVICE_ENTRY_TYPE,
      groupID,
      subject: epoch.did,
      value: { op: 'seed', proof: epoch.log },
    },
  })
  expect(await verifyLedgerEntry({ token: entry })).not.toBeNull()
  const ledgerRecord = sealEntries({
    key: randomBytes(32),
    entries: encodeLedgerEntries({
      entries: [entry],
      tokens: [signerGrant, trusted, leafCapability],
    }),
  })
  assertRecordBudget(ledgerRecord)
  console.info(
    JSON.stringify({
      documentBytes: new TextEncoder().encode(JSON.stringify(recipient.doc)).length,
      longFormCharacters: recipient.longForm.length,
      credentialBytes: credential.length,
      keyPackageBytes: bundle.publicPackage.length,
      keyPackageBase64Characters: toB64(bundle.publicPackage).length,
      ledgerTokenBytes: new TextEncoder().encode(entry).length,
      ledgerRecordBytes: ledgerRecord.length,
      ledgerRecordBase64Characters: toB64(ledgerRecord).length,
    }),
  )
})

test('sealed ledger and companions after fifty rotations of ten three-key members fit the hub publish cap with margin', async () => {
  const holder = await agent(41)
  const recipient = await agent(62)
  const epoch = await buildEpoch({ members: 10 })
  for (const member of epoch.members) {
    expect(member.identity.doc.verificationMethod).toHaveLength(3)
  }
  const snapshot = snapshotOf({ state: epoch.head })
  const rotate = createEpochRotator(epoch)
  for (let count = 1; count <= 50; count++) {
    await rotate()
  }
  const proof = await pruneLog({ did: epoch.did, input: epoch.log })
  expect(proof.chain).toHaveLength(51)
  const long = snapshot.members.map(({ did }) => ({ did }))
  const short = long.map(({ did }) => ({ did: normalizeDID(did) }))
  expect(long).toHaveLength(10)
  expect(proof.chain[1]?.event).toMatchObject({ m: long })
  for (const { event } of proof.chain.slice(2)) {
    expect(event).toMatchObject({ m: short })
  }
  expect(proof.events).toHaveLength(0)
  const folded = await foldLog({ did: epoch.did, input: proof })
  if (!folded.ok) throw new Error(folded.reason)
  expect(snapshotOf({ state: folded.head }).members).toEqual(snapshot.members)
  const signerGrant = await trustedGrant(holder, proof.chain)
  const trusted = await trustedGrant(recipient, proof.chain)
  const leafCapability = await mintLeafCapability({
    now: Date.now,
    signer: holder,
    controllerID: epoch.did,
    audience: recipient.id,
    leafKey: recipient.writeKey.publicKey,
    exp: Math.floor(Date.now() / 1000) + 3600,
    parent: signerGrant,
  })
  const entry = await signLedgerEntry({
    identity: holder,
    entry: {
      type: DEVICE_ENTRY_TYPE,
      groupID: 'own-agents-size-budget',
      subject: epoch.did,
      value: { op: 'seed', proof },
    },
  })
  const verified = await verifyLedgerEntry({ token: entry })
  if (verified == null) throw new Error('Invalid seed entry')
  const { group } = await createGroup({
    now: Date.now,
    identity: holder,
    groupID: 'own-agents-size-budget',
  })
  const historyBytes = historySize({ tree: group.members(), entries: [verified] })
  expect(historyBytes).toBeGreaterThan(0)
  expect(historyBytes).toBeLessThan(HISTORY_HORIZON)
  const sealed = sealEntries({
    key: randomBytes(32),
    entries: encodeLedgerEntries({
      entries: [entry],
      tokens: [signerGrant, trusted, leafCapability],
    }),
  })
  const base64Characters = toB64(sealed).length
  console.info(
    JSON.stringify({
      rotations: 50,
      historyBytes,
      members: epoch.members.length,
      prunedChainEvents: proof.chain.length,
      prunedEpochEvents: proof.events.length,
      ledgerTokenBytes: new TextEncoder().encode(entry).length,
      sealedLedgerAndCompanionsBytes: sealed.length,
      sealedLedgerAndCompanionsBase64Characters: base64Characters,
      base64CharactersWithMargin: base64Characters * 1.25,
      hubPublishCap: MAX_PAYLOAD_LENGTH,
    }),
  )
  expect(base64Characters * 1.25).toBeLessThanOrEqual(MAX_PAYLOAD_LENGTH)
}, 120_000)

test('the complete 64-handover controller extension carries no device long forms', async () => {
  const identity = await agent(81)
  const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(10)).publicKey
  let controller = hubKeyPairFromSeed(new Uint8Array(32).fill(11))
  const initialControllerKey = controller.publicKey
  const chainID = deriveChainID(genesis)
  const entries: Array<SignedHubStatement> = []
  for (let index = 1; index <= 64; index++) {
    const next = hubKeyPairFromSeed(new Uint8Array(32).fill(index + 11))
    const signed = signHubStatement({
      secretKey: controller.secretKey,
      statement: {
        kind: 'controllerHandover',
        chainID,
        epoch: index,
        index,
        controllerKey: next.publicKey,
      },
    })
    expect(Object.keys(decodeHubStatement(signed.statement)).sort()).toEqual([
      'chainID',
      'controllerKey',
      'epoch',
      'index',
      'kind',
    ])
    entries.push(signed)
    controller = next
  }
  const encoded = encodeHubControllerChain(entries)
  const decoded = decodeHubControllerChain(encoded)
  expect(decoded).toHaveLength(64)
  expect(
    verifyHubControllerChain({
      anchor: {
        creatorDID: identity.id,
        version: 1,
        hubGenesis: toB64U(genesis),
        hubInitialController: toB64U(initialControllerKey),
      },
      entries: decoded,
    }),
  ).toEqual(controller.publicKey)
  expect(encoded.length * 1.25).toBeLessThanOrEqual(65_535)
  assertRecordBudget(encoded)
  const { group } = await createGroup({
    now: Date.now,
    identity,
    groupID: 'controller-chain-size-budget',
    hub: { genesisKey: genesis, initialControllerKey },
    extensions: [{ type: HUB_CONTROLLER_EXTENSION_TYPE, data: encoded }],
  })
  const { groupInfo } = await exportGroupInfo({ group })
  assertRecordBudget(groupInfo)
  console.info(
    JSON.stringify({
      groupInfoBytes: groupInfo.length,
      controllerChainBytes: encoded.length,
      controllerChainBase64Characters: toB64(encoded).length,
    }),
  )
})
