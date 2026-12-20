import { createControllerIdentity, createRotate, type SignedEvent } from '@kokuin/controller'
import { encodeMultibase, now, stringifyToken } from '@kokuin/token'
import { MAX_PAYLOAD_LENGTH } from '@kumiai/hub-protocol'
import {
  createGroup,
  createRecoveryRequest,
  exportGroupInfo,
  HISTORY_HORIZON,
  historySize,
  ledgerEntryDigest,
  mintLeafCapability,
  mintTrustedGrant,
  processWelcome,
  sealGroupInfo,
  signLedgerEntry,
  XWING_KEM,
} from '@kumiai/mls'
import { independentPeer } from '@kumiai/mls-rpc-testing'
import {
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  encodeRecoveryReply,
} from '@kumiai/rpc'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@sozai/bytes'

import { fixtureOptions, fixtureToken, rememberToken } from './capability-tokens.js'
import { denyEffects, revokeChain, snapshotForChain } from './controller-chain.js'
import { fixtureHead, fixtureResolveControllerChain } from './controller-head.js'
import {
  buildCommit,
  buildLog,
  controllerID,
  historyBytes,
  inception,
  jsonBytes,
  peer,
  sealHistoryEntries,
  seed,
} from './history-probe.js'

export type OnHorizonFramesParams = {
  frames: Record<string, Uint8Array>
  delta: number
  attestationGrowth: number
}

export type FrameMeasurementsOptions = {
  logSize?: number
  onlyHorizon?: boolean
  onHorizonFrames?: (params: OnHorizonFramesParams) => Promise<void>
}

export async function frameMeasurements(options?: FrameMeasurementsOptions) {
  const alice = await peer(41)
  const bob = await peer(51)
  const target = await peer(71)
  const log = await buildLog({
    count: options?.logSize ?? 128,
    target: target.id,
  })
  const sums = [0]
  for (const event of log) sums.push((sums.at(-1) ?? 0) + jsonBytes(event).length)
  const groupID = 'history-probe'
  const requestID = 'e871e04b-e0dc-4a4d-a3ae-c050360d5c22'
  const signer = await createControllerIdentity({
    seed,
    profile: 0,
    log: { chain: [inception], events: [] },
  })
  const binding = async (identity: typeof alice, prefix: Array<SignedEvent>) => {
    const authority = await createControllerIdentity({
      seed,
      profile: 0,
      log: { chain: prefix, events: [] },
    })
    return {
      id: controllerID,
      head: fixtureHead(prefix),
      capabilityDigest: rememberToken(
        await mintLeafCapability({
          now: Date.now,
          signer: authority,
          controllerID,
          audience: identity.id,
          leafKey: identity.writeKey.publicKey,
          exp: now() + 3600,
        }),
      ),
    }
  }
  const parent = await mintTrustedGrant({
    now: Date.now,
    signer,
    controllerID,
    audience: bob.id,
    leafKey: bob.writeKey.publicKey,
    exp: now() + 7200,
  })
  const child = await mintLeafCapability({
    now: Date.now,
    signer: bob,
    controllerID,
    audience: alice.id,
    leafKey: alice.writeKey.publicKey,
    exp: now() + 3600,
    parent,
  })
  printTable(
    [parent, child, fixtureToken((await binding(alice, [inception])).capabilityDigest)].map(
      (token, i) => ({
        kind: ['trusted grant', 'chained leaf', 'direct leaf'][i],
        tokenBytes: token.length,
        payloadRawBytes: Buffer.from(token.split('.')[1] ?? '', 'base64url').length,
        payloadBase64urlChars: token.split('.')[1]?.length,
      }),
    ),
  )
  type Measurement = {
    history: number
    frames: Record<string, { rawBytes: number; base64Chars: number }>
    proofBytes: number
    proofTokenBytes: number
    consumer: boolean
    count: number
    distribution: string
  }
  type MeasureParams = {
    count: number
    distribution: 'tree' | 'proof'
    consumer: boolean
    exactHorizon?: boolean
  }
  const cache = new Map<string, Measurement>()
  async function measure(params: MeasureParams): Promise<Measurement> {
    const { count, distribution, consumer, exactHorizon = false } = params
    const key = `${count}/${distribution}/${consumer}/${exactHorizon}`
    const cached = cache.get(key)
    if (cached != null) return cached
    const prefix = distribution === 'tree' ? log.slice(0, count) : [inception]
    if (exactHorizon && distribution === 'tree') {
      const prior = prefix.at(-2)
      if (prior == null) throw new Error('Missing rotation prior')
      const gap = HISTORY_HORIZON - historyBytes(prefix)
      prefix[count - 1] = await createRotate({
        seed: seed,
        profile: 0,
        did: controllerID,
        prior: prior.event,
        snapshot: await snapshotForChain(controllerID, prefix.slice(0, -1)),
        seal: 's'.repeat(gap - 7),
      })
    }
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID,
        controller: await binding(alice, prefix),
        controllerLog: { chain: prefix, events: [] },
        commitPolicy: () => 'accept',
      }),
    )
    const stock = await independentPeer(
      fixtureOptions({
        identity: bob,
        controller: await binding(bob, prefix),
        lifetime: {
          notBefore: BigInt(Math.max(0, Math.floor(Date.now() / 1000) - 3600)),
          notAfter: BigInt(Math.floor(Date.now() / 1000) + 86400 * 28),
        },
      }),
    )
    const bundle = stock.bundle
    const tokens: Array<string> = [...group.ledgerTokens]
    let proof: Array<SignedEvent> = []
    if (distribution === 'proof') {
      const rotations = log.slice(0, count)
      const prior = rotations.at(-1)
      if (prior == null) throw new Error('Missing proof prior')
      proof = [
        ...rotations,
        await revokeChain({
          seed: seed,
          profile: 0,
          did: controllerID,
          chain: rotations,
          subject: target.id,
        }),
      ]
      if (exactHorizon) {
        const priorRotate = rotations.at(-2)
        if (priorRotate == null) throw new Error('Missing proof rotation prior')
        const sealSize = HISTORY_HORIZON - historyBytes(prefix) - historyBytes(proof.slice(1)) - 7
        let matched = false
        for (let offset = -2; offset <= 2; offset++) {
          const rotation = await createRotate({
            seed: seed,
            profile: 0,
            did: controllerID,
            prior: priorRotate.event,
            snapshot: await snapshotForChain(controllerID, rotations.slice(0, -1)),
            seal: 's'.repeat(sealSize + offset),
          })
          proof = [
            ...rotations.slice(0, -1),
            rotation,
            await revokeChain({
              seed: seed,
              profile: 0,
              did: controllerID,
              chain: [...rotations.slice(0, -1), rotation],
              subject: target.id,
            }),
          ]
          if (historyBytes(prefix) + historyBytes(proof.slice(1)) === HISTORY_HORIZON) {
            matched = true
            break
          }
        }
        if (!matched) throw new Error('Cannot reach exact history horizon')
      }
      tokens.push(
        await signLedgerEntry({
          identity: alice,
          entry: {
            type: 'kumiai.device',
            groupID,
            subject: controllerID,
            value: {
              effects: denyEffects(proof, target.id),
              removed: [],
              op: 'revoke',
              subject: target.id,
              proof: { chain: proof.slice(1), events: [] },
              revoked: [{ did: target.id }],
            },
          },
        }),
      )
    }
    if (consumer)
      tokens.push(
        await signLedgerEntry({
          identity: alice,
          entry: {
            type: 'consumer.data',
            groupID,
            subject: bob.id,
            value: { data: 'a'.repeat(64 * 1024), label: '組合 café 🚀' },
          },
        }),
      )
    const { commit, welcome, derived } = await buildCommit({
      identity: alice,
      group,
      bundle,
      tokens,
    })
    const ledger = encodeLedgerEntries({ entries: tokens, tokens: [] })
    const uint32 = (value: number): Uint8Array => {
      const bytes = new Uint8Array(4)
      new DataView(bytes.buffer).setUint32(0, value)
      return bytes
    }
    const recoveryLedger = concatBytes([
      uint32(tokens.length),
      ...tokens.map((token) => {
        const bytes = new TextEncoder().encode(token)
        return concatBytes([uint32(bytes.length), bytes])
      }),
    ])
    const sealedEntries = await sealHistoryEntries({ group, entries: ledger })
    const commitFrame = encodeHandshakeFrame({
      kind: 0,
      payload: encodeCommitFrame({ commit, sealedEntries }),
    })
    const { groupInfo } = await exportGroupInfo({ group: derived })
    const attestation = stringifyToken(
      await alice.signAuthorityToken({
        payload: {
          type: 'kumiai.recovery-groupinfo',
          groupID,
          requestID,
          groupInfoDigest: encodeMultibase(sha256(groupInfo)),
        },
        embedLongForm: true,
      }),
    )
    const tokenBytes = new TextEncoder().encode(attestation)
    const plaintext = new Uint8Array(
      8 + tokenBytes.length + groupInfo.length + recoveryLedger.length,
    )
    new DataView(plaintext.buffer).setUint32(0, tokenBytes.length)
    plaintext.set(tokenBytes, 4)
    new DataView(plaintext.buffer).setUint32(4 + tokenBytes.length, groupInfo.length)
    plaintext.set(groupInfo, 8 + tokenBytes.length)
    plaintext.set(recoveryLedger, 8 + tokenBytes.length + groupInfo.length)
    await stock.welcome(welcome)
    const hpke = stock.context.cipherSuite.hpke
    const ephemeral = await hpke.generateKeyPair()
    const info = new TextEncoder().encode('kumiai/mls/recovery/v1')
    const field = (text: string) => {
      const bytes = new TextEncoder().encode(text)
      const out = new Uint8Array(4 + bytes.length)
      new DataView(out.buffer).setUint32(0, bytes.length)
      out.set(bytes, 4)
      return out
    }
    const aad = Buffer.concat([
      new TextEncoder().encode('kumiai/mls/recovery-aad/v1'),
      field(groupID),
      field(bob.id),
      field(requestID),
    ])
    const { ct, enc } = await hpke.seal(ephemeral.publicKey, plaintext, info, aad)
    const opened = await hpke.open(ephemeral.privateKey, enc, ct, info, aad)
    if (!Buffer.from(opened).equals(Buffer.from(plaintext)))
      throw new Error('HPKE round trip failed')
    const sealed = Uint8Array.from([1, ...enc, ...ct])
    const provisional = encodeHandshakeFrame({
      kind: 2,
      payload: encodeRecoveryReply({ requestID, groupInfo: sealed }),
    })
    const requester = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite: { groupID, inviterID: alice.id, recipientDID: bob.id, ledgerEntries: tokens },
      welcome,
      keyPackageBundle: bundle,
    })
    const request = await createRecoveryRequest({
      group: requester.group,
      identity: bob,
      requestID,
    })
    const finalSeal = await sealGroupInfo({
      group: derived,
      identity: alice,
      request: request.request,
    })
    const reply = encodeHandshakeFrame({
      kind: 2,
      payload: encodeRecoveryReply({ requestID, groupInfo: finalSeal }),
    })
    const finalPlaintext = await hpke.open(
      await hpke.importPrivateKey(request.ephemeralPrivateKey),
      finalSeal.slice(1, 1 + XWING_KEM.encLength),
      finalSeal.slice(1 + XWING_KEM.encLength),
      info,
      aad,
    )
    const finalTokenLength = new DataView(
      finalPlaintext.buffer,
      finalPlaintext.byteOffset,
    ).getUint32(0)
    const finalToken = new TextDecoder().decode(finalPlaintext.slice(4, 4 + finalTokenLength))
    const finalPayload: { ledgerDigest: string; groupInfoDigest: string } = JSON.parse(
      Buffer.from(finalToken.split('.')[1] ?? '', 'base64url').toString(),
    )
    const finalGroupInfoOffset = 8 + finalTokenLength
    const finalGroupInfoLength = new DataView(
      finalPlaintext.buffer,
      finalPlaintext.byteOffset,
    ).getUint32(4 + finalTokenLength)
    if (
      !Buffer.from(
        finalPlaintext.slice(finalGroupInfoOffset, finalGroupInfoOffset + finalGroupInfoLength),
      ).equals(Buffer.from(groupInfo))
    )
      throw new Error('Recovery GroupInfo changed between exports')
    if (
      finalPlaintext.length - finalGroupInfoOffset - finalGroupInfoLength !==
      recoveryLedger.length
    )
      throw new Error('Unexpected recovery ledger framing overhead')

    const provisionalPayload: Record<string, unknown> = JSON.parse(
      Buffer.from(attestation.split('.')[1] ?? '', 'base64url').toString(),
    )
    const expectedPayload = jsonBytes({
      ...provisionalPayload,
      ledgerDigest: finalPayload.ledgerDigest,
    })
    const attestationGrowth =
      Buffer.from(expectedPayload).toString('base64url').length -
      (attestation.split('.')[1]?.length ?? 0)
    if (finalTokenLength !== tokenBytes.length + attestationGrowth)
      throw new Error('Unexpected recovery attestation overhead')
    const delta = reply.length - provisional.length
    const invite = jsonBytes({
      groupID,
      inviterID: alice.id,
      recipientDID: bob.id,
      ledgerEntries: tokens,
    })
    const verdictToken = stringifyToken(
      await alice.signAuthorityToken({
        payload: {
          groupID,
          requestID,
          position: '1',
          commitDigest: ledgerEntryDigest(attestation),
          verdict: 'confirmed',
          epoch: '1',
          tag: encodeMultibase(sha256(commit)),
        },
        embedLongForm: true,
      }),
    )
    const verdictSeal = await hpke.seal(
      ephemeral.publicKey,
      new TextEncoder().encode(verdictToken),
      new TextEncoder().encode('kumiai/mls/recovery-verdict/v1'),
      aad,
    )
    const verdict = encodeHandshakeFrame({
      kind: 6,
      payload: encodeRecoveryReply({
        requestID,
        groupInfo: Uint8Array.from([1, ...verdictSeal.enc, ...verdictSeal.ct]),
      }),
    })
    const frames = {
      commit: commitFrame,
      Welcome: welcome,
      'Welcome + ledger (provisional binary attachment)': Buffer.concat([welcome, ledger]),
      'invite (JSON fixture)': invite,
      'sealed GroupInfo + ledger': reply,
      'verdict (estimated shape)': verdict,
    }
    if (exactHorizon && consumer) {
      await options?.onHorizonFrames?.({ frames, delta, attestationGrowth })
      printTable([
        {
          distribution,
          historyBytes: HISTORY_HORIZON,
          consumerBytes: 65536,
          provisionalReplyBytes: provisional.length,
          finalReplyBytes: reply.length,
          byteDelta: delta,
          attestationGrowth,
          ledgerFramingGrowth: 0,
          ledgerDigestChars: finalPayload.ledgerDigest.length,
          groupInfoDigestChars: finalPayload.groupInfoDigest.length,
        },
      ])
    }
    const history = historySize({
      tree: derived.members(),
      entries: derived.ledger.map(({ verified }) => verified),
    })
    if (history !== historyBytes(prefix) + historyBytes(proof.slice(1)))
      throw new Error('History measurement differs from the complete candidate ledger')
    const measured = {
      history,
      frames: Object.fromEntries(
        Object.entries(frames).map(([name, bytes]) => [
          name,
          { rawBytes: bytes.length, base64Chars: Buffer.from(bytes).toString('base64').length },
        ]),
      ),
      proofBytes: historyBytes(proof.slice(1)),
      proofTokenBytes: distribution === 'proof' ? (tokens[1]?.length ?? 0) : 0,
      consumer,
      count,
      distribution,
    }
    cache.set(key, measured)
    return measured
  }
  const rows = []
  const ceilings = []
  for (const distribution of ['tree', 'proof'] as const) {
    for (const consumer of options?.onlyHorizon ? [true] : [false, true]) {
      let near = 1
      while (
        near + 1 <= log.length &&
        (distribution === 'tree'
          ? (sums[near + 1] ?? 0)
          : jsonBytes(inception).length + (sums[near + 1] ?? 0) + 337) <= HISTORY_HORIZON
      )
        near++
      const horizon = await measure({ count: near, distribution, consumer, exactHorizon: true })
      if (horizon.history !== HISTORY_HORIZON) throw new Error('Horizon sample is not exact')
      for (const [frame, size] of Object.entries(horizon.frames))
        rows.push({
          distribution,
          consumerBytes: consumer ? 65536 : 0,
          frame,
          events: near,
          historyBytes: horizon.history,
          ...size,
          rawMargin: Math.floor((MAX_PAYLOAD_LENGTH * 3) / 4) - size.rawBytes,
          base64Margin: MAX_PAYLOAD_LENGTH - size.base64Chars,
        })
      printTable([
        {
          distribution,
          consumer,
          proofRawBytes: horizon.proofBytes,
          proofTokenBytes: horizon.proofTokenBytes,
          expansion: horizon.proofBytes === 0 ? null : horizon.proofTokenBytes / horizon.proofBytes,
        },
      ])
      if (options?.onlyHorizon) continue
      for (const frame of Object.keys(horizon.frames)) {
        const independent =
          frame === 'verdict (estimated shape)' ||
          (distribution === 'tree' && frame === 'invite (JSON fixture)') ||
          (distribution === 'proof' && frame === 'Welcome')
        if (independent) {
          ceilings.push({
            distribution,
            consumerBytes: consumer ? 65536 : 0,
            frame,
            ceiling: 'no history-dependent ceiling in this fixture shape',
            rawBytes: horizon.frames[frame]?.rawBytes,
            base64Chars: horizon.frames[frame]?.base64Chars,
          })
          continue
        }
        const horizonSize = horizon.frames[frame]
        if (
          horizonSize != null &&
          horizonSize.rawBytes <= Math.floor((MAX_PAYLOAD_LENGTH * 3) / 4) &&
          horizonSize.base64Chars <= MAX_PAYLOAD_LENGTH
        ) {
          ceilings.push({
            distribution,
            consumerBytes: consumer ? 65536 : 0,
            frame,
            ceiling: 'unreachable within the valid history range',
            historyBytes: horizon.history,
            ...horizonSize,
          })
          continue
        }
        const sample = await measure({ count: near, distribution, consumer })
        const slope = distribution === 'tree' ? 912 : 608
        let low = Math.min(
          1998,
          near +
            Math.floor(
              (Math.floor((MAX_PAYLOAD_LENGTH * 3) / 4) - (sample.frames[frame]?.rawBytes ?? 0)) /
                slope,
            ),
        )
        let high = low + 1
        let bracketed = false
        for (let attempt = 0; attempt < 12; attempt++) {
          const lower = await measure({ count: low, distribution, consumer })
          const upper = await measure({ count: high, distribution, consumer })
          if (
            (lower.frames[frame]?.rawBytes ?? Number.POSITIVE_INFINITY) <=
              Math.floor((MAX_PAYLOAD_LENGTH * 3) / 4) &&
            (upper.frames[frame]?.rawBytes ?? 0) > Math.floor((MAX_PAYLOAD_LENGTH * 3) / 4)
          ) {
            bracketed = true
            break
          }
          if (
            (lower.frames[frame]?.rawBytes ?? Number.POSITIVE_INFINITY) >
            Math.floor((MAX_PAYLOAD_LENGTH * 3) / 4)
          ) {
            low--
            high--
          } else {
            low++
            high++
          }
        }
        if (!bracketed) throw new Error(`No empirical ceiling bracket for ${distribution}/${frame}`)
        const fits = await measure({ count: low, distribution, consumer })
        const fails = await measure({ count: high, distribution, consumer })
        if (
          (fits.frames[frame]?.base64Chars ?? Number.POSITIVE_INFINITY) > MAX_PAYLOAD_LENGTH ||
          (fails.frames[frame]?.base64Chars ?? 0) <= MAX_PAYLOAD_LENGTH
        )
          throw new Error('Ceiling does not bracket frame cap')
        ceilings.push({
          distribution,
          consumerBytes: consumer ? 65536 : 0,
          frame,
          maxFitHistoryBytes: fits.history,
          events: low,
          rawBytes: fits.frames[frame]?.rawBytes,
          base64Chars: fits.frames[frame]?.base64Chars,
          nextHistoryBytes: fails.history,
          nextRawBytes: fails.frames[frame]?.rawBytes,
          nextBase64Chars: fails.frames[frame]?.base64Chars,
        })
      }
    }
  }
  printTable(rows)
  printTable(ceilings)
  if (process.env.KUMIAI_PROBE_REPORT === '1')
    process.stdout.write(`PROBE_JSON ${JSON.stringify({ rows, ceilings })}\n`)
  return rows.length > 0 && (options?.onlyHorizon === true || ceilings.length > 0)
}

function printTable(rows: Array<Record<string, unknown>>) {
  if (process.env.KUMIAI_PROBE_REPORT !== '1') return
  const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))]
  process.stdout.write(`| ${keys.join(' | ')} |\n| ${keys.map(() => '---').join(' | ')} |\n`)
  for (const row of rows)
    process.stdout.write(`| ${keys.map((key) => String(row[key] ?? '')).join(' | ')} |\n`)
}
