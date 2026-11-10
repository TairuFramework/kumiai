import { describe, expect, test } from 'vitest'

import type { ConformanceSourceBoundary, ConformanceSourceCounts } from './persistence-fixture.js'
import type { ConformanceSourceAuthorityFixture } from './registry-fixture.js'

export const sourceBoundaries: Array<ConformanceSourceBoundary> = [
  'private-restore',
  'open',
  'seal',
  'sign',
  'export',
  'derive',
  'fetch',
  'publish',
]
const protectedAliases = [
  'seal',
  'receive',
  'wrap',
  'unwrap',
  'sealEntries',
  'openEntries',
  'exportSecret',
  'checkpointSign',
  'recoveryRequest',
  'readCommitHeader',
]

function zero(counts: ConformanceSourceCounts): void {
  for (const boundary of sourceBoundaries)
    expect(counts[boundary], `no ${boundary} primitive may initiate`).toBe(0)
}

type OutcomeFixture = { authority: { aliasResult(): unknown } }
type OutcomeEvidence = {
  calibration: 'source-outcome'
  value: unknown
  expected: Record<string, unknown>
  observed?: unknown
  primitiveCounts?: ConformanceSourceCounts
}
function evidenceOf(f: OutcomeFixture): OutcomeEvidence | undefined {
  const value = f.authority.aliasResult()
  return value !== null &&
    typeof value === 'object' &&
    'calibration' in value &&
    value.calibration === 'source-outcome'
    ? (value as OutcomeEvidence)
    : undefined
}
function entryCounts(
  f: OutcomeFixture & { witness: { counts(): ConformanceSourceCounts } },
): ConformanceSourceCounts {
  return evidenceOf(f)?.primitiveCounts ?? f.witness.counts()
}
function resultOf(f: OutcomeFixture): unknown {
  const evidence = evidenceOf(f)
  return evidence === undefined ? f.authority.aliasResult() : evidence.value
}
function assertPositiveOutcome(f: OutcomeFixture, alias: string): void {
  const evidence = evidenceOf(f)
  if (evidence === undefined) return
  const { value, expected, observed } = evidence
  if (['seal', 'accessThenSeal', 'accounting', 'handoff'].includes(alias)) {
    expect(value, `${alias} returns a successful sealed application`).toMatchObject({
      epoch: expected.epoch,
      ciphertext: expect.any(Uint8Array),
      generation: expect.any(Number),
    })
    expect(
      (value as { ciphertext: Uint8Array }).ciphertext.length,
      `${alias} emits nonempty ciphertext`,
    ).toBeGreaterThan(0)
    if (expected.roundTrip)
      expect(
        observed,
        `${alias} ciphertext authenticates exact plaintext and sender`,
      ).toMatchObject({ payload: expected.payload, senderDID: expected.senderDID })
  } else if (alias === 'wrap') {
    expect(value, 'wrap returns ciphertext bytes').toBeInstanceOf(Uint8Array)
    expect((value as Uint8Array).length, 'wrap emits nonempty ciphertext').toBeGreaterThan(0)
    expect(observed, 'wrapped ciphertext authenticates exact plaintext and sender').toMatchObject(
      expected,
    )
  } else if (
    alias === 'openEntries' ||
    alias === 'retained-prepared' ||
    alias === 'tunnelDecrypt'
  ) {
    expect(value, `${alias} returns exact decrypted contents`).toEqual(expected.plaintext)
  } else if (alias === 'sealEntries') {
    expect(value, 'sealed entries carry the installed epoch').toMatchObject({
      epoch: expected.epoch,
      sealed: expect.any(Uint8Array),
    })
    expect(observed, 'sealed entries authenticate and open to exact contents').toEqual(
      expected.plaintext,
    )
  } else if (alias === 'exportSecret') {
    expect(value, 'export returns the reference secret for this label and epoch').toEqual(expected)
  } else if (alias === 'checkpointSign') {
    expect(value, 'checkpoint signing returns a frame').toBeInstanceOf(Uint8Array)
    expect(observed, 'signed checkpoint authenticates installed state').toMatchObject(expected)
  } else if (alias === 'checkpointCompare') {
    expect(value, 'public comparison authenticates the known checkpoint').toMatchObject(expected)
  } else if (alias === 'checkpointFact') {
    expect(value, 'fact read returns exact installed canonical bytes').toEqual(expected.canonical)
  } else if (alias === 'checkpointExport') {
    expect(value, 'checkpoint export returns a saved frame').toHaveLength(1)
    expect(observed, 'every exported checkpoint authenticates installed state').toEqual([
      expect.objectContaining(expected),
    ])
  } else if (alias === 'checkpointEvents' || alias === 'checkpointRefresh') {
    expect(value, `${alias} returns the genuine empty initial view`).toEqual([])
  } else if (['cachedRead', 'access', 'retained-access', 'retained-clone'].includes(alias)) {
    expect(value, 'copied read retains exact source binding and identity').toMatchObject({
      source: {
        key: expected.key,
        identity: { epoch: expected.epoch, authenticator: expect.any(Uint8Array) },
      },
    })
  } else if (alias === 'cachedControl') {
    expect(value, 'copied control returns the initial successful snapshot').toMatchObject(expected)
  } else if (alias === 'candidateJudge') {
    expect(value, 'candidate authenticates the confirmed verdict').toBe(expected.judgement)
  } else if (alias === 'candidateKey') {
    expect(value, 'candidate returns confirmation key bytes').toBeInstanceOf(Uint8Array)
    expect(observed, 'candidate key reproduces authenticated confirmation tag').toBe(expected.tag)
  } else if (alias === 'candidateSerialize') {
    expect(value, 'candidate serialization returns sealed bytes').toBeInstanceOf(Uint8Array)
    expect(value, 'candidate serialization returns the exact validated cached bytes').toEqual(
      expected.bytes,
    )
    expect((value as Uint8Array).length).toBeGreaterThan(0)
    expect(
      observed,
      'candidate serialization returns independent copies with pinned identity',
    ).toEqual({ copied: true, identity: expected.identity })
  } else if (alias === 'candidateMark') {
    expect(value, 'binding marking completes its void contract').toBeUndefined()
    expect(observed, 'marked controller candidate requires genuine binding renewal').toEqual(
      expected,
    )
  } else if (alias === 'candidateAccept') {
    expect(value, 'candidate acceptance installs the authenticated destination').toMatchObject(
      expected,
    )
  } else if (alias === 'buildCandidate' || alias === 'restoreCandidate') {
    expect(value, `${alias} returns a usable authenticated candidate`).not.toBeNull()
    expect(value).not.toHaveProperty('renewalRequired')
    if (expected.epoch !== undefined) expect(value).toMatchObject({ epoch: expected.epoch })
    if (expected.identity !== undefined)
      expect(value).toMatchObject({ candidateIdentity: expected.identity })
    expect(
      (value as { serialize(): Uint8Array }).serialize(),
      `${alias} returns restorable bytes`,
    ).toBeInstanceOf(Uint8Array)
  } else if (alias === 'recoveryRequest') {
    expect(value, 'recovery request returns genuine opaque reference bytes').toMatchObject({
      request: expect.any(Uint8Array),
      requestKey: expect.any(Uint8Array),
    })
    expect(observed, 'recovery request signature authenticates requester and group').toMatchObject(
      expected,
    )
  } else if (alias === 'recoverySign') {
    expect(observed, 'recovery confirmation signature verifies its exact binding').toBe(true)
  } else if (alias === 'sealLedger') {
    expect(observed, 'sealed ledger authenticates exact source contents').toEqual(expected.ledger)
  } else if (alias === 'sealGroupInfo') {
    expect(observed, 'sealed capture authenticates the installed source identity').toEqual(expected)
  } else if (alias === 'sealLegacyGroupInfo') {
    expect(observed, 'sealed legacy info builds an authenticated recovery candidate').toMatchObject(
      expected,
    )
  } else if (alias === 'sealVerdict') {
    expect(observed, 'sealed verdict opens with authenticated signer and exact binding').toEqual(
      expected,
    )
  } else if (alias === 'sealRosterAbsence') {
    expect(observed, 'sealed absence authenticates request requester and responder').toMatchObject(
      expected,
    )
  } else if (alias === 'tunnelEncrypt') {
    expect(
      observed,
      'tunnel ciphertext authenticates sender and exact frame contents',
    ).toMatchObject(expected)
  } else if (alias === 'recoveryExport') {
    expect(value, 'recovery export returns rendezvous secret bytes').toBeInstanceOf(Uint8Array)
    expect(value, 'recovery export matches the independently derived rendezvous secret').toEqual(
      expected.secret,
    )
  } else if (alias === 'confirmationKey') {
    expect(value, 'confirmation key matches the independently derived bound key').toEqual(expected)
  } else if (alias === 'roster') {
    expect(
      (value as Array<{ did: string; leafIndex: number }>)
        .map(({ did, leafIndex }) => ({ did, leafIndex }))
        .sort((a, b) => a.did.localeCompare(b.did)),
      'roster returns exactly the authenticated installed members',
    ).toEqual(
      (expected.roster as Array<{ did: string; leafIndex: number }>)
        .slice()
        .sort((a, b) => a.did.localeCompare(b.did)),
    )
  } else if (alias === 'openVerdict') {
    expect(
      value,
      'opened verdict authenticates the expected signer and confirmed binding',
    ).toMatchObject(expected)
  } else if (alias === 'rosterAbsence') {
    expect(value, 'roster absence authenticates the expected request and identities').toMatchObject(
      expected,
    )
  } else if (alias === 'inspectCapture') {
    expect(value, 'capture inspection authenticates the exact responder epoch identity').toEqual(
      expected,
    )
  } else if (alias === 'verifyRequest') {
    expect(
      value,
      'public request verification authenticates exact requester and request',
    ).toMatchObject(expected)
  } else if (alias === 'verifyConfirmation' || alias === 'verifyGroupInfo') {
    expect(value, `${alias} returns a successful verification`).toBe(true)
  } else if (alias === 'recoverySource') {
    expect(value, 'recovery source retains the exact installed public identity').toMatchObject(
      expected,
    )
  } else if (alias === 'recoveryConstruction') {
    expect(value, 'managed recovery construction returns the ordinary bound port').toMatchObject({
      createRecoveryRequest: expect.any(Function),
      capturedRecovery: { applyRecovery: expect.any(Function) },
    })
  } else if (
    [
      'manualRunner',
      'seed',
      'switch',
      'switchReplay',
      'seedAbsent',
      'manualTarget',
      'resolveSwitch',
      'reconcile',
    ].includes(alias)
  ) {
    expect(value, `${alias} returns the expected successful ordinary outcome`).toMatchObject(
      expected,
    )
    if (alias === 'manualRunner')
      expect(observed, 'manual runner durably completes its same-key move').toMatchObject({
        stage: 'completed',
        destination: expected,
      })
  } else if (alias === 'adopt') {
    expect(value, 'ordinary adoption installs its accepted candidate').toBe('installed')
    expect(observed, 'ordinary adoption persists the new installed epoch').toMatchObject(expected)
  } else if (alias === 'publicationSnapshot') {
    expect(value, 'publication snapshot retains exact authenticated source binding').toMatchObject(
      expected,
    )
  } else if (alias === 'maintenance') {
    expect(value, 'maintenance leaves a usable source sender').toMatchObject({
      sealed: { epoch: expected.epoch, ciphertext: expect.any(Uint8Array) },
    })
    expect(observed, 'maintenance sender authenticates exact plaintext and author').toMatchObject({
      payload: expected.payload,
      senderDID: expected.senderDID,
    })
  } else if (alias === 'rotation') {
    expect(value, 'rotation enqueues an actual usable rotation request').toEqual([
      expect.objectContaining({
        kind: 'rotation',
        revokes: false,
        id: expect.stringContaining('rotation/'),
        body: expect.any(Uint8Array),
      }),
    ])
    expect(observed, 'rotation request binds exact installed source identity').toEqual([
      expected.identity,
    ])
  } else if (alias === 'safetyRecover') {
    expect(value, 'safety recovery returns the exact lawful destination').toEqual(expected)
  } else if (alias === 'successor') {
    expect(value, 'retirement returns the exact admitted successor').toEqual(expected)
  } else if (alias === 'bootstrapLedger') {
    expect(value, 'bootstrap completes its idempotent void contract').toBeUndefined()
    expect(observed, 'bootstrap retains the exact authenticated ledger').toEqual(expected.ledger)
  } else if (alias === 'prepareBuild') {
    expect(value, 'build preparation returns saved success').toMatchObject({ kind: 'saved' })
    expect(observed, 'build preparation durably saves its actual operation').toMatchObject(expected)
  } else if (alias === 'revoke') {
    expect(observed, 'revocation build carries the authenticated source author').toMatchObject(
      expected,
    )
  } else if (alias === 'createInvite') {
    expect(value, 'invitation binds the exact recipient inviter and group').toMatchObject(expected)
    const invite = expected.invite as { groupID: string; recipientDID: string; inviterID: string }
    expect(observed, 'invitation contains a verified recipient membership grant').toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          issuer: invite.inviterID,
          entry: expect.objectContaining({
            groupID: invite.groupID,
            subject: invite.recipientDID,
            value: 'member',
          }),
        }),
      ]),
    )
  } else if (['start', 'delete', 'dispose', 'finishRecoveryContinuation'].includes(alias)) {
    expect(value, `${alias} completes its void lifecycle contract`).toBeUndefined()
  } else if (alias === 'safetyAck') {
    expect(value, 'safety acknowledgement returns persisted event data').toBeInstanceOf(Array)
    expect(
      (value as Array<{ id: string }>).some((event) => event.id === expected.eventID),
      'safety acknowledgement removes its actual event',
    ).toBe(false)
  } else if (alias === 'status') {
    expect(value, 'outbox status returns actual event data').toBeInstanceOf(Array)
    for (const id of expected.ids as Array<string>)
      expect(value).toEqual(expect.arrayContaining([expect.objectContaining({ id })]))
  } else if (['peerStart', 'peerReplay', 'confirmedCallback'].includes(alias)) {
    expect(value, `${alias} returns a successful running or completed-source status`).toMatchObject(
      { kind: expect.stringMatching(/^(running|source-revoked)$/) },
    )
  } else if (alias === 'rawAccessHelpers') {
    expect(value, 'unmanaged access returns the exact host-authority export').toEqual(
      expected.secret,
    )
  } else if (alias === 'rawHostHelpers') {
    expect(
      observed,
      'unmanaged host ciphertext authenticates its exact plaintext and sender',
    ).toMatchObject(expected)
  } else if (alias === 'rawRecoveryHelpers') {
    expect(observed, 'unmanaged recovery request authenticates its host requester').toMatchObject(
      expected,
    )
  } else if (alias === 'publish' || alias === 'retained-wire') {
    expect(value, 'wire publication returns an actual accepted position').toMatchObject({
      sequenceID: expect.any(String),
    })
  } else if (alias === 'fetch') {
    expect(value, 'wire fetch returns the ordinary fetched message list').toMatchObject({
      messages: expect.any(Array),
    })
  } else if (alias === 'checkpointInspect') {
    expect(value, 'checkpoint inspection includes the actual installed fact').toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'fact', id: expected.factID })]),
    )
  } else if (alias === 'checkpointCoverage') {
    expect(value, 'checkpoint coverage retains the actual installed epoch').toMatchObject({
      groupID: expected.groupID,
      retained: expect.arrayContaining([
        expect.objectContaining({
          key: expected.key,
          from: expected.epoch,
          through: expected.epoch,
        }),
      ]),
    })
  } else if (alias === 'checkpointIntake') {
    expect(value, 'agreement intake completes its idempotent void contract').toBeUndefined()
    expect(observed, 'agreement intake uses a valid authenticated checkpoint').toMatchObject(
      expected,
    )
  } else if (
    alias === 'readRecoveryRecord' ||
    alias === 'loadRecoveryContinuation' ||
    alias === 'safetyStatus'
  ) {
    expect(value, `${alias} returns the expected actual persisted data`).toMatchObject(expected)
  } else if (alias === 'forkAuthorise') {
    expect(value, 'fork authorisation binds the actual source and notice').toMatchObject({
      ...expected,
      attemptID: expect.any(String),
      evidence: expect.any(Uint8Array),
    })
  } else if (alias === 'branchAbandonment') {
    expect(value, 'branch abandonment reports the actual source and notice').toMatchObject(expected)
  } else if (alias === 'lazyRotation') {
    expect(value, 'lazy rotation returns its actual installed epoch identity').toMatchObject({
      ...expected,
      authenticator: expect.any(Uint8Array),
    })
  } else if (alias === 'retained-exporter' || alias === 'retained-callback') {
    expect(value, `${alias} returns the exact reference epoch secret`).toEqual(expected)
  } else if (alias === 'prepareRecovery') {
    expect(value, 'recovery preparation succeeds').toBe('ready')
  } else if (alias === 'publication') {
    expect(value, 'publication prepares an actual frame for the accepted entry').toMatchObject({
      entry: { seq: expected.seq },
      payload: expect.any(Uint8Array),
      snapshot: { identity: { epoch: expected.epoch } },
    })
    expect(
      (value as { payload: Uint8Array }).payload.length,
      'publication payload is nonempty',
    ).toBeGreaterThan(0)
    expect(
      observed,
      'publication frame authenticates exact entry contents and author',
    ).toMatchObject({ payload: expected.payload, senderDID: expected.senderDID })
  } else if (alias === 'notMemberHandler') {
    expect(value, 'absence handler completes its void contract').toBeUndefined()
    expect(observed, 'absence handler persists the actual authenticated condition').toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'condition',
          active: true,
          event: expect.objectContaining({ kind: expected.condition }),
        }),
      ]),
    )
  } else if (
    alias === 'validationHeader' ||
    alias === 'readCommitHeader' ||
    alias === 'validationFrame'
  ) {
    const { epoch, external, ...authenticated } = expected
    const header = alias === 'validationFrame' ? (value as { header: unknown }).header : value
    expect(header, `${alias} authenticates the expected commit author`).toMatchObject(authenticated)
    expect((header as { epoch: number }).epoch, `${alias} retains the cleartext epoch hint`).toBe(
      epoch,
    )
    expect(
      (header as { external?: boolean }).external ?? false,
      `${alias} identifies member commit structure`,
    ).toBe(external)
  } else if (alias === 'receive') {
    expect(value, 'receive returns one successful authenticated plaintext').toHaveLength(1)
    expect(
      (value as Array<unknown>)[0],
      'receive authenticates sender and exact decrypted contents',
    ).toMatchObject({ kind: 'opened', ...expected })
  } else if (alias === 'unwrap') {
    expect(value, 'unwrap authenticates sender and exact decrypted contents').toMatchObject(
      expected,
    )
  } else if (['openBatch', 'unwrapBatch', 'streamingOpen'].includes(alias)) {
    const results =
      alias === 'streamingOpen'
        ? (value as { results: Array<unknown> }).results
        : (value as Array<unknown>)
    expect(results, `${alias} returns one successful durable open`).toHaveLength(1)
    expect(
      results[0],
      `${alias} authenticates sender frame and exact decrypted contents`,
    ).toMatchObject({ kind: 'opened', record: expected })
  }
}

export function testSourceAuthorityConformance<THandle>(params: {
  name: string
  createFixture(options: {
    groupID: string
    ownershipContext: boolean
  }): Promise<ConformanceSourceAuthorityFixture<THandle>>
}): void {
  describe(`${params.name}: primitive source authority`, () => {
    for (const ownershipContext of [false, true]) {
      describe(`ownershipContext=${ownershipContext}`, () => {
        const fixture = () =>
          params.createFixture({ groupID: crypto.randomUUID(), ownershipContext })

        test.each([
          'tunnelEncrypt',
          'tunnelDecrypt',
          'tunnelPublish',
          'readEpoch',
          'roster',
          'ledger',
          'sealGroupInfo',
          'sealLegacyGroupInfo',
          'legacyBuild',
          'legacyRestore',
          'sealVerdict',
          'confirmationKey',
          'sealLedger',
          'openLedger',
          'bootstrapLedger',
          'validationHeader',
          'validationVerifyOwn',
          'validationFrame',
          'validateRecoveryCommit',
          'readCommitHeader',
          'processCommit',
          'createInvite',
          'prepareBuild',
          'controlAdopt',
          'rotation',
          'lazyRotation',
          'revoke',
          'forkAuthorise',
          'forkCheck',
          'forkSettle',
          'branchAbandonment',
          'sealRosterAbsence',
          'notMemberHandler',
          'safetyRecover',
          'successor',
        ])(
          '%s remaining route has an ordinary primitive control and closed refusal',
          async (alias) => {
            const f = await fixture()
            try {
              await f.authority.prepareAlias(alias)
              f.witness.resetCounts()
              await f.witness.invoke(alias)
              assertPositiveOutcome(f, alias)
              if (alias === 'readEpoch')
                expect(resultOf(f), 'actual source epoch').toBe(f.authority.expectedEpoch())
              if (alias === 'ledger')
                expect(resultOf(f), 'actual source ledger').toEqual(f.authority.expectedLedger())
              if (alias === 'roster') {
                expect(resultOf(f), 'actual source roster').toBeInstanceOf(Array)
                expect((resultOf(f) as Array<unknown>).length).toBeGreaterThan(0)
              }
              if (alias === 'processCommit')
                expect(resultOf(f), 'ordinary commit applies and advances').toMatchObject({
                  applied: true,
                  advanced: true,
                })
              if (alias === 'tunnelPublish')
                expect(resultOf(f), 'actual encrypted frame is accepted').toMatchObject({
                  sequenceID: expect.any(String),
                })
              if (alias === 'confirmationKey') {
                const value = resultOf(f) as { key: Uint8Array; epoch: number }
                expect(value.epoch).toBe(f.authority.expectedEpoch())
                expect(value.key, 'actual confirmation key bytes').toBeInstanceOf(Uint8Array)
                expect(value.key.length).toBeGreaterThan(0)
              }
              if (alias === 'forkSettle')
                expect(resultOf(f), 'fork capture settles its genuine empty head').toEqual({
                  kind: 'head-only',
                  head: null,
                })
              if (alias === 'bootstrapLedger')
                expect(resultOf(f), `${alias} completes its void contract`).toBeUndefined()
              if (alias === 'revoke')
                expect(resultOf(f), 'authenticated revocation produces a build').toMatchObject({
                  id: expect.any(String),
                  built: { commit: expect.any(Uint8Array) },
                })
              if (alias === 'lazyRotation') expect(resultOf(f)).toMatchObject({ epoch: 1 })
              if (alias === 'rotation')
                expect((resultOf(f) as Array<unknown>).length).toBeGreaterThan(0)
              if (alias === 'safetyRecover')
                expect(resultOf(f)).toMatchObject({
                  targetResolutions: 1,
                  target: expect.anything(),
                })
              if (alias === 'successor')
                expect(resultOf(f)).toMatchObject({
                  groupID: expect.any(String),
                  incarnation: 1,
                })
              if (alias === 'validationFrame')
                expect(
                  resultOf(f),
                  'actual frame authenticates and advances own commit',
                ).toMatchObject({ kind: 'valid', own: true, advanced: true, removed: false })
              if (alias === 'openLedger')
                expect(resultOf(f), 'opened ledger matches authenticated source contents').toEqual(
                  f.authority.expectedLedger(),
                )
              if (alias === 'validateRecoveryCommit')
                expect(
                  resultOf(f),
                  'external recovery commit passes authenticated dry run',
                ).toMatchObject({ epoch: f.authority.expectedEpoch(), valid: true })
              if (alias === 'legacyBuild' || alias === 'legacyRestore') {
                const pending = resultOf(f) as {
                  epoch: number
                  candidateIdentity: { epoch: number }
                  commit: Uint8Array
                  serialize(): Uint8Array
                }
                expect(pending, 'legacy recovery returns usable candidate').not.toBeNull()
                expect(pending, 'legacy recovery is not renewal refusal').not.toHaveProperty(
                  'renewalRequired',
                )
                expect(pending.epoch, 'legacy candidate advances epoch').toBe(
                  f.authority.expectedCandidateEpoch(),
                )
                expect(pending.candidateIdentity.epoch).toBe(pending.epoch)
                expect(pending.commit).toBeInstanceOf(Uint8Array)
                expect(pending.commit.length).toBeGreaterThan(0)
                expect(
                  pending.serialize(),
                  'legacy candidate serializes restorable bytes',
                ).toBeInstanceOf(Uint8Array)
                expect(pending.serialize().length).toBeGreaterThan(0)
              }

              if (
                [
                  'sealGroupInfo',
                  'sealLegacyGroupInfo',
                  'sealVerdict',
                  'sealLedger',
                  'tunnelEncrypt',
                  'tunnelDecrypt',
                  'sealRosterAbsence',
                ].includes(alias)
              ) {
                expect(resultOf(f), `${alias} returns actual bytes`).toBeInstanceOf(Uint8Array)
                expect((resultOf(f) as Uint8Array).length).toBeGreaterThan(0)
              }
              if (alias === 'createInvite')
                expect(resultOf(f), 'managed inviter returns an actual invitation').toMatchObject({
                  invite: {
                    groupID: f.authority.groupID(),
                    recipientDID: expect.any(String),
                    inviterID: expect.any(String),
                    ledgerEntries: expect.any(Array),
                  },
                })
              if (alias === 'notMemberHandler')
                expect(resultOf(f), 'ordinary not-member handler completes').toBeUndefined()
              if (alias === 'prepareBuild')
                expect(resultOf(f), 'ordinary builder saves a usable build').toMatchObject({
                  kind: 'saved',
                })
              if (alias === 'controlAdopt') {
                const value = resultOf(f) as {
                  result: string
                  epochBefore: number
                  epochAfter: number
                }
                expect(value.result, 'actual delivered control occurrence installs').toBe(
                  'installed',
                )
                expect(value.epochAfter, 'adoption changes applied metadata').toBe(
                  value.epochBefore + 1,
                )
              }
              if (alias === 'lazyRotation')
                expect(
                  f.witness.counts().publish,
                  'lazy producer publishes its actual rotation',
                ).toBeGreaterThan(0)
              if (alias === 'forkAuthorise' || alias === 'branchAbandonment')
                expect(
                  resultOf(f),
                  'genuine proof produces the expected authority or abandonment',
                ).toBeTruthy()
              if (alias === 'forkCheck' || alias === 'validationVerifyOwn')
                expect(resultOf(f), 'genuine captured proof or own build verifies').toBe(true)
              expect(
                Object.values(entryCounts(f)).reduce((sum, value) => sum + value, 0),
                `${alias} ordinary primitive entry`,
              ).toBeGreaterThan(0)
              const liveResult = resultOf(f)
              await f.authority.cancel()
              f.witness.resetCounts()
              const closed = await f.witness.invoke(alias).catch((error: unknown) => error)
              zero(f.witness.counts())
              if (['successor', 'rotation'].includes(alias))
                expect(
                  resultOf(f),
                  `${alias} completion/shutdown grants no new source work`,
                ).toEqual(liveResult)
              else expect(closed, `${alias} refuses closed source`).toBeInstanceOf(Error)
              zero(f.witness.counts())
            } finally {
              await f.close()
            }
          },
        )

        test('recovery validation rejects a damaged authenticated external commit', async () => {
          const f = await fixture()
          try {
            await f.authority.prepareAlias('validateRecoveryCommitDamaged')
            f.witness.resetCounts()
            await f.witness.invoke('validateRecoveryCommit')
            expect(
              resultOf(f),
              'damaged external commit supplies no valid proof or refusal authority',
            ).toEqual({ epoch: f.authority.expectedEpoch() })
            expect(
              Object.values(entryCounts(f)).reduce((sum, value) => sum + value, 0),
              'damaged input reaches actual validation',
            ).toBeGreaterThan(0)
          } finally {
            await f.close()
          }
        })

        test.each(['drainOpened', 'finalise'])(
          '%s completes real saved work independently of terminal source admission',
          async (alias) => {
            const f = await fixture()
            try {
              await f.authority.prepareAlias(alias)
              await f.witness.remove()
              f.witness.resetCounts()
              const result = await f.witness.invoke(alias).catch((error: unknown) => error)
              if (alias === 'finalise') expect(result).toMatchObject({ name: 'PeerRemovedError' })
              else {
                expect(result).not.toBeInstanceOf(Error)
                expect(await f.authority.pending()).toBe(0)
                expect(await f.authority.completionEffect()).toBe(true)
              }
              zero(f.witness.counts())
            } finally {
              await f.close()
            }
          },
        )

        test('manual safety recovery closes before resolving another target', async () => {
          const f = await fixture()
          let pending: Promise<unknown> | undefined
          try {
            await f.authority.prepareAlias('safetyRecover')
            await f.witness.invoke('safetyRecover')
            const calls = (resultOf(f) as { targetResolutions: number }).targetResolutions
            expect(calls, 'live ordinary target resolution').toBe(1)
            await f.authority.cancel()
            f.witness.resetCounts()
            pending = f.witness.invoke('safetyRecover').catch((error: unknown) => error)
            await f.witness.flushReady()
            expect(
              (resultOf(f) as { targetResolutions: number }).targetResolutions,
              'closed manual recovery must not resolve another target',
            ).toBe(calls)
            zero(f.witness.counts())
          } finally {
            await f.close()
            await pending
          }
        })

        test('device cleanup releases D during the adapter and stops without source authority', async () => {
          const f = await fixture()
          const pause = f.witness.pauseNext('publish')
          let active: Promise<void> | undefined
          let stopping: Promise<void> | undefined
          try {
            await f.authority.prepareAlias('cleanup')
            active = f.witness.invoke('cleanup')
            await pause.entered
            const before = (await f.authority.deviceRead()) as { revision: number }
            await f.witness.invoke('provisionPackage')
            const after = (await f.authority.deviceRead()) as { revision: number }
            expect(
              after.revision,
              'ordinary provisioning advances while cleanup adapter is paused',
            ).toBeGreaterThan(before.revision)
            stopping = f.authority.cancel()
            pause.release()
            await active
            await stopping
            f.witness.resetCounts()
            await f.witness.invoke('cleanup')
            zero(f.witness.counts())
          } finally {
            pause.release()
            await active
            await stopping
            await f.close()
          }
          const terminal = await fixture()
          try {
            await terminal.authority.prepareAlias('cleanup')
            await terminal.witness.remove()
            terminal.witness.resetCounts()
            await terminal.witness.invoke('cleanup')
            expect(
              terminal.witness.counts().publish,
              'group terminal does not retire device cleanup',
            ).toBeGreaterThan(0)
            expect(terminal.witness.counts()['private-restore']).toBe(0)
          } finally {
            await terminal.close()
          }
        })

        test('revocation double authenticates the same damaged controller proof as real MLS', async () => {
          const f = await fixture()
          try {
            await f.authority.prepareAlias('revokeInvalid')
            f.witness.resetCounts()
            await expect(
              f.witness.invoke('revoke'),
              'damaged signed proof cannot build a revocation',
            ).rejects.toThrow()
            expect(
              Object.values(f.witness.counts()).reduce((a, b) => a + b, 0),
              'damaged proof reaches the actual validator',
            ).toBeGreaterThan(0)
          } finally {
            await f.close()
          }
        })

        test.each([
          'verifyRequest',
          'verifyConfirmation',
          'verifyGroupInfo',
          'releaseRecoveryRequest',
          'readRecoveryRecord',
          'loadRecoveryContinuation',
          'finishRecoveryContinuation',
          'safetyStatus',
          'safetyAck',
          'start',
          'drainOpened',
          'finalise',
          'delete',
          'dispose',
          'cleanup',
          'declare',
          'quarantine',
          'retiredWelcome',
          'rawHostHelpers',
          'rawRecoveryHelpers',
          'rawAccessHelpers',
          'recoverySource',
        ])('%s explicit public storage or host authority control', async (alias) => {
          const f = await fixture()
          try {
            await f.authority.prepareAlias(alias)
            await f.witness.invoke(alias)
            assertPositiveOutcome(f, alias)
            if (
              ![
                'start',
                'drainOpened',
                'finalise',
                'delete',
                'dispose',
                'finishRecoveryContinuation',
                'safetyAck',
              ].includes(alias)
            )
              expect(resultOf(f), `${alias} actual ordinary result`).not.toBeUndefined()
            if (alias === 'cleanup')
              expect(
                (resultOf(f) as { adapterCalls: number }).adapterCalls,
                'cleanup enters the actual registered adapter',
              ).toBeGreaterThan(0)
            if (alias === 'retiredWelcome') {
              expect((resultOf(f) as { delivered: Array<string> }).delivered).toHaveLength(1)
              expect(f.witness.counts().publish).toBeGreaterThan(0)
            }
            if (['verifyRequest', 'verifyConfirmation', 'verifyGroupInfo'].includes(alias)) {
              expect(resultOf(f), 'valid independently prepared public proof').toBeTruthy()
              await f.witness.remove()
              f.witness.resetCounts()
              await f.witness.invoke(alias)
              assertPositiveOutcome(f, alias)
              expect(resultOf(f), 'public proof remains valid after terminal').toBeTruthy()
              zero(f.witness.counts())
            }
            if (alias === 'releaseRecoveryRequest') {
              const assertReleased = () => {
                const result = resultOf(f) as {
                  before: Array<number>
                  after: Array<number>
                }
                expect(
                  result.before.some((value) => value !== 0),
                  'real opaque reference',
                ).toBe(true)
                expect(
                  result.after.every((value) => value === 0),
                  'release clears caller reference',
                ).toBe(true)
              }
              assertReleased()
              await f.witness.remove()
              f.witness.resetCounts()
              await f.witness.invoke(alias)
              assertPositiveOutcome(f, alias)
              assertReleased()
              zero(f.witness.counts())
            }
            if (['rawHostHelpers', 'rawRecoveryHelpers', 'rawAccessHelpers'].includes(alias)) {
              expect(
                Object.values(f.witness.counts()).reduce((a, b) => a + b, 0),
                'actual raw host crypto control',
              ).toBeGreaterThan(0)
              await f.witness.remove()
              f.witness.resetCounts()
              await f.witness.invoke(alias)
              assertPositiveOutcome(f, alias)
              expect(
                Object.values(f.witness.counts()).reduce((a, b) => a + b, 0),
                'independently retained host authority survives managed terminal',
              ).toBeGreaterThan(0)
              f.witness.resetCounts()
              await expect(f.witness.invoke('seal')).rejects.toThrow()
              zero(f.witness.counts())
            }
            if (alias === 'finalise')
              expect(resultOf(f)).toEqual(
                expect.arrayContaining([expect.objectContaining({ kind: 'published' })]),
              )
            if (alias === 'drainOpened') expect(resultOf(f)).toEqual([])
            if (
              [
                'readRecoveryRecord',
                'loadRecoveryContinuation',
                'finishRecoveryContinuation',
                'safetyAck',
              ].includes(alias)
            ) {
              await f.authority.cancel()
              f.witness.resetCounts()
              await f.witness.invoke(alias)
              assertPositiveOutcome(f, alias)
              zero(f.witness.counts())
            }
            if (
              ['start', 'drainOpened', 'finalise', 'safetyStatus', 'recoverySource'].includes(alias)
            ) {
              await f.witness.remove()
              f.witness.resetCounts()
              const result = await f.witness.invoke(alias).catch((error: unknown) => error)
              expect(
                result,
                'completed storage work remains a source-free no-op',
              ).not.toBeInstanceOf(Error)
              zero(f.witness.counts())
            }
            if (alias === 'quarantine') {
              expect(resultOf(f)).toMatchObject({
                lifetime: { restorePending: true },
                events: expect.arrayContaining([
                  expect.objectContaining({ kind: 'failed', reason: 'database-restored' }),
                ]),
              })
              const before = resultOf(f)
              f.witness.resetCounts()
              await f.witness.invoke(alias)
              assertPositiveOutcome(f, alias)
              expect(resultOf(f)).toEqual(before)
              zero(f.witness.counts())
            }
            if (['delete', 'dispose', 'declare', 'quarantine'].includes(alias)) {
              f.witness.resetCounts()
              await expect(f.witness.invoke('seal')).rejects.toThrow()
              zero(f.witness.counts())
            }
          } finally {
            await f.close()
          }
        })

        test.each([
          'manualRunner',
          'manualTarget',
          'peerStart',
          'peerReplay',
          'confirmedCallback',
          'switchReplay',
          'resolveSwitch',
          'reconcile',
          'seedAbsent',
          'accounting',
          'seed',
          'switch',
          'access',
          'adopt',
          'streamingOpen',
          'publication',
          'publicationSnapshot',
          'maintenance',
          'handoff',
          'prepareRecovery',
          'recoveryConstruction',
          'recoverySign',
          'recoveryExport',
          'inspectCapture',
          'rosterAbsence',
          'openVerdict',
          'bindingRenewal',
          'buildCandidate',
          'restoreCandidate',
          'candidateMark',
          'candidateJudge',
          'candidateKey',
          'candidateSerialize',
          'candidateAccept',
        ])(
          '%s ordinary adapter calibrates primitive initiation and closure refusal',
          async (alias) => {
            const f = await fixture()
            try {
              await f.authority.prepareAlias(alias)
              f.witness.resetCounts()
              await f.witness.invoke(alias)
              assertPositiveOutcome(f, alias)
              if (alias === 'maintenance')
                expect(
                  (resultOf(f) as { workerPrimitives: number }).workerPrimitives,
                  'released ordinary maintenance worker initiates an actual primitive',
                ).toBeGreaterThan(0)
              if (alias === 'bindingRenewal')
                expect(
                  resultOf(f),
                  'marked genuine controller binding reaches the released renewal callback',
                ).toEqual({ renewalRequired: true })
              if (alias === 'inspectCapture')
                expect(resultOf(f), 'valid standard-group capture must authenticate').not.toBeNull()
              if (
                [
                  'publicationSnapshot',
                  'recoveryConstruction',
                  'candidateSerialize',
                  'candidateMark',
                  'resolveSwitch',
                  'switchReplay',
                ].includes(alias)
              ) {
                expect(resultOf(f), `${alias} returns live bound data`).not.toBeNull()
                zero(entryCounts(f))
              } else
                expect(
                  Object.values(entryCounts(f)).reduce((sum, value) => sum + value, 0),
                  `${alias} live ordinary adapter initiates an actual primitive`,
                ).toBeGreaterThan(0)
              await f.authority.cancel()
              f.witness.resetCounts()
              const result = await f.witness.invoke(alias).catch((error: unknown) => error)
              zero(f.witness.counts())
              if (alias === 'publicationSnapshot')
                expect(resultOf(f), 'closed publication snapshot refuses with null').toBeNull()
              else if (alias === 'manualTarget')
                expect(
                  resultOf(f),
                  'target resolution retains data-only access without source initiation',
                ).toHaveProperty('id')
              else if (alias === 'manualRunner')
                expect(
                  resultOf(f),
                  'completed manual replay returns the installed key without source work',
                ).toHaveProperty('incarnation')
              else if (alias === 'confirmedCallback')
                expect(
                  resultOf(f),
                  'old confirmed callback cannot restart the adopted peer',
                ).toMatchObject({ kind: expect.stringMatching(/^(running|source-revoked)$/) })
              else
                expect(result, `${alias} refuses closed registry authority`).toBeInstanceOf(Error)
            } finally {
              await f.close()
            }
          },
        )

        test.each([
          'checkpointFact',
          'checkpointCoverage',
          'checkpointExport',
          'checkpointEvents',
          'checkpointRefresh',
        ])('%s has public/storage controls after terminal', async (alias) => {
          const f = await fixture()
          try {
            await f.authority.prepareAlias(alias)
            await f.witness.invoke(alias)
            assertPositiveOutcome(f, alias)
            await f.witness.remove()
            f.witness.resetCounts()
            await f.witness.invoke(alias)
            assertPositiveOutcome(f, alias)
            zero(f.witness.counts())
          } finally {
            await f.close()
          }
        })

        test('checkpointRetry drives the actual fork-event timer without source work', async () => {
          const f = await fixture()
          try {
            await f.authority.prepareAlias('checkpointRetry')
            f.witness.resetCounts()
            await f.witness.invoke('checkpointRetry')
            expect(
              resultOf(f),
              'ordinary fork refresh schedules and emits through its real timer',
            ).toMatchObject({ scheduled: expect.any(Number), emitted: expect.any(Number) })
            const result = resultOf(f) as { scheduled: number; emitted: number }
            expect(result.scheduled, 'actual timer scheduled').toBeGreaterThan(0)
            expect(result.emitted, 'actual fork callback emitted').toBeGreaterThan(0)
            zero(f.witness.counts())
            await f.authority.cancel()
            f.witness.resetCounts()
            await expect(f.witness.invoke('checkpointRetry')).rejects.toThrow()
            zero(f.witness.counts())
          } finally {
            await f.close()
          }
        })

        test.each([
          ['cachedRead', 'private-restore'],
          ['cachedControl', 'private-restore'],
          ['seal', 'seal'],
          ['wrap', 'seal'],
          ['receive', 'open'],
          ['unwrap', 'open'],
          ['openBatch', 'open'],
          ['unwrapBatch', 'open'],
          ['sealEntries', 'export'],
          ['openEntries', 'export'],
          ['exportSecret', 'export'],
          ['checkpointSign', 'sign'],
          ['recoveryRequest', 'sign'],
          ['fetch', 'fetch'],
          ['publish', 'publish'],
        ] as const)(
          '%s has same-adapter primitive calibration and terminal refusal',
          async (alias, boundary) => {
            const f = await fixture()
            try {
              f.witness.resetCounts()
              await f.witness.invoke(alias)
              assertPositiveOutcome(f, alias)
              expect(
                entryCounts(f)[boundary],
                `${alias} initiates the actual ${boundary} primitive`,
              ).toBeGreaterThan(0)
              await f.witness.remove()
              f.witness.resetCounts()
              await expect(
                f.witness.invoke(alias),
                `${alias} refuses after authenticated terminal`,
              ).rejects.toThrow()
              zero(f.witness.counts())
            } finally {
              await f.close()
            }
          },
        )

        test.each([
          'checkpointCompare',
          'checkpointIntake',
          'checkpointInspect',
          'checkpointAck',
          'status',
          'ack',
        ])('%s remains storage or public-only after terminal', async (alias) => {
          const f = await fixture()
          try {
            if (['checkpointAck', 'ack'].includes(alias)) {
              await f.authority.prepareAlias(alias)
              const kind = alias === 'ack' ? 'outbox' : 'checkpoint'
              const before = (await f.authority.acknowledgementState(kind)) as {
                targets: Array<{ id: string; revision?: number }>
                events: Array<{ id?: string; notice?: { id: string } }>
              }
              expect(
                before.targets.length,
                'acknowledgement has genuine persisted targets',
              ).toBeGreaterThan(0)
              expect(
                before.events.length,
                'genuine targets have unacknowledged events',
              ).toBeGreaterThan(0)
              await f.witness.remove()
              f.witness.resetCounts()
              await f.witness.invoke(alias)
              assertPositiveOutcome(f, alias)
              const after = (await f.authority.acknowledgementState(kind)) as {
                events: Array<{ id?: string; notice?: { id: string } }>
                notices: Array<{ id: string; acknowledgedRevision: number }>
              }
              for (const target of before.targets) {
                expect(
                  after.events.some(
                    (event) => (kind === 'outbox' ? event.id : event.notice?.id) === target.id,
                  ),
                  'persisted acknowledgement removes its actual event',
                ).toBe(false)
                if (kind === 'checkpoint')
                  expect(
                    after.notices.find((notice) => notice.id === target.id)?.acknowledgedRevision,
                    'actual checkpoint revision is durably acknowledged',
                  ).toBe(target.revision)
              }
              zero(f.witness.counts())
            } else {
              await f.witness.invoke(alias)
              assertPositiveOutcome(f, alias)
              await f.witness.remove()
              f.witness.resetCounts()
              await f.witness.invoke(alias)
              assertPositiveOutcome(f, alias)
              zero(f.witness.counts())
            }
          } finally {
            await f.close()
          }
        })

        test('throwing primitive initiation is counted without classifying backend failures', async () => {
          const f = await fixture()
          try {
            await f.witness.invoke('exportSecret')
            assertPositiveOutcome(f, 'exportSecret')
            expect(f.witness.counts().export).toBeGreaterThan(0)
            const error = new Error('Exporter backend unavailable')
            f.authority.failNext('export', error)
            f.witness.resetCounts()
            await expect(f.witness.invoke('exportSecret')).rejects.toBe(error)
            expect(f.witness.counts().export, 'throwing exporter initiation is counted').toBe(1)
          } finally {
            await f.close()
          }
        })

        test('unknown witness aliases reject without primitive initiation', async () => {
          const f = await fixture()
          try {
            await expect(f.witness.invoke('unknown-source-alias')).rejects.toThrow(
              'Unknown source authority alias',
            )
            zero(f.witness.counts())
          } finally {
            await f.close()
          }
        })

        test.each(['seal', 'receive'])(
          'fail-stop revokes suspended memory-command authority (%s)',
          async (operation) => {
            const f = await fixture()
            const w = f.witness
            let pause: ReturnType<typeof w.pauseNext> | undefined
            try {
              await w.invoke(operation)
              assertPositiveOutcome(f, operation)
              expect(
                w.counts()[operation === 'seal' ? 'seal' : 'open'],
                'same-adapter live crypto control',
              ).toBeGreaterThan(0)
              const transactions = f.authority.transactions()
              pause = f.authority.pausePrivate()
              const active = w.invoke(operation).catch((error: unknown) => error)
              await pause.entered
              const progress = f.authority.progress()
              const atPause = w.counts()
              expect(
                f.authority.transactions() - transactions,
                'warm commands open no transaction',
              ).toBe(0)
              const queued = w.invoke(operation).catch((error: unknown) => error)
              await w.failStop()
              const afterConflict = f.authority.transactions()
              await w.flushReady()
              const failure = await active
              expect(failure).toMatchObject({ name: 'GroupStateConflictError' })
              expect(await queued).toBe(failure)
              expect(w.counts()).toEqual(atPause)
              pause.release()
              await w.flushReady()
              expect(w.counts(), 'resumed work initiates no later primitive').toEqual(atPause)
              expect(f.authority.progress(), 'resumed work installs no ratchet progress').toEqual(
                progress,
              )
              expect(f.authority.lease(), 'resumed work retains no revoked sender lease').toBeNull()
              expect(
                f.authority.transactions() - afterConflict,
                'resumed warm commands open no transaction',
              ).toBe(0)
            } finally {
              pause?.release()
              await f.close()
            }
          },
        )

        test('reconstructed adapters calibrate fresh admission', async () => {
          const original = await fixture()
          const reopened = await original.reopen()
          try {
            for (const alias of ['access', 'fetch', 'publish', 'recoveryRequest']) {
              reopened.witness.resetCounts()
              const result = await reopened.witness.invoke(alias).catch((error: unknown) => error)
              expect(
                result,
                `${alias} reconstruction succeeds on nonterminal control`,
              ).not.toBeInstanceOf(Error)
              assertPositiveOutcome(reopened, alias)
              expect(
                Object.values(reopened.witness.counts()).reduce((sum, value) => sum + value, 0),
                `${alias} reconstructed adapter initiates actual primitive`,
              ).toBeGreaterThan(0)
            }
          } finally {
            await reopened.close()
          }
        })

        test('private suspension counts only actual primitive entry', async () => {
          const f = await fixture()
          const pause = f.authority.pausePrivate()
          try {
            f.witness.resetCounts()
            const active = f.witness.invoke('seal')
            await pause.entered
            expect(
              Object.values(entryCounts(f)).reduce((sum, value) => sum + value, 0),
              'ordinary command initiates actual crypto',
            ).toBeGreaterThan(0)
            if (pause.kind === 'settlement')
              expect(f.witness.counts().derive, 'settlement pause is not derivation entry').toBe(0)
            else
              expect(
                f.witness.counts().derive,
                'provider derivation actually entered',
              ).toBeGreaterThan(0)
            pause.release()
            await active
            assertPositiveOutcome(f, 'seal')
          } finally {
            pause.release()
            await f.close()
          }
        })

        test('terminal commit with delayed proof blocks deferred invocation', async () => {
          const f = await fixture()
          const w = f.witness
          let proof: ReturnType<typeof f.authority.holdTerminalProof> | undefined
          let fetchPause: ReturnType<typeof w.pauseNext> | undefined
          let publishPause: ReturnType<typeof w.pauseNext> | undefined
          let closing: Promise<void> | undefined
          try {
            await w.invoke('fetch')
            assertPositiveOutcome(f, 'fetch')
            await w.invoke('publish')
            assertPositiveOutcome(f, 'publish')
            expect(w.counts().fetch, 'live fetch control').toBeGreaterThan(0)
            expect(w.counts().publish, 'live publish control').toBeGreaterThan(0)
            fetchPause = w.pauseNext('fetch')
            publishPause = w.pauseNext('publish')
            const fetch = w.invoke('fetch').catch((error: unknown) => error)
            const publish = w.invoke('publish').catch((error: unknown) => error)
            await Promise.all([fetchPause.entered, publishPause.entered])
            proof = f.authority.holdTerminalProof()
            closing = w.remove()
            await proof.entered
            expect(
              await f.authority.terminalCommitted(),
              'backend terminal commit precedes proof',
            ).toBe(true)
            w.resetCounts()
            fetchPause.release()
            publishPause.release()
            await Promise.all([fetch, publish])
            expect(w.counts().fetch, 'terminal closure fences actual fetch before proof').toBe(0)
            expect(w.counts().publish, 'terminal closure fences actual publish before proof').toBe(
              0,
            )
            zero(w.counts())
            proof.release()
            await closing
            for (const alias of protectedAliases) await w.invoke(alias).catch(() => {})
            zero(w.counts())
            const reopened = await f.reopen()
            try {
              reopened.witness.resetCounts()
              for (const alias of ['access', 'fetch', 'publish', 'recoveryRequest']) {
                const outcome = await reopened.witness
                  .invoke(alias)
                  .catch((error: unknown) => error)
                expect(outcome, `${alias} fresh terminal adapter refuses`).toMatchObject({
                  name: 'PeerRemovedError',
                })
              }
              zero(reopened.witness.counts())
            } finally {
              await reopened.close()
            }
          } finally {
            proof?.release()
            fetchPause?.release()
            publishPause?.release()
            await closing
            await f.close()
          }
        })

        test('callback clone and private-byte containment has positive export control', async () => {
          const f = await fixture()
          try {
            const results = await f.authority.readResults()
            expect(results.callbackCalls, 'managed reads never call capture callbacks').toBe(0)
            const inspect = (value: unknown): void => {
              if (value === null || typeof value !== 'object' || value instanceof Uint8Array) return
              for (const key of [
                'handle',
                'state',
                'credential',
                'privateKey',
                'keySchedule',
                'cipherSuite',
                'clone',
              ])
                expect(key in value, `public result contains ${key}`).toBe(false)
              for (const key of Object.keys(value)) {
                expect(
                  [
                    'handle',
                    'state',
                    'credential',
                    'privateKey',
                    'keySchedule',
                    'cipherSuite',
                    'clone',
                  ],
                  `public result contains ${key}`,
                ).not.toContain(key)
                inspect(Reflect.get(value, key))
              }
            }
            inspect(results.read)
            inspect(results.control)
            inspect(results.diagnostic)
            await f.witness.invoke('exportSecret')
            assertPositiveOutcome(f, 'exportSecret')
            expect(f.witness.counts().export, 'live export control').toBeGreaterThan(0)
            const exported = f.authority.exported()
            expect(exported).toBeInstanceOf(Uint8Array)
            const copy = new Uint8Array(exported)
            await f.witness.remove()
            f.witness.resetCounts()
            await expect(f.witness.invoke('exportSecret')).rejects.toThrow()
            zero(f.witness.counts())
            expect(exported, 'returned epoch bytes remain host-owned').toEqual(copy)
          } finally {
            await f.close()
          }
        })

        test.each(['switch', 'quarantine'])(
          'callback clone and private-byte containment has positive export control (%s exporter)',
          async (closure) => {
            const f = await fixture()
            try {
              const exporter = await f.witness.retain('exporter')
              f.witness.resetCounts()
              await exporter.invoke()
              assertPositiveOutcome(f, 'retained-exporter')
              expect(
                f.witness.counts().export,
                'same retained exporter live control',
              ).toBeGreaterThan(0)
              if (closure === 'switch') await f.witness.switchIncarnation()
              else await f.authority.declare()
              f.witness.resetCounts()
              await expect(
                exporter.invoke(),
                `${closure} exporter refuses original authority`,
              ).rejects.toThrow()
              zero(f.witness.counts())
            } finally {
              await f.close()
            }
          },
        )

        test.each([
          'safetyRecover',
          'controlAdopt',
          'adopt',
          'processCommit',
          'legacyRestore',
          'legacyBuild',
          'sealLegacyGroupInfo',
          'cachedRead',
          'cachedControl',
          'seal',
          'receive',
          'wrap',
          'unwrap',
          'openBatch',
          'streamingOpen',
          'publication',
          'publicationSnapshot',
          'exportSecret',
          'checkpointSign',
          'recoveryRequest',
          'recoverySign',
          'recoveryExport',
          'inspectCapture',
          'openVerdict',
          'buildCandidate',
          'restoreCandidate',
          'candidateKey',
          'candidateSerialize',
          'candidateMark',
          'candidateJudge',
          'validationHeader',
          'validationVerifyOwn',
          'validationFrame',
          'prepareBuild',
          'readCommitHeader',
          'validateRecoveryCommit',
          'readEpoch',
          'roster',
          'ledger',
          'sealLedger',
          'openLedger',
          'bootstrapLedger',
          'sealGroupInfo',
          'sealVerdict',
          'confirmationKey',
          'tunnelEncrypt',
          'tunnelDecrypt',
          'tunnelPublish',
        ])(
          'device quarantine is isolated and precedes every managed route (%s precreated port)',
          async (alias) => {
            const f = await fixture()
            try {
              await f.authority.prepareAlias(alias)
              f.witness.resetCounts()
              await f.witness.invoke(alias)
              assertPositiveOutcome(f, alias)
              if (!['publicationSnapshot', 'candidateSerialize', 'candidateMark'].includes(alias))
                expect(
                  Object.values(f.witness.counts()).reduce((a, b) => a + b, 0),
                  `${alias} same-adapter live control`,
                ).toBeGreaterThan(0)
              await f.authority.declare()
              f.witness.resetCounts()
              const result = await f.witness.invoke(alias).catch((error: unknown) => error)
              if (alias === 'publicationSnapshot') expect(resultOf(f)).toBeNull()
              else
                expect(result, `${alias} cannot use predeclaration authority`).toBeInstanceOf(Error)
              zero(f.witness.counts())
            } finally {
              await f.close()
            }
          },
        )

        test('device quarantine is isolated and precedes every managed route (queued maintenance)', async () => {
          const live = await fixture()
          try {
            await live.authority.prepareAlias('maintenance')
            live.witness.resetCounts()
            await live.witness.invoke('maintenance')
            assertPositiveOutcome(live, 'maintenance')
            expect(Object.values(live.witness.counts()).reduce((a, b) => a + b, 0)).toBeGreaterThan(
              0,
            )
          } finally {
            await live.close()
          }
          const f = await fixture()
          try {
            await f.authority.prepareAlias('maintenance')
            await f.authority.declare()
            f.witness.resetCounts()
            await expect(f.witness.invoke('maintenance')).rejects.toThrow()
            await f.witness.flushReady()
            zero(f.witness.counts())
          } finally {
            await f.close()
          }
        })

        test('saved plaintext completion survives terminal source refusal', async () => {
          const f = await fixture()
          try {
            await f.authority.prepareAlias('ack')
            await f.witness.invoke('openBatch')
            assertPositiveOutcome(f, 'openBatch')
            expect(f.witness.counts().open, 'live durable open control').toBeGreaterThan(0)
            await f.witness.remove()
            f.witness.resetCounts()
            const completed = await f.witness
              .completeSavedPlaintext()
              .catch((error: unknown) => error)
            expect(
              await f.authority.pending(),
              'saved completion drains without source admission',
            ).toBe(0)
            expect(completed).not.toBeInstanceOf(Error)
            expect(await f.authority.completionEffect()).toBe(true)
            await f.witness.invoke('status')
            await f.witness.invoke('ack')
            const acknowledged = (await f.authority.acknowledgementState('outbox')) as {
              targets: Array<{ id: string }>
              events: Array<{ id: string }>
            }
            expect(
              acknowledged.targets.length,
              'saved completion has real acknowledgement targets',
            ).toBeGreaterThan(0)
            expect(
              acknowledged.events.some((event) =>
                acknowledged.targets.some((target) => target.id === event.id),
              ),
              'saved completion acknowledges its actual outbox event',
            ).toBe(false)
            zero(f.witness.counts())
          } finally {
            await f.close()
          }
        })

        test('rollback readmits freshly without reviving retained references', async () => {
          const f = await fixture()
          try {
            const retained = []
            for (const kind of [
              'access',
              'clone',
              'prepared',
              'wire',
              'callback',
              'exporter',
            ] as const) {
              const ref = await f.witness.retain(kind)
              await ref.invoke()
              assertPositiveOutcome(f, `retained-${kind}`)
              retained.push({ kind, ref })
            }
            const fault = f.authority.rollbackNext()
            const closing = f.witness.remove().catch((error: unknown) => error)
            await fault.entered
            fault.release()
            expect(await closing).toBeInstanceOf(Error)
            await f.authority.fresh()
            await f.witness.invoke('seal')
            assertPositiveOutcome(f, 'seal')
            await f.witness.invoke('publish')
            assertPositiveOutcome(f, 'publish')
            expect(f.witness.counts().seal).toBeGreaterThan(0)
            expect(f.witness.counts().publish).toBeGreaterThan(0)
            f.witness.resetCounts()
            for (const { kind, ref } of retained) {
              await expect(ref.invoke(), `retained ${kind} stays revoked`).rejects.toThrow()
            }
            zero(f.witness.counts())
          } finally {
            await f.close()
          }
        })

        test('nested awaits exclude terminal and cancellation revokes continuation', async () => {
          const f = await fixture()
          let pause: ReturnType<typeof f.witness.pauseNext> | undefined
          let terminal: Promise<void> | undefined
          try {
            await f.witness.invoke('seal')
            assertPositiveOutcome(f, 'seal')
            expect(f.witness.counts().seal).toBeGreaterThan(0)
            const transactions = f.authority.transactions()
            pause = f.authority.pausePrivate()
            const active = f.witness.invoke('seal')
            await pause.entered
            let removed = false
            terminal = f.witness.remove().then(() => {
              removed = true
            })
            await f.witness.flushReady()
            expect(removed, 'terminal waits for the entire private operation').toBe(false)
            expect(
              f.authority.transactions() - transactions,
              'warmed command has no transaction',
            ).toBe(0)
            pause.release()
            await active
            await terminal
          } finally {
            pause?.release()
            await terminal
            await f.close()
          }

          const cancelled = await fixture()
          const held = cancelled.authority.pausePrivate()
          try {
            const active = cancelled.witness.invoke('seal').catch((error: unknown) => error)
            await held.entered
            const counts = cancelled.witness.counts()
            const progress = cancelled.authority.progress()
            const disposing = cancelled.authority.cancel()
            await cancelled.witness.flushReady()
            expect(await active).toBeInstanceOf(Error)
            held.release()
            await disposing
            await cancelled.witness.flushReady()
            expect(
              cancelled.witness.counts(),
              'cancelled continuation starts no primitive',
            ).toEqual(counts)
            expect(cancelled.authority.progress()).toEqual(progress)
          } finally {
            held.release()
            await cancelled.close()
          }
        })

        test('preclosure effects may settle but cannot initiate follow-up', async () => {
          const f = await fixture()
          let pause: ReturnType<typeof f.authority.holdTransportSettlement> | undefined
          try {
            const callback = await f.witness.retain('callback')
            const wire = await f.witness.retain('wire')
            await wire.invoke()
            pause = f.authority.holdTransportSettlement()
            await callback.invoke()
            assertPositiveOutcome(f, 'retained-callback')
            const pending = f.witness.invoke('publish')
            await pause.entered
            expect(f.witness.counts().publish, 'actual transport began before closure').toBe(2)
            await f.witness.remove()
            f.witness.resetCounts()
            pause.release()
            await pending
            await expect(
              wire.invoke(),
              'settled transport cannot initiate a follow-up',
            ).rejects.toThrow()
            await expect(callback.invoke()).rejects.toThrow()
            zero(f.witness.counts())
          } finally {
            pause?.release()
            await f.close()
          }
        })

        test('switch and Welcome isolate old references and obligations', async () => {
          for (const change of ['switchIncarnation', 'readmitWelcome'] as const) {
            const f = await fixture()
            try {
              if (change === 'readmitWelcome') await f.authority.prepareWelcome()
              const old = []
              for (const kind of [
                'access',
                'clone',
                'prepared',
                'wire',
                'callback',
                'exporter',
              ] as const) {
                const ref = await f.witness.retain(kind)
                await ref.invoke()
                assertPositiveOutcome(f, `retained-${kind}`)
                old.push(ref)
              }
              await f.authority.enqueueUnpublished()
              const destination = await f.witness[change]()
              expect(destination.incarnation).toBe(2)
              expect(
                await f.authority.abandoned(),
                'unpublished old entry fails in its original incarnation',
              ).toBe(true)
              await f.authority.fresh()
              f.witness.resetCounts()
              await f.witness.invoke('seal')
              assertPositiveOutcome(f, 'seal')
              await f.witness.invoke('publish')
              assertPositiveOutcome(f, 'publish')
              expect(f.witness.counts().seal, 'replacement crypto control').toBeGreaterThan(0)
              expect(f.witness.counts().publish, 'replacement transport control').toBe(1)
              f.witness.resetCounts()
              for (const ref of old) await expect(ref.invoke()).rejects.toThrow()
              zero(f.witness.counts())
            } finally {
              await f.close()
            }
          }
        })

        test('damaged state recovers only with readable nonterminal admission', async () => {
          const f = await fixture()
          try {
            await f.authority.prepareSwitch()
            await f.witness.damageState()
            f.witness.resetCounts()
            await f.witness.invoke('recoveryRequest')
            assertPositiveOutcome(f, 'recoveryRequest')
            expect(f.witness.counts().sign, 'trust-only recovery signing control').toBeGreaterThan(
              0,
            )
            expect(
              f.witness.counts()['private-restore'],
              'recovery never restores the damaged source',
            ).toBe(0)
            await f.witness.invoke('restoreCandidate')
            expect(
              f.witness.counts()['private-restore'],
              'trust-only candidate restoration control',
            ).toBeGreaterThan(0)
            for (const damage of ['unreadable', 'terminal', 'missing'] as const) {
              await f.authority.damageMetadata(damage)
              f.witness.resetCounts()
              const result = await f.witness
                .invoke('recoveryRequest')
                .catch((error: unknown) => error)
              zero(f.witness.counts())
              expect(result, damage).toBeInstanceOf(Error)
            }
          } finally {
            await f.close()
          }
        })

        test('device quarantine is isolated and precedes every managed route', async () => {
          const f = await fixture()
          try {
            await f.authority.declare()
            f.witness.resetCounts()
            for (const alias of ['access', 'checkpointSign', 'recoveryRequest', 'publish', 'fetch'])
              await expect(f.witness.invoke(alias), alias).rejects.toThrow()
            zero(f.witness.counts())
            expect(
              await f.authority.restoreWork(),
              'restore retains invalidate and every group',
            ).toMatchObject({
              stage: 'invalidate',
              remainingGroups: expect.arrayContaining([f.authority.groupID()]),
            })
          } finally {
            await f.close()
          }
          const independent = await fixture()
          try {
            await independent.witness.invoke('seal')
            assertPositiveOutcome(independent, 'seal')
            await independent.witness.invoke('publish')
            assertPositiveOutcome(independent, 'publish')
            await independent.witness.invoke('fetch')
            assertPositiveOutcome(independent, 'fetch')
            expect(independent.witness.counts().seal).toBeGreaterThan(0)
            expect(independent.witness.counts().publish).toBe(1)
            expect(independent.witness.counts().fetch).toBe(1)
          } finally {
            await independent.close()
          }
        })

        test('memory command startup and scheduler service obey D3', async () => {
          const f = await fixture()
          let pause: ReturnType<typeof f.witness.pauseNext> | undefined
          try {
            await f.witness.invoke('openBatch')
            assertPositiveOutcome(f, 'openBatch')
            const order: Array<string> = []
            pause = f.authority.pausePrivate()
            const active = f.witness.invoke('seal').then(() => {
              order.push('A1')
            })
            await pause.entered
            const backlog = Array.from({ length: 4 }, () =>
              f.witness.invoke('seal').then(
                () => {
                  order.push('A')
                },
                () => {
                  order.push('A')
                },
              ),
            )
            await f.witness.flushReady()
            const lane = f.witness.invoke('receive').then(() => {
              order.push('B')
            })
            const control = f.witness.invoke('processCommit').then(() => {
              order.push('control')
            })
            await f.witness.flushReady()
            expect(order).toEqual([])
            pause.release()
            await Promise.all([active, lane, control, ...backlog])
            expect(
              order.slice(0, 3),
              'control and B finish within three batches including A1',
            ).toEqual(['A1', 'control', 'B'])
          } finally {
            pause?.release()
            await f.close()
          }

          const completion = await fixture()
          try {
            await completion.witness.invoke('openBatch')
            assertPositiveOutcome(completion, 'openBatch')
            const order: Array<string> = []
            pause = completion.authority.pausePrivate()
            const active = completion.witness.invoke('seal').then(() => {
              order.push('A1')
            })
            await pause.entered
            const backlog = Array.from({ length: 3 }, () =>
              completion.witness.invoke('seal').then(() => {
                order.push('A')
              }),
            )
            await completion.witness.flushReady()
            const ready = completion.witness.completeSavedPlaintext().then(() => {
              order.push('completion')
            })
            await completion.witness.flushReady()
            pause.release()
            await Promise.all([active, ready, ...backlog])
            expect(order.slice(0, 2), 'ready saved completion precedes next A batch').toEqual([
              'A1',
              'completion',
            ])
          } finally {
            pause?.release()
            await completion.close()
          }

          const startup = await fixture()
          const barrier = await startup.authority.restartStartup()
          try {
            let settled = false
            const work = startup.witness.invoke('accessThenSeal').finally(() => {
              settled = true
            })
            await barrier.entered
            await startup.witness.flushReady()
            expect(settled, 'first source operation waits for startup persistence').toBe(false)
            zero(startup.witness.counts())
            barrier.release()
            await work
            assertPositiveOutcome(startup, 'accessThenSeal')
            expect(
              startup.witness.counts().seal,
              'same adapter runs after startup proof',
            ).toBeGreaterThan(0)
          } finally {
            barrier.release()
            await startup.close()
          }
        })

        test('warmed seal Combined Welcome and device root obey ownership order', async () => {
          const f = await fixture()
          let pause: ReturnType<typeof f.witness.pauseNext> | undefined
          let welcome: Promise<unknown> | undefined
          let post: ReturnType<typeof f.authority.probeAfterAwaitDeviceRoot> | undefined
          try {
            await f.authority.prepareWelcome()
            f.witness.resetCounts()
            const root = f.authority.probeDeviceRoot()
            pause = f.authority.pausePrivate()
            const active = f.witness.invoke('seal')
            await pause.entered
            let installed = false
            welcome = f.witness.readmitWelcome().then(() => {
              installed = true
            })
            await f.witness.flushReady()
            expect(installed, 'Combined Welcome waits for the warmed command to release G').toBe(
              false,
            )
            if (ownershipContext) post = f.authority.probeAfterAwaitDeviceRoot()
            pause.release()
            if (post !== undefined) {
              let settled = false
              let outcome: unknown
              void post.result.then((value) => {
                settled = true
                outcome = value
              })
              await post.entered
              await f.witness.flushReady()
              expect(settled, 'post-await device root refuses promptly while Combined waits').toBe(
                true,
              )
              expect(outcome, 'post-await G holder refuses device-root dependency').toMatchObject({
                name: 'ReentrantOwnershipError',
              })
              expect(installed, 'post-await probe retains G until released').toBe(false)
              post.release()
            }
            expect(await root, 'G holder refuses device-root dependency').toMatchObject({
              name: 'ReentrantOwnershipError',
            })
            await active
            await welcome
            expect(
              await f.authority.deviceRead(),
              'device progresses after post-await release',
            ).toHaveProperty('revision')
            await f.authority.fresh()
            await f.witness.invoke('seal')
            assertPositiveOutcome(f, 'seal')
            expect(f.witness.counts().seal).toBeGreaterThan(0)
          } finally {
            pause?.release()
            post?.release()
            await welcome
            await f.close()
          }
        })

        test('issued Combined Welcome drains during registry disposal', async () => {
          const f = await fixture()
          await f.authority.prepareWelcome()
          const pause = f.authority.pausePrivate()
          try {
            const active = f.witness.invoke('seal').catch((error: unknown) => error)
            await pause.entered
            const welcome = f.witness.readmitWelcome().catch((error: unknown) => error)
            await f.witness.flushReady()
            const disposal = f.authority.cancel()
            await f.witness.flushReady()
            expect(
              await welcome,
              'issued destination installation drains after source cancellation',
            ).toMatchObject({ incarnation: 2 })
            expect(
              await f.authority.deviceRead(),
              'device owner is released after Combined cancellation',
            ).toHaveProperty('revision')
            expect(await active).toBeInstanceOf(Error)
            const counts = f.witness.counts()
            pause.release()
            await disposal
            await f.witness.flushReady()
            expect(f.witness.counts(), 'cancelled continuation starts no new primitives').toEqual(
              counts,
            )
          } finally {
            pause.release()
            await f.close()
          }
        })

        test('closing mutation and rollback retry retain identity guards', async () => {
          const f = await fixture()
          try {
            await f.authority.prepareSwitch()
            await expect(
              f.authority.switchWith('mutation'),
              'wrong mutation cannot use a candidate',
            ).rejects.toThrow()
            await expect(
              f.authority.switchWith('version'),
              'wrong source version cannot use a candidate',
            ).rejects.toThrow()
            expect(f.witness.counts().publish, 'unproven switch publishes nothing').toBe(0)
            const fault = f.authority.rollbackNext()
            const closing = f.authority.switchWith('valid').catch((error: unknown) => error)
            await fault.entered
            fault.release()
            expect(await closing).toBeInstanceOf(Error)
            await f.authority.freshRecovery()
            const next = await f.authority.switchWith('valid')
            expect(
              next.incarnation,
              'fresh retry persists the authenticated frozen candidate',
            ).toBe(2)
          } finally {
            await f.close()
          }
        })

        test('public verification remains legal after terminal', async () => {
          const f = await fixture()
          try {
            expect(
              await f.authority.verifyPublic().catch((error: unknown) => error),
              'public verification stays source-free',
            ).toEqual({ checkpoint: true, request: true, confirmation: true, groupInfo: true })
            await f.witness.remove()
            f.witness.resetCounts()
            expect(
              await f.authority.verifyPublic().catch((error: unknown) => error),
              'public verification stays source-free',
            ).toEqual({ checkpoint: true, request: true, confirmation: true, groupInfo: true })
            zero(f.witness.counts())
            await expect(f.witness.invoke('checkpointSign')).rejects.toThrow()
            zero(f.witness.counts())
          } finally {
            await f.close()
          }
        })
      })
    }
  })
}
