import { encodeMultibase } from '@kokuin/token'
import {
  decodeHubStatement,
  decodeSignedHubStatement,
  deriveChainID,
  deriveNodeID,
  encodeSignedHubStatement,
  HubChainErrors,
  hubKeyPairFromSeed,
  type SignedHubStatement,
  signHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { toB64U } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

export type ConformanceCommitHeader = {
  epoch: number
  committerDID?: string
  external?: boolean
}

export type ConformanceCommitContext = {
  senderDID?: string
  resolveLedgerEntries?: (ids: Array<string>) => Promise<Array<string>>
  resolveCarriedTokens?: () => Promise<Array<string>>
}

export type ConformanceRecoveryRefusalReason =
  'binding' | 'lapse' | 'floor' | 'policy' | 'invalid' | 'transition'
export type ConformanceRecoveryVerdict = {
  groupID: string
  requestID: string
  position: string
  commitDigest: string
} & (
  | { verdict: 'confirmed'; epoch: number; tag: string }
  | { verdict: 'superseded' }
  | { verdict: 'refused'; reason: ConformanceRecoveryRefusalReason }
)
export type ConformanceOpenedRecoveryVerdict = {
  signer: string
  verdict: ConformanceRecoveryVerdict
}
export type ConformanceVerifiedRecoveryRequest = {
  asksEveryone?: true
  groupID: string
  requestID: string
  requesterDID: string
}
export type ConformanceConfirmationKey = { epoch: number; key: Uint8Array }
export type ConformanceSendAdmission =
  { epoch: number; admissible: true } | { epoch: number; admissible: false; reason: 'lapsed' }
export type ConformanceProcessCommitResult = {
  advanced: boolean
  epochBefore: number
  epochAfter: number
  refusal?: ConformanceRecoveryRefusalReason
}
export type ConformanceAppliedRecovery =
  ConformancePendingRecovery | { renewalRequired: true } | null
export type ConformanceBoundRecovery = {
  withoutDelegate(request: Uint8Array): Promise<Uint8Array>
  requesterDID: string
  requester: ConformanceGroupMLS
  responder: ConformanceGroupMLS
  ratchet: () => Promise<void>
  replaceBinding: () => Promise<void>
  buildManagementCommit: (
    op: 'log' | 'deny' | 'deny-alias' | 'remove',
  ) => Promise<ConformanceCommit & { entries: Array<string> }>
  denialAliases: { long: string; short: string }
  buildRecoveryCommit: () => Promise<ConformanceCommit>
}
export type ConformanceBoundAdmission = Pick<
  ConformanceBoundRecovery,
  'requester' | 'denialAliases' | 'buildManagementCommit'
> & {
  responder: Pick<ConformanceGroupMLS, 'sealGroupInfo'>
  buildAdmission: (
    authority: 'effective' | 'removed' | 'unavailable' | 'foreign',
  ) => Promise<ConformanceCommit>
}
export type ConformanceRotationTranscript = {
  chainID: Uint8Array
  committerDID: string
  commitTopic: string
  expectedHead: string | null
  publishID: string
}
export type ConformanceSignedRotation = {
  epoch: number
  parent: Uint8Array
  child: Uint8Array
  childKey: Uint8Array
  signed: SignedHubStatement
  handover: SignedHubStatement | null
}
export type ConformanceRecoveryDelegation = {
  chainID: Uint8Array
  parent: Uint8Array
  child: Uint8Array
  childKey: Uint8Array
  delegation: Uint8Array
  notAfter: number
}
export type ConformancePendingRecovery = {
  delegated: ConformanceRecoveryDelegation | null
  signRotation(transcript: ConformanceRotationTranscript): Promise<ConformanceSignedRotation>
  onDiscarded(): void
  epoch: number
  markBindingUnusable: () => void
  confirmationKey: (params: ConformanceGroupMLSConfirmationKeyParams) => Promise<Uint8Array>
  judgeVerdict: (opened: ConformanceOpenedRecoveryVerdict) => Promise<'authoritative' | 'advisory'>
  commit: Uint8Array
  onAccepted: () => Promise<void>
}

export type ConformanceRosterEntry = {
  did: string
  leafIndex: number
  longForm: string
  admission?: string
}

export type ConformanceGroupMLSConfirmationKeyParams = {
  position: string
  commitDigest: string
}

export type ConformanceGroupMLSSealRecoveryVerdictParams = {
  request: Uint8Array
  verdict: ConformanceRecoveryVerdict
}

export type ConformanceGroupMLSOpenRecoveryVerdictParams = {
  sealed: Uint8Array
  requestID: string
}

export type ConformanceGroupMLSProcessCommitParams = {
  commit: Uint8Array
  context: ConformanceCommitContext
  transition?: {
    topicID: string
    rotation: Uint8Array
    handover: Uint8Array | null
    delegation: Uint8Array | null
  }
}

export type ConformanceGroupMLSCreateRecoveryRequestParams = {
  asksEveryone?: true
  purpose: 'rejoin' | 'ledger'
  requestID: string
  deadlineMs?: number
}

export type ConformanceGroupMLSApplyRecoveryParams = {
  sealed: Uint8Array
  requestID: string
}

export type ConformanceGroupMLSOpenSealedLedgerParams = {
  sealed: Uint8Array
  requestID: string
}

export type ConformanceHubAnchorKeys = {
  genesisKey: Uint8Array
  initialControllerKey: Uint8Array | null
}

export type ConformanceHubController = {
  key: Uint8Array
  index: number
  history: Array<Uint8Array>
}

export type ConformanceRecoveryInstallState =
  | { kind: 'absent'; isCertain: boolean }
  | { kind: 'overtaken' }
  | { kind: 'current'; exported: { secret: Uint8Array; epoch: number } }
export type ConformanceGroupMLSRecoveryInstallStateParams = {
  commitDigest: string
  epoch: number
  label: string
}
export type ConformanceGroupMLS = {
  recoveryInstallState: (
    params: ConformanceGroupMLSRecoveryInstallStateParams,
  ) => Promise<ConformanceRecoveryInstallState>
  hubController: () => Promise<ConformanceHubController | null>
  hubAnchor: () => Promise<ConformanceHubAnchorKeys | null>
  verifyRecoveryRequest: (request: Uint8Array) => Promise<ConformanceVerifiedRecoveryRequest | null>
  confirmationKey: (
    params: ConformanceGroupMLSConfirmationKeyParams,
  ) => Promise<ConformanceConfirmationKey>
  sealRecoveryVerdict: (params: ConformanceGroupMLSSealRecoveryVerdictParams) => Promise<Uint8Array>
  openRecoveryVerdict: (
    params: ConformanceGroupMLSOpenRecoveryVerdictParams,
  ) => Promise<ConformanceOpenedRecoveryVerdict | null>
  sendAdmission: () => ConformanceSendAdmission
  readEpoch: () => Promise<number>
  prepareCommitBuild?: () => Promise<void>
  commitBuildFramed?: () => Promise<void>
  rosterEntries: () => Promise<Array<ConformanceRosterEntry>>
  readCommitHeader: (commit: Uint8Array) => Promise<ConformanceCommitHeader | null>
  processCommit: (
    params: ConformanceGroupMLSProcessCommitParams,
  ) => Promise<ConformanceProcessCommitResult>
  exportRecoverySecret: () => Uint8Array | Promise<Uint8Array>
  prepareRecovery: () => Promise<'ready' | 'renewal-required'>
  createRecoveryRequest: (
    params: ConformanceGroupMLSCreateRecoveryRequestParams,
  ) => Promise<Uint8Array>
  discardRecoveryRequest(requestID: string): void
  sealGroupInfo: (request: Uint8Array) => Promise<Uint8Array>
  applyRecovery: (
    params: ConformanceGroupMLSApplyRecoveryParams,
  ) => Promise<ConformanceAppliedRecovery>
  isLedgerComplete: () => Promise<boolean>
  getLedger: () => Promise<Array<string>>
  sealLedger: (request: Uint8Array) => Promise<Uint8Array>
  openSealedLedger: (
    params: ConformanceGroupMLSOpenSealedLedgerParams,
  ) => Promise<Array<string> | null>
  bootstrapLedger: (tokens: Array<string>) => Promise<void>
}

export type ConformanceMLSMember = {
  hubEpochKey(): Promise<{ epoch: number; publicKey: Uint8Array }>
  did: string
  mls: ConformanceGroupMLS
}

export type ConformanceCommit = {
  transition?: ConformanceGroupMLSProcessCommitParams['transition']
  commit: Uint8Array
  context: ConformanceCommitContext
}

export type ConformanceMLSGroupSealVerdictPayloadParams = {
  member: number
  request: Uint8Array
  verdict: Record<string, unknown>
}

export type ConformanceMLSGroup = {
  groupID: string
  withoutDelegate(request: Uint8Array): Promise<Uint8Array>
  sealVerdictPayload: (params: ConformanceMLSGroupSealVerdictPayloadParams) => Promise<Uint8Array>
  members: Array<ConformanceMLSMember>
  setEpochHintOffset: (offset: number) => void
  committerDID: string
  buildHubHandover: (handover: SignedHubStatement) => Promise<ConformanceCommit>
  buildOverCapHandover?: (handover: SignedHubStatement) => Promise<ConformanceCommit>
  buildCommit: (options?: {
    anchored?: true
    topicID?: string
    delegated?: true
    removes?: number
    adds?: boolean
  }) => Promise<
    ConformanceCommit & {
      hubWitness: { needsController: boolean } | null
      transition?: ConformanceGroupMLSProcessCommitParams['transition']
    }
  >
  buildExternalCommit?: (params: {
    rejoining: number
    forgeAs: string
  }) => Promise<{ genuine: Uint8Array; forged: Uint8Array }>
  dispose?: () => void | Promise<void>
}

export type GroupMLSConformanceParamsCreateGroupParams = {
  hub?: ConformanceHubAnchorKeys
  size: number
  id: string
}

export type ConformanceRefusedRecovery = {
  requester: ConformanceGroupMLS
  responder: ConformanceGroupMLS
  pending: ConformancePendingRecovery
}

export type GroupMLSConformanceParams = {
  confirmBeforeAccept?: true
  label: string
  lowerEpochRecovery?: 'installs' | 'refused'
  overCapHandover?: true
  createGroup: (params: GroupMLSConformanceParamsCreateGroupParams) => Promise<ConformanceMLSGroup>
  createBoundAdmission: (
    binding?: 'root' | 'mbr' | 'membership',
  ) => Promise<ConformanceBoundAdmission>
  createBoundRecovery: (
    binding?: 'root' | 'mbr' | 'membership',
    hub?: ConformanceHubAnchorKeys,
  ) => Promise<ConformanceBoundRecovery>
  createRefusedRecovery?: () => Promise<ConformanceRefusedRecovery>
}

function memberAt(members: Array<ConformanceMLSMember>, index: number): ConformanceMLSMember {
  const member = members[index]
  if (member == null) throw new Error(`the harness returned no member at index ${index}`)
  return member
}

const dids = (r: Array<ConformanceRosterEntry>) => r.map((e) => e.did)

const NOT_A_COMMIT: Array<Uint8Array> = [
  new Uint8Array(),
  new Uint8Array([0]),
  new Uint8Array([1, 2, 3, 4, 5]),
  new Uint8Array(64).fill(0xff),
  new TextEncoder().encode('{"not":"a commit"}'),
]

export function testGroupMLSConformance(params: GroupMLSConformanceParams): void {
  const { label, createGroup } = params

  type WithGroupParams = {
    size: number
    id: string
    run: (group: ConformanceMLSGroup) => Promise<void>
  }

  const withGroup = async ({ size, id, run }: WithGroupParams): Promise<void> => {
    const group = await createGroup({ size, id })
    try {
      await run(group)
    } finally {
      await group.dispose?.()
    }
  }

  const confirm = async ({
    requester,
    responder,
    pending,
    request,
    requestID,
    applied = false,
    position = 'policy-confirmation',
    commitDigest = toB64U(sha256(pending.commit)),
    transition,
  }: {
    requester: ConformanceGroupMLS
    responder: ConformanceGroupMLS
    pending: ConformancePendingRecovery
    request: Uint8Array
    requestID: string
    applied?: boolean
    position?: string
    commitDigest?: string
    transition?: ConformanceGroupMLSProcessCommitParams['transition']
  }): Promise<void> => {
    if (params.confirmBeforeAccept !== true) return
    const verified = await responder.verifyRecoveryRequest(request)
    if (verified == null) throw new Error('Missing recovery request')
    await pending.confirmationKey({ position, commitDigest })
    if (!applied)
      expect(
        await responder.processCommit({
          commit: pending.commit,
          context: { senderDID: verified.requesterDID },
          ...(transition == null ? {} : { transition }),
        }),
      ).toMatchObject({ advanced: true })
    const confirmed = await responder.confirmationKey({ position, commitDigest })
    try {
      const sealed = await responder.sealRecoveryVerdict({
        request,
        verdict: {
          groupID: verified.groupID,
          requestID,
          position,
          commitDigest,
          verdict: 'confirmed',
          epoch: pending.epoch,
          tag: encodeMultibase(hmac(sha256, confirmed.key, new TextEncoder().encode(requestID))),
        },
      })
      const opened = await requester.openRecoveryVerdict({ sealed, requestID })
      if (opened == null) throw new Error('Missing recovery confirmation')
      expect(await pending.judgeVerdict(opened)).toBe('authoritative')
    } finally {
      confirmed.key.fill(0)
    }
  }

  describe(`GroupMLS conformance — ${label}`, () => {
    describe('hubController', () => {
      const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(1)).publicKey
      const c0 = hubKeyPairFromSeed(new Uint8Array(32).fill(5))
      const c1 = hubKeyPairFromSeed(new Uint8Array(32).fill(6)).publicKey

      test('an unanchored group returns null', async () => {
        for (const hub of [undefined, { genesisKey, initialControllerKey: null }]) {
          const group = await createGroup({ size: 2, id: 'controller-absent', hub })
          try {
            for (const { mls } of group.members) expect(await mls.hubController()).toBeNull()
          } finally {
            await group.dispose?.()
          }
        }
      })

      test('an anchored group returns the initial controller', async () => {
        const group = await createGroup({
          size: 2,
          id: 'controller-initial',
          hub: { genesisKey, initialControllerKey: c0.publicKey },
        })
        try {
          for (const { mls } of group.members) {
            expect(await mls.hubController()).toEqual({
              key: c0.publicKey,
              index: 0,
              history: [c0.publicKey],
            })
          }
        } finally {
          await group.dispose?.()
        }
      })

      test.runIf(params.overCapHandover === true)(
        'more than 64 handovers are refused',
        async () => {
          const group = await createGroup({
            size: 2,
            id: 'controller-chain-limit',
            hub: { genesisKey, initialControllerKey: c0.publicKey },
          })
          try {
            if (group.buildOverCapHandover == null) {
              throw new Error(
                'overCapHandover requires the fixture to provide buildOverCapHandover',
              )
            }
            let signer = c0
            for (let index = 1; index <= 64; index++) {
              const next = hubKeyPairFromSeed(new Uint8Array(32).fill(index + 10))
              const commit = await group.buildHubHandover(
                signHubStatement({
                  secretKey: signer.secretKey,
                  statement: {
                    kind: 'controllerHandover',
                    chainID: deriveChainID(genesisKey),
                    epoch: await memberAt(group.members, 0).mls.readEpoch(),
                    index,
                    controllerKey: next.publicKey,
                  },
                }),
              )
              for (const { mls } of group.members) {
                expect(await mls.processCommit(commit)).toMatchObject({ advanced: true })
              }
              signer = next
            }
            const before = await memberAt(group.members, 0).mls.readEpoch()
            for (const { mls } of group.members) {
              expect((await mls.hubController())?.index).toBe(64)
            }
            const commit = await group.buildOverCapHandover(
              signHubStatement({
                secretKey: signer.secretKey,
                statement: {
                  kind: 'controllerHandover',
                  chainID: deriveChainID(genesisKey),
                  epoch: before,
                  index: 65,
                  controllerKey: c0.publicKey,
                },
              }),
            )
            for (const { mls } of group.members) {
              expect(await mls.processCommit(commit)).toMatchObject({
                advanced: false,
                epochBefore: before,
                epochAfter: before,
                refusal: 'invalid',
              })
            }
            for (const { mls } of group.members) {
              expect(await mls.readEpoch()).toBe(before)
              expect((await mls.hubController())?.index).toBe(64)
            }
          } finally {
            await group.dispose?.()
          }
        },
        360_000,
      )

      test('accepted recovery adopts the responder controller history across a handover', async () => {
        const group = await createGroup({
          size: 2,
          id: 'controller-recovery',
          hub: { genesisKey, initialControllerKey: c0.publicKey },
        })
        try {
          const responder = memberAt(group.members, 0).mls
          const lagging = memberAt(group.members, 1).mls
          const commit = await group.buildHubHandover(
            signHubStatement({
              secretKey: c0.secretKey,
              statement: {
                kind: 'controllerHandover',
                chainID: deriveChainID(genesisKey),
                epoch: await responder.readEpoch(),
                index: 1,
                controllerKey: c1,
              },
            }),
          )
          expect(await responder.processCommit(commit)).toMatchObject({ advanced: true })
          const expected = { key: c1, index: 1, history: [c0.publicKey, c1] }
          expect(await responder.hubController()).toEqual(expected)
          expect((await lagging.hubController())?.index).toBe(0)
          const requestID = 'controller-recovery'
          const request = await lagging.createRecoveryRequest({ purpose: 'rejoin', requestID })
          const pending = await lagging.applyRecovery({
            sealed: await responder.sealGroupInfo(request),
            requestID,
          })
          if (pending == null || 'renewalRequired' in pending)
            throw new Error('No pending recovery')
          expect((await lagging.hubController())?.index).toBe(0)
          expect(
            await responder.processCommit({
              commit: pending.commit,
              context: { senderDID: memberAt(group.members, 1).did },
              transition: {
                topicID: 'A'.repeat(43),
                rotation: encodeSignedHubStatement(
                  (
                    await pending.signRotation({
                      chainID: deriveChainID(genesisKey),
                      committerDID: memberAt(group.members, 1).did,
                      commitTopic: 'A'.repeat(43),
                      expectedHead: null,
                      publishID: 'recovery-controller',
                    })
                  ).signed,
                ),
                handover: null,
                delegation: pending.delegated?.delegation ?? null,
              },
            }),
          ).toMatchObject({ advanced: true })
          await confirm({
            requester: lagging,
            responder,
            pending,
            request,
            requestID,
            applied: true,
          })
          await pending.onAccepted()
          expect(await lagging.readEpoch()).toBe(await responder.readEpoch())
          expect(await lagging.hubController()).toEqual(expected)
          expect(await lagging.hubController()).toEqual(await responder.hubController())
        } finally {
          await group.dispose?.()
        }
      })

      test('an adopted handover returns the next controller and history', async () => {
        const group = await createGroup({
          size: 2,
          id: 'controller-handover',
          hub: { genesisKey, initialControllerKey: c0.publicKey },
        })
        try {
          const mls = memberAt(group.members, 0).mls
          const next = await group.buildHubHandover(
            signHubStatement({
              secretKey: c0.secretKey,
              statement: {
                kind: 'controllerHandover',
                chainID: deriveChainID(genesisKey),
                epoch: await mls.readEpoch(),
                index: 1,
                controllerKey: c1,
              },
            }),
          )
          for (const { mls } of group.members) {
            expect(await mls.hubController()).toEqual({
              key: c0.publicKey,
              index: 0,
              history: [c0.publicKey],
            })
            expect(await mls.processCommit(next)).toMatchObject({ advanced: true })
            const controller = await mls.hubController()
            expect(controller).toEqual({ key: c1, index: 1, history: [c0.publicKey, c1] })
            expect(controller?.key).toBe(controller?.history[controller.index])
          }
        } finally {
          await group.dispose?.()
        }
      })
    })

    test('built commits classify hub witness requirements only for anchored groups', async () => {
      const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(1)).publicKey
      for (const hub of [undefined, { genesisKey, initialControllerKey: null }]) {
        const group = await createGroup({ size: 1, id: 'hub-witness', hub })
        try {
          const pending = await group.buildCommit({ removes: 0 })
          expect(pending.hubWitness).toEqual(hub == null ? null : { needsController: true })
        } finally {
          await group.dispose?.()
        }
      }
    })

    describe('hubAnchor', () => {
      const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(1)).publicKey
      const initialControllerKey = hubKeyPairFromSeed(new Uint8Array(32).fill(5)).publicKey

      test('every member reads the hub keys the creator anchored, across a commit, and an unanchored group reads null', async () => {
        for (const { id, hub } of [
          { id: 'hub-anchor', hub: { genesisKey, initialControllerKey } },
          { id: 'hub-anchor-genesis', hub: { genesisKey, initialControllerKey: null } },
          { id: 'hub-anchor-absent', hub: undefined },
        ]) {
          const group = await createGroup({ size: 2, id, hub })
          try {
            for (const { mls } of group.members) {
              expect(await mls.hubAnchor()).toEqual(hub ?? null)
            }
            const next = await group.buildCommit()
            for (const { mls } of group.members) {
              expect(await mls.processCommit(next)).toMatchObject({ advanced: true })
              expect(await mls.hubAnchor()).toEqual(hub ?? null)
            }
          } finally {
            await group.dispose?.()
          }
        }
      })

      test.each(
        (['ordinary', 'shared'] as const).flatMap((backing) =>
          (['supplied', 'returned'] as const).map((source) => ({ backing, source })),
        ),
      )(
        'anchored hub keys isolate $source mutations with $backing backing memory',
        async ({ backing, source }) => {
          const hub = {
            genesisKey: new Uint8Array(
              backing === 'shared' ? new SharedArrayBuffer(32) : new ArrayBuffer(32),
            ),
            initialControllerKey: new Uint8Array(
              backing === 'shared' ? new SharedArrayBuffer(32) : new ArrayBuffer(32),
            ),
          }
          hub.genesisKey.set(genesisKey)
          hub.initialControllerKey.set(initialControllerKey)
          const group = await createGroup({ size: 2, id: 'hub-anchor-copies', hub })
          try {
            if (source === 'supplied') {
              hub.genesisKey.fill(0)
              hub.initialControllerKey.fill(0)
            }
            for (const { mls } of group.members) {
              const keys = await mls.hubAnchor()
              expect(keys).toEqual({ genesisKey, initialControllerKey })
              if (keys == null) throw new Error('missing hub anchor')
              keys.genesisKey.fill(0)
              keys.initialControllerKey?.fill(0)
              expect(await mls.hubAnchor()).toEqual({ genesisKey, initialControllerKey })
            }
          } finally {
            await group.dispose?.()
          }
        },
      )

      test.each([
        { genesisKey },
        { initialControllerKey: null },
        { genesisKey: null, initialControllerKey: null },
        ...[undefined, [], {}, 'invalid', new Array(32).fill(1), new Uint16Array(32)].flatMap(
          (key) => [
            { genesisKey: key, initialControllerKey: null },
            { genesisKey, initialControllerKey: key },
          ],
        ),
      ])('a group rejects malformed hub key shapes: %j', async (hub) => {
        await expect(
          (async () => {
            const group = await params.createGroup({
              size: 2,
              id: 'hub-anchor-bad-shape',
              hub: hub as unknown as ConformanceHubAnchorKeys,
            })
            await group.dispose?.()
          })(),
        ).rejects.toThrow(TypeError)
      })

      test.each([
        new Uint8Array(31),
        Uint8Array.from([0xed, ...new Array(30).fill(0xff), 0x7f]),
        Uint8Array.from([1, ...new Array(31).fill(0)]),
      ])('a group cannot be anchored to a malformed hub key: %j', async (key) => {
        for (const hub of [
          { genesisKey: key, initialControllerKey: null },
          { genesisKey, initialControllerKey: key },
        ]) {
          await expect(
            (async () => {
              const group = await params.createGroup({ size: 2, id: 'hub-anchor-bad', hub })
              await group.dispose?.()
            })(),
          ).rejects.toThrow()
        }
      })
    })

    test('commit build hooks are both present or both absent', async () => {
      await withGroup({
        size: 2,
        id: 'commit-build-hook-pair',
        run: async (group) => {
          for (const { mls } of group.members) {
            expect(typeof mls.prepareCommitBuild === 'function').toBe(
              typeof mls.commitBuildFramed === 'function',
            )
          }
        },
      })
    })

    test('commit preparation preserves epoch, admission, roster and ledger', async () => {
      await withGroup({
        size: 1,
        id: 'prepare-commit',
        run: async (group) => {
          const member = group.members[0]
          if (member == null) throw new Error('missing member')
          const { mls } = member
          const epoch = await mls.readEpoch()
          const admission = mls.sendAdmission()
          const roster = await mls.rosterEntries()
          const ledger = await mls.getLedger()
          if (mls.prepareCommitBuild == null) return
          if (mls.commitBuildFramed == null) throw new Error('missing commitBuildFramed hook')
          await expect(mls.prepareCommitBuild()).resolves.toBeUndefined()
          await expect(mls.prepareCommitBuild()).resolves.toBeUndefined()
          await expect(mls.commitBuildFramed()).resolves.toBeUndefined()
          await expect(mls.prepareCommitBuild()).resolves.toBeUndefined()
          expect(await mls.readEpoch()).toBe(epoch)
          expect(mls.sendAdmission()).toEqual(admission)
          expect(await mls.rosterEntries()).toEqual(roster)
          expect(await mls.getLedger()).toEqual(ledger)
        },
      })
    })

    test('send admission is synchronous and follows only accepted epoch advances', async () => {
      await withGroup({
        size: 1,
        id: 'send-admission',
        run: async (group) => {
          const member = memberAt(group.members, 0)
          const epoch = await member.mls.readEpoch()
          group.setEpochHintOffset(1)
          expect(member.mls.sendAdmission()).toEqual({ epoch, admissible: true })
          const commit = await group.buildCommit()
          expect(member.mls.sendAdmission()).toEqual({ epoch, admissible: true })
          await member.mls.processCommit({ commit: commit.commit, context: commit.context })
          expect(member.mls.sendAdmission()).toEqual({ epoch: epoch + 1, admissible: true })
          await member.mls.processCommit({ commit: commit.commit, context: commit.context })
          expect(member.mls.sendAdmission()).toEqual({ epoch: epoch + 1, admissible: true })
        },
      })
    })
    test('commit results and refusals ignore a lagging or leading epoch hint', async () => {
      await withGroup({
        size: 3,
        id: 'lying-epoch-hint',
        run: async (group) => {
          const alice = memberAt(group.members, 0)
          const first = await group.buildCommit()
          const future = await group.buildCommit()
          const epoch = (await alice.mls.readCommitHeader(first.commit))?.epoch
          if (epoch == null) throw new Error('commit epoch unreadable')
          for (const [index, offset] of [0, -1, 1].entries()) {
            group.setEpochHintOffset(offset)
            const member = memberAt(group.members, index)
            expect(await member.mls.readEpoch()).toBe(epoch)
            expect(
              await member.mls.processCommit({ commit: future.commit, context: future.context }),
            ).toEqual({
              advanced: false,
              epochBefore: epoch,
              epochAfter: epoch,
            })
            expect(
              await member.mls.processCommit({ commit: first.commit, context: first.context }),
            ).toEqual({
              advanced: true,
              epochBefore: epoch,
              epochAfter: epoch + 1,
            })
            expect(
              await member.mls.processCommit({ commit: first.commit, context: first.context }),
            ).toEqual({
              advanced: false,
              epochBefore: epoch + 1,
              epochAfter: epoch + 1,
            })
            expect(
              await member.mls.processCommit({ commit: new Uint8Array([0]), context: {} }),
            ).toEqual({
              advanced: false,
              epochBefore: epoch + 1,
              epochAfter: epoch + 1,
            })
          }
        },
      })
    }, 30_000)

    describe('readCommitHeader', () => {
      test('returns the epoch for a commit framed at ANY epoch, and the committer only at this member own', async () => {
        await withGroup({
          size: 2,
          id: 'header-availability',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)

            const first = await group.buildCommit()
            const atOwnEpoch = await alice.mls.readCommitHeader(first.commit)
            expect(atOwnEpoch).not.toBeNull()
            const firstEpoch = atOwnEpoch?.epoch as number
            expect(typeof firstEpoch).toBe('number')
            expect(atOwnEpoch?.committerDID).toBe(group.committerDID)

            expect(
              await alice.mls.processCommit({ commit: first.commit, context: first.context }),
            ).toMatchObject({
              advanced: true,
            })

            const fromAbove = await alice.mls.readCommitHeader(first.commit)
            expect(fromAbove).not.toBeNull()
            expect(fromAbove?.epoch).toBe(firstEpoch)
            expect(fromAbove?.committerDID).toBeUndefined()

            const second = await group.buildCommit()
            const fromBelow = await bob.mls.readCommitHeader(second.commit)
            expect(fromBelow).not.toBeNull()
            expect(fromBelow?.epoch).toBe(firstEpoch + 1)
            expect(fromBelow?.committerDID).toBeUndefined()
          },
        })
      })

      test('returns null ONLY for bytes that are not a commit', async () => {
        await withGroup({
          size: 1,
          id: 'header-null',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            for (const bytes of NOT_A_COMMIT) {
              expect(await alice.mls.readCommitHeader(bytes)).toBeNull()
            }
          },
        })
      })
    })

    describe('processCommit', () => {
      for (const binding of [
        'matching',
        'sender',
        'topic',
        'missing sender',
        'missing transition',
        'delegated requester alias',
      ] as const) {
        test(`${binding === 'matching' ? 'regression guard: ' : ''}an anchored commit checks its ${binding} binding`, async () => {
          const group = await createGroup({
            size: 1,
            id: `anchored-transition-${binding}`,
            hub: {
              genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(21)).publicKey,
              initialControllerKey: null,
            },
          })
          try {
            const member = memberAt(group.members, 0)
            const before = await member.mls.readEpoch()
            const built = await group.buildCommit({
              anchored: true,
              ...(binding === 'delegated requester alias' ? { delegated: true } : {}),
            })
            expect(built.transition).toBeDefined()
            if (built.transition == null) throw new Error('Missing transition')
            const context = { ...built.context }
            const transition = { ...built.transition }
            if (binding === 'sender') context.senderDID = member.did
            if (binding === 'missing sender') delete context.senderDID
            if (binding === 'topic') transition.topicID = 'different-arrival-topic'
            const result = await member.mls.processCommit({
              commit: built.commit,
              context,
              ...(binding === 'missing transition' ? {} : { transition }),
            })
            if (binding === 'matching' || binding === 'delegated requester alias') {
              expect(result).toMatchObject({ advanced: true, epochAfter: before + 1 })
              expect(await member.mls.readEpoch()).toBe(before + 1)
            } else {
              expect(result).toMatchObject({
                refusal: 'transition',
                advanced: false,
                epochBefore: before,
                epochAfter: before,
              })
              expect(await member.mls.readEpoch()).toBe(before)
              expect(await member.mls.processCommit(built)).toMatchObject({ advanced: true })
            }
          } finally {
            await group.dispose?.()
          }
        })
      }

      test('processCommit refuses a transition mismatch', async () => {
        await withGroup({
          size: 2,
          id: 'transition-mismatch',
          run: async (group) => {
            const member = memberAt(group.members, 0)
            const before = await member.mls.readEpoch()
            const commit = await group.buildCommit()
            const result = await member.mls.processCommit({
              ...commit,
              transition: {
                topicID: 'invalid-transition-topic',
                rotation: new Uint8Array([0]),
                handover: null,
                delegation: null,
              },
            })
            expect(result).toMatchObject({
              advanced: false,
              epochBefore: before,
              epochAfter: before,
              refusal: 'transition',
            })
            expect(await member.mls.readEpoch()).toBe(before)
            expect(await member.mls.processCommit(commit)).toMatchObject({ advanced: true })
          },
        })
      })

      test('advances IN PLACE for a received commit: the roster the same object reports has moved', async () => {
        await withGroup({
          size: 3,
          id: 'apply-in-place',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const carol = memberAt(group.members, 2)
            expect(dids(await alice.mls.rosterEntries())).toContain(carol.did)

            const removal = await group.buildCommit({ removes: 2 })
            expect(
              await alice.mls.processCommit({ commit: removal.commit, context: removal.context }),
            ).toMatchObject({
              advanced: true,
            })
            expect(dids(await alice.mls.rosterEntries())).not.toContain(carol.did)
          },
        })
      })

      test('a commit removing the LOCAL member does not advance it, and does not throw', async () => {
        await withGroup({
          size: 3,
          id: 'apply-self-removal',
          run: async (group) => {
            const bob = memberAt(group.members, 1)
            const carol = memberAt(group.members, 2)

            const removal = await group.buildCommit({ removes: 2 })
            expect(
              await carol.mls.processCommit({ commit: removal.commit, context: removal.context }),
            ).toMatchObject({
              advanced: false,
            })

            expect(dids(await carol.mls.rosterEntries())).not.toContain(carol.did)

            expect(
              await bob.mls.processCommit({ commit: removal.commit, context: removal.context }),
            ).toMatchObject({
              advanced: true,
            })
          },
        })
      })

      test('a commit framed at another epoch is { advanced: false } and never a throw, in both directions', async () => {
        await withGroup({
          size: 2,
          id: 'apply-other-epoch',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)

            const first = await group.buildCommit()
            expect(
              await alice.mls.processCommit({ commit: first.commit, context: first.context }),
            ).toMatchObject({
              advanced: true,
            })
            expect(
              await alice.mls.processCommit({ commit: first.commit, context: first.context }),
            ).toMatchObject({
              advanced: false,
            })

            const second = await group.buildCommit()
            expect(
              await bob.mls.processCommit({ commit: second.commit, context: second.context }),
            ).toMatchObject({
              advanced: false,
            })
            expect(
              await bob.mls.processCommit({ commit: first.commit, context: first.context }),
            ).toMatchObject({
              advanced: true,
            })
          },
        })
      })

      test('bytes that are not a commit are { advanced: false } and never a throw', async () => {
        await withGroup({
          size: 1,
          id: 'apply-garbage',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            for (const bytes of NOT_A_COMMIT) {
              expect(await alice.mls.processCommit({ commit: bytes, context: {} })).toMatchObject({
                advanced: false,
              })
            }
          },
        })
      })
    })

    describe('rosterEntries', () => {
      test('reflects an APPLIED roster change, and only an applied one', async () => {
        await withGroup({
          size: 3,
          id: 'roster-applied',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)
            const carol = memberAt(group.members, 2)

            const before = dids(await alice.mls.rosterEntries())
            expect(before).toContain(carol.did)
            expect(new Set(dids(await bob.mls.rosterEntries()))).toEqual(new Set(before))

            const removal = await group.buildCommit({ removes: 2 })
            expect(new Set(dids(await alice.mls.rosterEntries()))).toEqual(new Set(before))

            await alice.mls.processCommit({ commit: removal.commit, context: removal.context })
            expect(dids(await alice.mls.rosterEntries())).not.toContain(carol.did)
            expect(new Set(dids(await bob.mls.rosterEntries()))).toEqual(new Set(before))
          },
        })
      })

      test('leafIndex is a dense 0..n-1 on a fresh group, unique, ascending, and stable for untouched members', async () => {
        await withGroup({
          size: 3,
          id: 'roster-leaf-identity',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const entries = await alice.mls.rosterEntries()

            expect(entries.map((e) => e.leafIndex).sort((a, b) => a - b)).toEqual(
              Array.from({ length: entries.length }, (_, i) => i),
            )
            expect(new Set(entries.map((e) => e.leafIndex)).size).toBe(entries.length)
            expect(entries.map((e) => e.leafIndex)).toEqual(
              [...entries.map((e) => e.leafIndex)].sort((a, b) => a - b),
            )
            for (const e of entries) expect(e.longForm.length).toBeGreaterThan(0)

            const aliceEntry = entries.find((e) => e.did === alice.did)
            if (aliceEntry == null) throw new Error('the harness reported no leaf for alice')
            const alice0 = aliceEntry.leafIndex
            const carol = memberAt(group.members, 2)
            expect(dids(entries)).toContain(carol.did)
            const removal = await group.buildCommit({ removes: 2 })
            await alice.mls.processCommit({ commit: removal.commit, context: removal.context })
            const after = await alice.mls.rosterEntries()
            const aliceAfter = after.find((e) => e.did === alice.did)
            if (aliceAfter == null) {
              throw new Error('alice lost her leaf after an unrelated member was removed')
            }
            expect(aliceAfter.leafIndex).toBe(alice0)
          },
        })
      })

      test('an add after two removals reuses the LEFTMOST freed leaf index, never a relocated existing member', async () => {
        await withGroup({
          size: 4,
          id: 'roster-leaf-reuse',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)
            const dave = memberAt(group.members, 3)

            const before = await alice.mls.rosterEntries()
            const beforeDIDs = dids(before)
            const bobEntry = before.find((e) => e.did === bob.did)
            if (bobEntry == null) throw new Error('the harness reported no leaf for bob')
            const daveEntry = before.find((e) => e.did === dave.did)
            if (daveEntry == null) throw new Error('the harness reported no leaf for dave')
            const leftFreed = Math.min(bobEntry.leafIndex, daveEntry.leafIndex)
            const rightFreed = Math.max(bobEntry.leafIndex, daveEntry.leafIndex)

            const removeBob = await group.buildCommit({ removes: 1 })
            await alice.mls.processCommit({ commit: removeBob.commit, context: removeBob.context })
            const removeDave = await group.buildCommit({ removes: 3 })
            await alice.mls.processCommit({
              commit: removeDave.commit,
              context: removeDave.context,
            })
            const add = await group.buildCommit({ adds: true })
            await alice.mls.processCommit({ commit: add.commit, context: add.context })

            const entries = await alice.mls.rosterEntries()
            const newcomer = entries.find(
              (e) => e.leafIndex === leftFreed && !beforeDIDs.includes(e.did),
            )
            expect(newcomer).toBeDefined()
            expect(entries.find((e) => e.leafIndex === rightFreed)).toBeUndefined()
          },
        })
      })

      test('an Add brings a fresh admission on the arriving leaf; a Remove brings none', async () => {
        await withGroup({
          size: 3,
          id: 'roster-admission',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const admissions = (entries: Array<ConformanceRosterEntry>) =>
              entries.flatMap((e) => (e.admission == null ? [] : [e.admission]))

            const before = await alice.mls.rosterEntries()
            const add = await group.buildCommit({ adds: true })
            await alice.mls.processCommit({ commit: add.commit, context: add.context })
            const added = await alice.mls.rosterEntries()
            const newcomer = added.find((e) => !dids(before).includes(e.did))
            if (newcomer == null) throw new Error('the harness reported no arriving leaf')
            expect(newcomer.admission).toBeDefined()
            expect(admissions(before)).not.toContain(newcomer.admission)

            const removal = await group.buildCommit({ removes: 2 })
            await alice.mls.processCommit({ commit: removal.commit, context: removal.context })
            const removed = await alice.mls.rosterEntries()
            expect(admissions(removed).filter((a) => !admissions(added).includes(a))).toEqual([])
          },
        })
      })

      test('a plain commit brings no admission beyond an arriving leaf', async () => {
        await withGroup({
          size: 2,
          id: 'roster-admission-plain',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const admissions = (entries: Array<ConformanceRosterEntry>) =>
              entries.flatMap((e) => (e.admission == null ? [] : [e.admission]))

            const before = await alice.mls.rosterEntries()
            const plain = await group.buildCommit()
            expect(
              await alice.mls.processCommit({ commit: plain.commit, context: plain.context }),
            ).toMatchObject({
              advanced: true,
            })
            const after = await alice.mls.rosterEntries()
            const fresh = after.filter(
              (e) => e.admission != null && !admissions(before).includes(e.admission),
            )
            for (const entry of fresh) expect(dids(before)).not.toContain(entry.did)
            expect(fresh.length).toBe(after.length - before.length)
          },
        })
      })
    })

    describe('exportRecoverySecret', () => {
      test('is stable across an epoch change and agreed between members', async () => {
        await withGroup({
          size: 3,
          id: 'recovery-secret',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)
            const before = await alice.mls.exportRecoverySecret()
            expect(before.length).toBeGreaterThanOrEqual(32)
            expect(await bob.mls.exportRecoverySecret()).toEqual(before)

            const removal = await group.buildCommit({ removes: 2 })
            await alice.mls.processCommit({ commit: removal.commit, context: removal.context })
            await bob.mls.processCommit({ commit: removal.commit, context: removal.context })

            expect(await alice.mls.exportRecoverySecret()).toEqual(before)
            expect(await bob.mls.exportRecoverySecret()).toEqual(before)
          },
        })
      })
    })

    describe('external commits', () => {
      test('report the rejoiner ONLY when the signature verifies, and the flag either way', async ({
        skip,
      }) => {
        await withGroup({
          size: 2,
          id: 'external-forgery',
          run: async (group) => {
            if (group.buildExternalCommit == null) {
              skip('the harness cannot build an external commit for this implementation')
              return
            }
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)
            const { genuine, forged } = await group.buildExternalCommit({
              rejoining: 1,
              forgeAs: alice.did,
            })

            const real = await alice.mls.readCommitHeader(genuine)
            expect(real?.external).toBe(true)
            expect(real?.committerDID).toBe(bob.did)

            const fake = await alice.mls.readCommitHeader(forged)
            expect(fake).not.toBeNull()
            expect(fake?.external).toBe(true)
            expect(fake?.epoch).toBe(real?.epoch)
            expect(fake?.committerDID).toBeUndefined()
            const receiver = memberAt(group.members, 1)
            expect(await receiver.mls.processCommit({ commit: forged, context: {} })).toMatchObject(
              {
                advanced: false,
                refusal: 'invalid',
              },
            )
          },
        })
      })
    })

    test('a member refuses its own external commit', async ({ skip }) => {
      await withGroup({
        size: 2,
        id: 'own-external',
        run: async (group) => {
          if (group.buildExternalCommit == null) {
            skip('the harness cannot build an external commit for this implementation')
            return
          }
          const { did, mls } = memberAt(group.members, 1)
          const { genuine } = await group.buildExternalCommit({
            rejoining: 1,
            forgeAs: memberAt(group.members, 0).did,
          })
          const epoch = await mls.readEpoch()
          expect(await mls.processCommit({ commit: genuine, context: { senderDID: did } })).toEqual(
            expect.objectContaining({
              advanced: false,
              epochBefore: epoch,
              epochAfter: epoch,
              refusal: 'invalid',
            }),
          )
          expect(await mls.readEpoch()).toBe(epoch)
        },
      })
    })

    describe('the recovery round trip', () => {
      for (const scenario of [
        'a recovery exposes its delegated parent and child',
        'a delegated rotation verifies under the delegate key',
        'a delegated rotation signs once',
        'an unusable delegated reply keeps the request until a candidate is built',
        'a delegated signer isolates exposed arrays',
        'a delegated signer refuses a wrong chain',
        'a delegated signer refuses a wrong DID',
        'concurrent delegated signing produces one signature',
        'a discarded recovery cannot sign',
        'a discarded request cannot be applied',
        'an unanchored recovery carries no delegation',
      ]) {
        test(scenario, async () => {
          const anchored = scenario !== 'an unanchored recovery carries no delegation'
          const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(19)).publicKey
          const chainID = deriveChainID(genesisKey)
          const group = await createGroup({
            size: 2,
            id: scenario,
            ...(anchored ? { hub: { genesisKey, initialControllerKey: null } } : {}),
          })
          try {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)
            const requestID = 'delegated-exchange'
            const request = await bob.mls.createRecoveryRequest({ requestID, purpose: 'rejoin' })
            const sealed = await alice.mls.sealGroupInfo(request)
            if (scenario === 'a discarded request cannot be applied') {
              bob.mls.discardRecoveryRequest(requestID)
              bob.mls.discardRecoveryRequest(requestID)
              expect(await bob.mls.applyRecovery({ sealed, requestID })).toBeNull()
              return
            }
            if (
              scenario ===
              'an unusable delegated reply keeps the request until a candidate is built'
            ) {
              const plain = await alice.mls.sealGroupInfo(await group.withoutDelegate(request))
              expect(
                await bob.mls.applyRecovery({ sealed: new Uint8Array([0]), requestID }),
              ).toBeNull()
              expect(await bob.mls.applyRecovery({ sealed: plain, requestID })).toBeNull()
              const usable = await bob.mls.applyRecovery({ sealed, requestID })
              if (usable == null || 'renewalRequired' in usable)
                throw new Error('Missing usable candidate')
              usable.onDiscarded()
              expect(await bob.mls.applyRecovery({ sealed, requestID })).toBeNull()
              const verdict = {
                groupID: group.groupID,
                requestID,
                position: 'position',
                commitDigest: 'digest',
                verdict: 'refused' as const,
                reason: 'invalid' as const,
              }
              const opened = await bob.mls.openRecoveryVerdict({
                requestID,
                sealed: await alice.mls.sealRecoveryVerdict({ request, verdict }),
              })
              expect(opened?.verdict).toEqual(verdict)
              return
            }
            const pending = await bob.mls.applyRecovery({ sealed, requestID })
            if (pending == null || 'renewalRequired' in pending)
              throw new Error('Missing candidate')
            try {
              const transcript = {
                chainID,
                committerDID: bob.did,
                commitTopic: 'A'.repeat(43),
                expectedHead: 'previous-publication',
                publishID: 'delegated-exchange',
              }
              if (!anchored) {
                expect(pending.delegated).toBeNull()
                await expect(pending.signRotation(transcript)).rejects.toThrow(/delegation/i)
                return
              }
              const delegated = pending.delegated
              if (delegated == null) throw new Error('Missing delegation')
              expect(delegated.child).toEqual(
                deriveNodeID({ chainID, publicKey: delegated.childKey }),
              )
              expect(delegated.chainID).toEqual(chainID)
              const delegation = decodeHubStatement(
                decodeSignedHubStatement(delegated.delegation).statement,
              )
              if (delegation.kind !== 'delegation') throw new Error('Expected delegation')
              expect(delegated.parent).toEqual(delegation.parent)
              if (scenario === 'a discarded recovery cannot sign') {
                pending.onDiscarded()
                await expect(pending.signRotation(transcript)).rejects.toThrow()
                return
              }
              if (
                scenario === 'a delegated signer refuses a wrong chain' ||
                scenario === 'a delegated signer refuses a wrong DID'
              ) {
                await expect(
                  pending.signRotation({
                    ...transcript,
                    ...(scenario.endsWith('chain')
                      ? { chainID: new Uint8Array(32) }
                      : { committerDID: alice.did }),
                  }),
                ).rejects.toThrow()
                return
              }
              const original = structuredClone(delegated)
              const expectedTranscript = structuredClone(transcript)
              if (scenario === 'a delegated signer isolates exposed arrays') {
                for (const value of Object.values(delegated))
                  if (value instanceof Uint8Array) value.fill(0)
              }
              const signing = pending.signRotation(transcript)
              if (scenario === 'a delegated signer isolates exposed arrays')
                transcript.chainID.fill(0)
              if (scenario === 'concurrent delegated signing produces one signature') {
                const results = await Promise.allSettled([
                  signing,
                  pending.signRotation(transcript),
                ])
                expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
              }
              const rotation = await signing
              const statement = verifyHubStatement({
                signed: rotation.signed,
                publicKey: delegation.delegateKey,
                kind: 'rotation',
              })
              expect(statement).toEqual({
                kind: 'rotation',
                chainID: original.chainID,
                parent: original.parent,
                epoch: pending.epoch,
                childKey: original.childKey,
                committerDID: bob.did,
                commitTopic: expectedTranscript.commitTopic,
                expectedHead: expectedTranscript.expectedHead,
                publishID: expectedTranscript.publishID,
                handover: null,
              })
              expect(rotation).toEqual({
                epoch: pending.epoch,
                parent: original.parent,
                child: original.child,
                childKey: original.childKey,
                signed: rotation.signed,
                handover: null,
              })
              expect(original.notAfter).toBe(delegation.notAfter)
              expect(original.delegation).toEqual(
                encodeSignedHubStatement(decodeSignedHubStatement(original.delegation)),
              )
              for (const value of [rotation.parent, rotation.child, rotation.childKey])
                value.fill(0)
              expect(
                verifyHubStatement({
                  signed: rotation.signed,
                  publicKey: delegation.delegateKey,
                  kind: 'rotation',
                }),
              ).toEqual(statement)
              await expect(pending.signRotation(transcript)).rejects.toThrow()
              await confirm({
                requester: bob.mls,
                responder: alice.mls,
                pending,
                request,
                requestID,
                transition: {
                  topicID: expectedTranscript.commitTopic,
                  rotation: encodeSignedHubStatement(rotation.signed),
                  handover: null,
                  delegation: original.delegation,
                },
              })
              await pending.onAccepted()
              const candidateKey = await bob.hubEpochKey()
              expect(original.childKey).toEqual(candidateKey.publicKey)
              expect(original.child).toEqual(
                deriveNodeID({ chainID: original.chainID, publicKey: candidateKey.publicKey }),
              )
            } finally {
              pending.onDiscarded()
            }
          } finally {
            await group.dispose?.()
          }
        })
      }

      test('an invalid delegation is refused before binding renewal', async () => {
        const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(19)).publicKey
        const { requester, responder, withoutDelegate } = await params.createBoundRecovery('root', {
          genesisKey,
          initialControllerKey: null,
        })
        const requestID = 'invalid-before-renewal'
        const request = await requester.createRecoveryRequest({ requestID, purpose: 'rejoin' })
        const candidate = await requester.applyRecovery({
          requestID,
          sealed: await responder.sealGroupInfo(request),
        })
        if (candidate == null || 'renewalRequired' in candidate)
          throw new Error('Missing candidate')
        candidate.markBindingUnusable()
        candidate.onDiscarded()
        const replacement = await requester.createRecoveryRequest({ requestID, purpose: 'rejoin' })
        const reply = await responder.sealGroupInfo(await withoutDelegate(replacement))
        expect(await requester.applyRecovery({ requestID, sealed: reply })).toBeNull()
      })

      test('verified requests name their signed identity, group and request without disclosing a private key', async () => {
        await withGroup({
          size: 2,
          id: 'verify-recovery-request',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)
            const request = await bob.mls.createRecoveryRequest({
              purpose: 'rejoin',
              requestID: 'verified-ask',
            })
            expect(await alice.mls.verifyRecoveryRequest(request)).toEqual({
              groupID: group.groupID,
              requestID: 'verified-ask',
              requesterDID: bob.did,
            })
            expect(await alice.mls.verifyRecoveryRequest(new Uint8Array([0]))).toBeNull()
          },
        })
      })
      test.each(['root', 'mbr', 'membership'] as const)(
        'a marked %s replacement binding is not reused after a ratchet or returned again by the host',
        async (binding) => {
          const { requester, responder, ratchet, replaceBinding } =
            await params.createBoundRecovery(binding)
          expect(await requester.prepareRecovery()).toBe('ready')
          const request = await requester.createRecoveryRequest({
            purpose: 'rejoin',
            requestID: 'mark-binding',
          })
          const pending = await requester.applyRecovery({
            sealed: await responder.sealGroupInfo(request),
            requestID: 'mark-binding',
          })
          if (pending == null || 'renewalRequired' in pending) throw new Error('No bound candidate')
          const before = await requester.readEpoch()
          expect(pending.markBindingUnusable()).toBeUndefined()
          expect(pending.markBindingUnusable()).toBeUndefined()
          expect(await requester.readEpoch()).toBe(before)
          expect(await requester.prepareRecovery()).toBe('renewal-required')
          await ratchet()
          expect(await requester.prepareRecovery()).toBe('renewal-required')
          await replaceBinding()
          expect(await requester.prepareRecovery()).toBe('ready')
        },
        30_000,
      )

      if (params.lowerEpochRecovery != null)
        test.each(['below', 'at'] as const)(
          'a recovery reply is screened at the access floor: %s',
          async (where) => {
            const { requester, responder, ratchet } = await params.createBoundRecovery()
            const helperEpoch = await responder.readEpoch()
            const floor = helperEpoch + (where === 'below' ? 2 : 1)
            while ((await requester.readEpoch()) < floor) await ratchet()
            const requestID = 'epoch-floor'
            const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
            const pending = await requester.applyRecovery({
              requestID,
              sealed: await responder.sealGroupInfo(request),
            })
            if (where === 'below' && params.lowerEpochRecovery === 'refused') {
              expect(pending).toBeNull()
              return
            }
            if (pending == null || 'renewalRequired' in pending)
              throw new Error('Missing floor candidate')
            expect(pending.epoch).toBe(helperEpoch + 1)
            const commitDigest = toB64U(sha256(pending.commit))
            await pending.confirmationKey({ position: 'floor', commitDigest })
            await responder.processCommit({ commit: pending.commit, context: {} })
            const confirmed = await responder.confirmationKey({ position: 'floor', commitDigest })
            const verified = await responder.verifyRecoveryRequest(request)
            if (verified == null) throw new Error('Missing verified request')
            const sealed = await responder.sealRecoveryVerdict({
              request,
              verdict: {
                groupID: verified.groupID,
                requestID,
                position: 'floor',
                commitDigest,
                verdict: 'confirmed',
                epoch: pending.epoch,
                tag: encodeMultibase(
                  hmac(sha256, confirmed.key, new TextEncoder().encode(requestID)),
                ),
              },
            })
            confirmed.key.fill(0)
            const opened = await requester.openRecoveryVerdict({ sealed, requestID })
            if (opened == null) throw new Error('Missing confirmation')
            expect(await pending.judgeVerdict(opened)).toBe('authoritative')
            await pending.onAccepted()
            const installed = await requester.recoveryInstallState({
              commitDigest,
              epoch: pending.epoch,
              label: 'epoch-floor',
            })
            expect(installed.kind).toBe('current')
            if (installed.kind === 'current') installed.exported.secret.fill(0)
          },
        )

      test.each([false, true])('a request that asks everyone says so: %s', async (asksEveryone) => {
        const { requester, responder } = await params.createBoundRecovery()
        const request = await requester.createRecoveryRequest({
          purpose: 'rejoin',
          requestID: 'everyone',
          ...(asksEveryone ? { asksEveryone: true as const } : {}),
        })
        const verified = await responder.verifyRecoveryRequest(request)
        expect(verified?.asksEveryone).toBe(asksEveryone ? true : undefined)
      })

      test.each([false, true])(
        'an unusable reply does not use up the request: anchored %s',
        async (anchored) => {
          const hub = anchored
            ? {
                genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(19)).publicKey,
                initialControllerKey: null,
              }
            : undefined
          const { requester, responder } = await params.createBoundRecovery('root', hub)
          const requestID = 'multiple-replies'
          const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
          expect(
            await requester.applyRecovery({ requestID, sealed: new Uint8Array([0]) }),
          ).toBeNull()
          const pending = await requester.applyRecovery({
            requestID,
            sealed: await responder.sealGroupInfo(request),
          })
          expect(pending).not.toBeNull()
          if (pending == null || 'renewalRequired' in pending)
            throw new Error('Missing second reply candidate')
          expect(pending.delegated != null).toBe(anchored)
          pending.onDiscarded()
        },
      )

      test.each(['installed', 'later commit', 'another recovery'] as const)(
        'an installed recovery is recognised: %s',
        async (after) => {
          const { requester, responder, buildManagementCommit } = await params.createBoundRecovery()
          const requestID = 'install-receipt'
          const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
          const pending = await requester.applyRecovery({
            requestID,
            sealed: await responder.sealGroupInfo(request),
          })
          if (pending == null || 'renewalRequired' in pending)
            throw new Error('No recovery candidate')
          const query = {
            commitDigest: toB64U(sha256(pending.commit)),
            epoch: pending.epoch,
            label: 'app-receipt',
          }
          expect(await requester.recoveryInstallState(query)).toEqual({
            kind: 'absent',
            isCertain: true,
          })
          await responder.processCommit({ commit: pending.commit, context: {} })
          await confirm({ requester, responder, pending, request, requestID, applied: true })
          await pending.onAccepted()
          const current = await requester.recoveryInstallState(query)
          expect(current.kind).toBe('current')
          if (current.kind === 'current') {
            expect(current.exported.epoch).toBe(pending.epoch)
            expect(current.exported.secret).toHaveLength(32)
            current.exported.secret.fill(0)
          }
          expect(
            await requester.recoveryInstallState({
              ...query,
              commitDigest: toB64U(new Uint8Array(32)),
            }),
          ).toEqual({ kind: 'absent', isCertain: true })
          if (after === 'later commit') {
            const built = await buildManagementCommit('log')
            await requester.processCommit({ commit: built.commit, context: built.context })
          } else if (after === 'another recovery') {
            const secondID = 'install-receipt-next'
            const secondRequest = await requester.createRecoveryRequest({
              purpose: 'rejoin',
              requestID: secondID,
            })
            const second = await requester.applyRecovery({
              requestID: secondID,
              sealed: await responder.sealGroupInfo(secondRequest),
            })
            if (second == null || 'renewalRequired' in second)
              throw new Error('No second candidate')
            await confirm({
              requester,
              responder,
              pending: second,
              request: secondRequest,
              requestID: secondID,
            })
            await second.onAccepted()
            const result = await requester.recoveryInstallState({
              ...query,
              epoch: second.epoch,
              commitDigest: toB64U(sha256(second.commit)),
            })
            expect(result.kind).toBe('current')
            if (result.kind === 'current') result.exported.secret.fill(0)
          }
          if (after !== 'installed')
            expect(await requester.recoveryInstallState(query)).toEqual({ kind: 'overtaken' })
        },
      )

      test.each(['mbr', 'membership'] as const)(
        'an admitted %s leaf recovers with its binding',
        async (binding) => {
          const { requester, requesterDID, responder } = await params.createBoundRecovery(binding)
          expect(dids(await responder.rosterEntries())).toContain(requesterDID)
          expect(await requester.prepareRecovery()).toBe('ready')
          const request = await requester.createRecoveryRequest({
            purpose: 'rejoin',
            requestID: 'member-binding',
          })
          const pending = await requester.applyRecovery({
            sealed: await responder.sealGroupInfo(request),
            requestID: 'member-binding',
          })
          if (pending == null || 'renewalRequired' in pending) throw new Error('No bound candidate')
          expect(
            await responder.processCommit({ commit: pending.commit, context: {} }),
          ).toMatchObject({
            advanced: true,
          })
          await confirm({
            requester,
            responder,
            pending,
            request,
            requestID: 'member-binding',
            applied: true,
          })
          await pending.onAccepted()
          expect(await requester.readEpoch()).toBe(await responder.readEpoch())
          expect(dids(await requester.rosterEntries())).toContain(requesterDID)
          expect(await requester.prepareRecovery()).toBe('ready')
        },
      )

      test.each(['log', 'deny'] as const)(
        'a management %s entry advances the authenticated ledger',
        async (op) => {
          const { requester, buildManagementCommit, buildAdmission } =
            await params.createBoundAdmission()
          const before = await requester.readEpoch()
          const previousLedger = await requester.getLedger()
          const built = await buildManagementCommit(op)
          expect(built.entries.length).toBeGreaterThan(0)
          expect(
            await requester.processCommit({ commit: built.commit, context: built.context }),
          ).toMatchObject({
            advanced: true,
            epochBefore: before,
            epochAfter: before + 1,
          })
          expect(await requester.getLedger()).toEqual([...previousLedger, ...built.entries])
          expect(await requester.getLedger()).toEqual(expect.arrayContaining(built.entries))
          const roster = await requester.rosterEntries()
          const ledger = await requester.getLedger()
          const admission = await buildAdmission(op === 'log' ? 'unavailable' : 'effective')
          expect(
            await requester.processCommit({ commit: admission.commit, context: admission.context }),
          ).toMatchObject(
            op === 'log' ? { advanced: true } : { advanced: false, refusal: 'invalid' },
          )
          if (op === 'deny') {
            expect(await requester.readEpoch()).toBe(before + 1)
            expect(await requester.rosterEntries()).toEqual(roster)
            expect(await requester.getLedger()).toEqual(ledger)
          }
        },
      )

      test('recovery refuses a stale reply that drops a known denial', async () => {
        const { requester, responder, buildManagementCommit, buildAdmission } =
          await params.createBoundAdmission()
        expect(await requester.prepareRecovery()).toBe('ready')
        const request = await requester.createRecoveryRequest({
          purpose: 'rejoin',
          requestID: 'retain-denial',
        })
        const staleReply = await responder.sealGroupInfo(request)
        const fresh = await requester.applyRecovery({
          sealed: staleReply,
          requestID: 'retain-denial',
        })
        expect(fresh).not.toBeNull()
        expect(fresh).not.toHaveProperty('renewalRequired')
        const denial = await buildManagementCommit('deny')
        expect(
          await requester.processCommit({ commit: denial.commit, context: denial.context }),
        ).toMatchObject({
          advanced: true,
        })
        const epoch = await requester.readEpoch()
        const roster = await requester.rosterEntries()
        const ledger = await requester.getLedger()
        const admission = await buildAdmission('effective')
        expect(
          await requester.processCommit({ commit: admission.commit, context: admission.context }),
        ).toMatchObject({
          advanced: false,
          refusal: 'invalid',
        })

        expect(
          await requester.applyRecovery({ sealed: staleReply, requestID: 'retain-denial' }),
        ).toBeNull()
        expect(
          await requester.processCommit({ commit: admission.commit, context: admission.context }),
        ).toMatchObject({
          advanced: false,
          refusal: 'invalid',
        })
        expect(await requester.readEpoch()).toBe(epoch)
        expect(await requester.rosterEntries()).toEqual(roster)
        expect(await requester.getLedger()).toEqual(ledger)
      })

      test("another member's incarnation is refused on membership admission", async () => {
        const { requester, buildAdmission } = await params.createBoundAdmission('membership')
        const epoch = await requester.readEpoch()
        const roster = await requester.rosterEntries()
        const ledger = await requester.getLedger()
        const admission = await buildAdmission('foreign')
        expect(
          await requester.processCommit({ commit: admission.commit, context: admission.context }),
        ).toMatchObject({
          advanced: false,
          refusal: 'binding',
        })
        expect(await requester.readEpoch()).toBe(epoch)
        expect(await requester.rosterEntries()).toEqual(roster)
        expect(await requester.getLedger()).toEqual(ledger)
      })

      test('a long-form denial refuses short-form admission', async () => {
        const { requester, denialAliases, buildManagementCommit, buildAdmission } =
          await params.createBoundAdmission()
        expect(denialAliases.long).toMatch(/^did:peer:4/)
        expect(denialAliases.long.startsWith(`${denialAliases.short}:`)).toBe(true)
        const denial = await buildManagementCommit('deny-alias')
        expect(
          await requester.processCommit({ commit: denial.commit, context: denial.context }),
        ).toMatchObject({
          advanced: true,
        })
        const epoch = await requester.readEpoch()
        const roster = await requester.rosterEntries()
        const ledger = await requester.getLedger()
        const admission = await buildAdmission('effective')
        expect(
          await requester.processCommit({ commit: admission.commit, context: admission.context }),
        ).toMatchObject({
          advanced: false,
          refusal: 'invalid',
        })
        expect(await requester.readEpoch()).toBe(epoch)
        expect(await requester.rosterEntries()).toEqual(roster)
        expect(await requester.getLedger()).toEqual(ledger)
        expect(dids(await requester.rosterEntries())).not.toContain(denialAliases.short)
      })

      test.each(['mbr', 'membership'] as const)(
        'a removed %s member root is refused on recovery from a stale handle',
        async (binding) => {
          const { requester, responder, buildManagementCommit } =
            await params.createBoundRecovery(binding)
          expect(await requester.prepareRecovery()).toBe('ready')
          await buildManagementCommit('remove')
          const epoch = await requester.readEpoch()
          const roster = await requester.rosterEntries()
          const ledger = await requester.getLedger()
          const request = await requester.createRecoveryRequest({
            purpose: 'rejoin',
            requestID: 'removed-root',
          })
          if (binding === 'membership') {
            await expect(responder.sealGroupInfo(request)).rejects.toThrow()
            await expect(responder.sealLedger(request)).rejects.toThrow()
          } else {
            const sealed = await responder.sealGroupInfo(request)
            const candidate = await requester.applyRecovery({ sealed, requestID: 'removed-root' })
            expect(candidate == null || 'renewalRequired' in candidate).toBe(true)
          }
          expect(await requester.readEpoch()).toBe(epoch)
          expect(await requester.rosterEntries()).toEqual(roster)
          expect(await requester.getLedger()).toEqual(ledger)
        },
      )

      test.each(['mbr', 'membership'] as const)(
        'a removed %s member root is refused on a received external commit',
        async (binding) => {
          const { responder, buildManagementCommit, buildRecoveryCommit } =
            await params.createBoundRecovery(binding)
          await buildManagementCommit('remove')
          const epoch = await responder.readEpoch()
          const roster = await responder.rosterEntries()
          const ledger = await responder.getLedger()
          const recovery = await buildRecoveryCommit()
          expect(
            await responder.processCommit({ commit: recovery.commit, context: recovery.context }),
          ).toMatchObject({
            advanced: false,
            refusal: 'binding',
          })
          expect(await responder.readEpoch()).toBe(epoch)
          expect(await responder.rosterEntries()).toEqual(roster)
          expect(await responder.getLedger()).toEqual(ledger)
        },
      )

      test.each(['removed', 'unavailable'] as const)(
        'a %s member root is refused on admission',
        async (authority) => {
          const { requester, buildManagementCommit, buildAdmission } =
            await params.createBoundAdmission()
          if (authority === 'removed') {
            const removal = await buildManagementCommit('remove')
            expect(
              await requester.processCommit({ commit: removal.commit, context: removal.context }),
            ).toMatchObject({
              advanced: true,
            })
          }
          const epoch = await requester.readEpoch()
          const roster = await requester.rosterEntries()
          const ledger = await requester.getLedger()
          const admission = await buildAdmission(authority)
          expect(
            await requester.processCommit({ commit: admission.commit, context: admission.context }),
          ).toMatchObject({
            advanced: false,
            refusal: 'binding',
          })
          expect(await requester.readEpoch()).toBe(epoch)
          expect(await requester.rosterEntries()).toEqual(roster)
          expect(await requester.getLedger()).toEqual(ledger)
        },
      )
      test('a pending exporter on another lineage at the same epoch does not match', async () => {
        await withGroup({
          size: 2,
          id: 'confirmation-lineage',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)
            const first = await bob.mls.applyRecovery({
              sealed: await alice.mls.sealGroupInfo(
                await bob.mls.createRecoveryRequest({ purpose: 'rejoin', requestID: 'one' }),
              ),
              requestID: 'one',
            })
            const second = await bob.mls.applyRecovery({
              sealed: await alice.mls.sealGroupInfo(
                await bob.mls.createRecoveryRequest({ purpose: 'rejoin', requestID: 'two' }),
              ),
              requestID: 'two',
            })
            if (
              first == null ||
              'renewalRequired' in first ||
              second == null ||
              'renewalRequired' in second
            )
              throw new Error('No pending recovery')
            expect(
              (await alice.mls.processCommit({ commit: first.commit, context: {} })).advanced,
            ).toBe(true)
            expect(first.commit).not.toEqual(second.commit)
            const tuple = { position: 'position', commitDigest: 'digest' }
            const other = await second.confirmationKey(tuple)
            const held = await alice.mls.confirmationKey(tuple)
            expect(held.epoch).toBe(second.epoch)
            expect(held.key).not.toEqual(other)
          },
        })
      })

      test('pending exporter agrees with survivors without adopting, and acceptance is idempotent', async () => {
        await withGroup({
          size: 2,
          id: 'confirmation-exporter',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)
            const before = await bob.mls.readEpoch()
            const request = await bob.mls.createRecoveryRequest({
              purpose: 'rejoin',
              requestID: 'confirm',
            })
            const pending = await bob.mls.applyRecovery({
              sealed: await alice.mls.sealGroupInfo(request),
              requestID: 'confirm',
            })
            if (pending == null || 'renewalRequired' in pending)
              throw new Error('No pending recovery')
            const deriving = pending.confirmationKey({
              position: 'position',
              commitDigest: 'digest',
            })
            pending.markBindingUnusable()
            expect(await bob.mls.prepareRecovery()).toBe('ready')
            await expect(
              pending.confirmationKey({ position: 'other', commitDigest: 'digest' }),
            ).rejects.toThrow()
            const key = await deriving
            expect(key).toHaveLength(32)
            expect(await bob.mls.readEpoch()).toBe(before)
            expect(pending.epoch).toBe((await alice.mls.readEpoch()) + 1)
            const result = await alice.mls.processCommit({ commit: pending.commit, context: {} })
            expect(result.advanced).toBe(true)
            expect(
              await alice.mls.confirmationKey({ position: 'position', commitDigest: 'digest' }),
            ).toEqual({
              epoch: pending.epoch,
              key,
            })
            expect(
              (await alice.mls.confirmationKey({ position: 'position', commitDigest: 'other' }))
                .key,
            ).not.toEqual(key)
            expect(
              (await alice.mls.confirmationKey({ position: 'other', commitDigest: 'digest' })).key,
            ).not.toEqual(key)
            await confirm({
              requester: bob.mls,
              responder: alice.mls,
              pending,
              request,
              requestID: 'confirm',
              applied: true,
              position: 'position',
              commitDigest: 'digest',
            })
            await pending.onAccepted()
            await pending.onAccepted()
            expect(await bob.mls.readEpoch()).toBe(pending.epoch)
          },
        })
      })
      const { createRefusedRecovery } = params
      test.skipIf(createRefusedRecovery == null)('a final refusal is kept', async () => {
        if (createRefusedRecovery == null) throw new Error('Missing refused recovery')
        const { requester, responder, pending } = await createRefusedRecovery()
        const before = await requester.readEpoch()
        expect(await responder.readEpoch()).toBe(pending.epoch)
        const attempts = await Promise.allSettled([pending.onAccepted(), pending.onAccepted()])
        attempts.push(...(await Promise.allSettled([pending.onAccepted()])))
        expect(
          attempts.map(
            (attempt) =>
              attempt.status === 'rejected' &&
              HubChainErrors.isDirect(attempt.reason, 'RECOVERY_CANDIDATE_REFUSED'),
          ),
        ).toEqual([true, true, true])
        expect(await requester.readEpoch()).toBe(before)
        expect(() => pending.onDiscarded()).not.toThrow()
        await expect(pending.onAccepted()).rejects.toMatchObject({
          reason: 'RECOVERY_CANDIDATE_REFUSED',
        })
        expect(await requester.readEpoch()).toBe(before)
      })
      test('sealed verdicts retain request keys, separate domains and bind the complete tuple', async () => {
        await withGroup({
          size: 2,
          id: 'verdict-contract',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)
            const request = await bob.mls.createRecoveryRequest({
              purpose: 'rejoin',
              requestID: 'verdict',
            })
            const reply = await alice.mls.sealGroupInfo(request)
            const pending = await bob.mls.applyRecovery({ sealed: reply, requestID: 'verdict' })
            if (pending == null || 'renewalRequired' in pending)
              throw new Error('No pending recovery')
            await pending.confirmationKey({ position: 'position', commitDigest: 'digest' })
            const verdict: ConformanceRecoveryVerdict = {
              groupID: group.groupID,
              requestID: 'verdict',
              position: 'position',
              commitDigest: 'digest',
              verdict: 'refused',
              reason: 'policy',
            }
            const sealed = await alice.mls.sealRecoveryVerdict({ request, verdict })
            const opened = await bob.mls.openRecoveryVerdict({ sealed, requestID: 'verdict' })
            expect(opened).toEqual({ signer: alice.did, verdict })
            expect(await bob.mls.openRecoveryVerdict({ sealed, requestID: 'verdict' })).toEqual(
              opened,
            )
            expect(await bob.mls.openRecoveryVerdict({ sealed, requestID: 'other' })).toBeNull()
            expect(
              await bob.mls.openRecoveryVerdict({ sealed: reply, requestID: 'verdict' }),
            ).toBeNull()
            expect(await bob.mls.openSealedLedger({ sealed, requestID: 'verdict' })).toBeNull()
            if (opened == null) throw new Error('No opened verdict')
            expect(await pending.judgeVerdict(opened)).toBe('authoritative')
            expect(await pending.judgeVerdict({ ...opened, signer: 'did:peer:unknown' })).toBe(
              'advisory',
            )
            expect(
              await pending.judgeVerdict({ ...opened, verdict: { ...verdict, position: 'other' } }),
            ).toBe('advisory')
          },
        })
      })

      test.each([
        { verdict: 'unknown' },
        { verdict: 'refused', reason: 'unknown' },
        { verdict: 'refused' },
        { verdict: 'confirmed', epoch: -1, tag: 'tag' },
        { verdict: 'confirmed', epoch: 1.5, tag: 'tag' },
        { verdict: 'confirmed', epoch: 0, tag: 42 },
        { verdict: 'superseded', position: '' },
        { verdict: 'superseded', commitDigest: 42 },
      ])('malformed sealed verdicts are refused: %j', async (change) => {
        await withGroup({
          size: 2,
          id: 'malformed-verdict',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)
            const request = await bob.mls.createRecoveryRequest({
              purpose: 'rejoin',
              requestID: 'malformed',
            })
            const verdict = {
              groupID: group.groupID,
              requestID: 'malformed',
              position: 'position',
              commitDigest: 'digest',
              ...change,
            }
            const sealed = await group.sealVerdictPayload({ member: 0, request, verdict })
            expect(await bob.mls.openRecoveryVerdict({ sealed, requestID: 'malformed' })).toBeNull()
            await expect(
              alice.mls.sealRecoveryVerdict({
                request,
                verdict: verdict as ConformanceRecoveryVerdict,
              }),
            ).rejects.toThrow()
          },
        })
      })

      test('a member answers another member, and the reply rebuilds a rejoin', async () => {
        await withGroup({
          size: 2,
          id: 'recovery-round-trip',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)

            const epochBefore = await bob.mls.readEpoch()
            expect(await bob.mls.prepareRecovery()).toBe('ready')
            expect(await bob.mls.readEpoch()).toBe(epochBefore)
            const request = await bob.mls.createRecoveryRequest({
              purpose: 'rejoin',
              requestID: 'req-1',
            })
            const sealed = await alice.mls.sealGroupInfo(request)
            const pending = await bob.mls.applyRecovery({ sealed, requestID: 'req-1' })

            if (pending == null || 'renewalRequired' in pending)
              throw new Error('applyRecovery returned no pending commit')
            expect(pending.commit).toBeInstanceOf(Uint8Array)
            expect(pending.commit.length).toBeGreaterThan(0)
          },
        })
      })

      test('a responder that has applied a removal refuses the removed member', async () => {
        await withGroup({
          size: 2,
          id: 'recovery-refuses-removed',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)

            const removal = await group.buildCommit({ removes: 1 })
            expect(
              await alice.mls.processCommit({ commit: removal.commit, context: removal.context }),
            ).toMatchObject({
              advanced: true,
            })
            expect(dids(await alice.mls.rosterEntries())).not.toContain(bob.did)

            const request = await bob.mls.createRecoveryRequest({
              purpose: 'rejoin',
              requestID: 'req-removed',
            })
            await expect(alice.mls.sealGroupInfo(request)).rejects.toThrow()
          },
        })
      })

      test('a reply minted for another request does not open', async () => {
        await withGroup({
          size: 2,
          id: 'recovery-wrong-request',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)

            const request = await bob.mls.createRecoveryRequest({
              purpose: 'rejoin',
              requestID: 'req-a',
            })
            const sealed = await alice.mls.sealGroupInfo(request)

            await expect(
              bob.mls.applyRecovery({ sealed, requestID: 'req-b' }).catch(() => null),
            ).resolves.toBeNull()
          },
        })
      })

      test('the recovery secret does not move with the epoch', async () => {
        await withGroup({
          size: 2,
          id: 'recovery-secret-stable',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const before = await alice.mls.exportRecoverySecret()
            const commit = await group.buildCommit()
            await alice.mls.processCommit({ commit: commit.commit, context: commit.context })
            expect(await alice.mls.exportRecoverySecret()).toEqual(before)
          },
        })
      })
    })

    describe('the ledger gather', () => {
      test('a member seals its whole ordered ledger to another member, who opens it', async () => {
        await withGroup({
          size: 2,
          id: 'ledger-round-trip',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)

            const request = await bob.mls.createRecoveryRequest({
              purpose: 'ledger',
              requestID: 'gather-1',
            })
            const sealed = await alice.mls.sealLedger(request)
            const opened = await bob.mls.openSealedLedger({ sealed, requestID: 'gather-1' })

            expect(opened).toEqual(await alice.mls.getLedger())
          },
        })
      })

      test('a responder that has applied a removal refuses to seal its ledger', async () => {
        await withGroup({
          size: 2,
          id: 'ledger-refuses-removed',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)

            const removal = await group.buildCommit({ removes: 1 })
            await alice.mls.processCommit({ commit: removal.commit, context: removal.context })

            const request = await bob.mls.createRecoveryRequest({
              purpose: 'ledger',
              requestID: 'gather-removed',
            })
            await expect(alice.mls.sealLedger(request)).rejects.toThrow()
          },
        })
      })

      test('opening one reply does not prevent opening the next', async () => {
        await withGroup({
          size: 3,
          id: 'ledger-two-replies',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)
            const carol = memberAt(group.members, 2)

            const request = await carol.mls.createRecoveryRequest({
              purpose: 'ledger',
              requestID: 'gather-many',
            })
            const fromAlice = await alice.mls.sealLedger(request)
            const fromBob = await bob.mls.sealLedger(request)

            expect(
              await carol.mls.openSealedLedger({ sealed: fromAlice, requestID: 'gather-many' }),
            ).not.toBeNull()
            expect(
              await carol.mls.openSealedLedger({ sealed: fromBob, requestID: 'gather-many' }),
            ).not.toBeNull()
          },
        })
      })

      test('a reply sealed for another request does not open', async () => {
        await withGroup({
          size: 2,
          id: 'ledger-wrong-request',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)

            const request = await bob.mls.createRecoveryRequest({
              purpose: 'ledger',
              requestID: 'gather-a',
            })
            const sealed = await alice.mls.sealLedger(request)
            await expect(
              bob.mls.openSealedLedger({ sealed, requestID: 'gather-b' }).catch(() => null),
            ).resolves.toBeNull()
          },
        })
      })

      test('bootstrapLedger refuses a ledger that does not fold to the head this handle attests to', async () => {
        await withGroup({
          size: 2,
          id: 'ledger-head-check',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)

            const honest = await alice.mls.getLedger()
            if (honest.length === 0) {
              expect(await bob.mls.getLedger()).toEqual([])
              return
            }

            await expect(bob.mls.bootstrapLedger(honest.slice(0, -1))).rejects.toThrow()

            await expect(bob.mls.bootstrapLedger(honest)).resolves.toBeUndefined()
            expect(await bob.mls.getLedger()).toEqual(honest)
          },
        })
      })

      test('reports completeness against the head the handle carries', async () => {
        await withGroup({
          size: 2,
          id: 'ledger-complete',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            expect(await alice.mls.isLedgerComplete()).toBe(true)
          },
        })
      })
    })
  })
}
