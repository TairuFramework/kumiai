import {
  deriveChainID,
  deriveNodeID,
  hubKeyPairFromSeed,
  type SignedHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import { describe, expect, test } from 'vitest'

import type { ConformanceHubAnchorKeys } from './group-mls.js'

export type ConformanceUnwrapResult = { payload: Uint8Array; senderDID: string; epoch: number }

export type ConformanceGroupCryptoExportSecretParams = {
  label: string
  length?: number
}

export type ConformanceGroupCryptoWrapParams = {
  bytes: Uint8Array
  aad?: Uint8Array
}

export type ConformanceGroupCryptoUnwrapParams = {
  bytes: Uint8Array
  expectedAAD?: Uint8Array
}

export type ConformanceHubEpochKey = { epoch: number; publicKey: Uint8Array }
export type ConformanceHubEpochSignature = {
  epoch: number
  node: Uint8Array
  signed: SignedHubStatement
}
export type ConformanceSignHubProofParams = {
  audience: string
  requesterDID: string
  chainID: Uint8Array
  issuedAt: number
}
export type ConformanceSignHubDelegationParams = {
  chainID: Uint8Array
  delegateKey: Uint8Array
  requesterDID: string
  notAfter: number
  nonce: Uint8Array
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
}

export type ConformanceGroupCrypto = {
  hubAnchor: () => Promise<ConformanceHubAnchorKeys | null>
  hubEpochKey: () => Promise<ConformanceHubEpochKey>
  signHubProof: (params: ConformanceSignHubProofParams) => Promise<ConformanceHubEpochSignature>
  signHubDelegation: (
    params: ConformanceSignHubDelegationParams,
  ) => Promise<ConformanceHubEpochSignature>
  epoch: () => number
  exportSecret: (
    params: ConformanceGroupCryptoExportSecretParams,
  ) => { secret: Uint8Array; epoch: number } | Promise<{ secret: Uint8Array; epoch: number }>
  wrap: (params: ConformanceGroupCryptoWrapParams) => Uint8Array | Promise<Uint8Array>
  unwrap: (
    params: ConformanceGroupCryptoUnwrapParams,
  ) => ConformanceUnwrapResult | Promise<ConformanceUnwrapResult>
  frameAAD: (bytes: Uint8Array) => Uint8Array | null
  frameEpoch: (bytes: Uint8Array) => number | null
  sealEntries: (
    bytes: Uint8Array,
  ) => { sealed: Uint8Array; epoch: number } | Promise<{ sealed: Uint8Array; epoch: number }>
  openEntries: (sealed: Uint8Array) => Uint8Array | Promise<Uint8Array>
}

export type ConformanceCryptoMember = {
  did: string
  crypto: ConformanceGroupCrypto
}

export type ConformanceCryptoGroup = {
  members: Array<ConformanceCryptoMember>
  setEpochHintOffset: (offset: number) => void
  removeMember: (index: number) => Promise<void>
  rotate: (transcript: ConformanceRotationTranscript) => Promise<ConformanceSignedRotation>
  advance: () => Promise<void>
  dispose?: () => void | Promise<void>
}

export type GroupCryptoConformanceParamsCreateGroupParams = {
  size: number
  id: string
  hub?: boolean
}

export type GroupCryptoConformanceParams = {
  label: string
  createGroup: (
    params: GroupCryptoConformanceParamsCreateGroupParams,
  ) => Promise<ConformanceCryptoGroup>
}

function memberAt(members: Array<ConformanceCryptoMember>, index: number): ConformanceCryptoMember {
  const member = members[index]
  if (member == null) throw new Error(`the harness returned no member at index ${index}`)
  return member
}

const utf8 = new TextEncoder()
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

const HUB_EPOCH_KEY_LABEL = 'kumiai/hub-epoch-key/v1'
const CHAIN_ID = deriveChainID(hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey)
const COMMIT_TOPIC = 'LiTQjqTW12dPAFIn-qCKZmdtAsWTVu4hKI6VeJ5-W6c'

const EXPORT_LABEL_A = 'kumiai/conformance/export-a'
const EXPORT_LABEL_B = 'kumiai/conformance/export-b'

async function refuses(call: () => unknown): Promise<void> {
  await expect(
    (async () => {
      return await call()
    })(),
  ).rejects.toThrow()
}

async function opened(
  crypto: ConformanceGroupCrypto,
  bytes: Uint8Array,
): Promise<ConformanceUnwrapResult> {
  return await crypto.unwrap({ bytes })
}

export function testGroupCryptoConformance(params: GroupCryptoConformanceParams): void {
  const { label, createGroup } = params

  type WithGroupParams = {
    size: number
    id: string
    hub?: boolean
    run: (group: ConformanceCryptoGroup) => Promise<void>
  }

  const withGroup = async ({ size, id, hub, run }: WithGroupParams): Promise<void> => {
    const group = await createGroup({ size, id, hub })
    try {
      await run(group)
    } finally {
      await group.dispose?.()
    }
  }

  describe(`GroupCrypto conformance — ${label}`, () => {
    test('local hub anchor lookup returns isolated keys or null', async () => {
      for (const hub of [false, true]) {
        await withGroup({
          size: 1,
          id: 'local-hub-anchor',
          hub,
          run: async (group) => {
            const crypto = memberAt(group.members, 0).crypto
            const anchor = await crypto.hubAnchor()
            if (!hub) expect(anchor).toBeNull()
            else {
              expect(anchor?.genesisKey).toEqual(
                hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey,
              )
              const expected = structuredClone(anchor)
              anchor?.genesisKey.fill(0)
              anchor?.initialControllerKey?.fill(0)
              expect(await crypto.hubAnchor()).toEqual(expected)
            }
          },
        })
      }
    })
    test('locked results and frame refusals ignore a lagging or leading epoch hint', async () => {
      await withGroup({
        size: 3,
        id: 'lying-epoch-hint',
        run: async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)
          const carol = memberAt(group.members, 2)
          const baseline = await alice.crypto.exportSecret({ label: EXPORT_LABEL_A })
          const epoch = baseline.epoch
          const bytes = utf8.encode('locked epoch')
          for (const offset of [0, -1, 1]) {
            group.setEpochHintOffset(offset)
            expect(await alice.crypto.exportSecret({ label: EXPORT_LABEL_A })).toEqual(baseline)
            const { sealed, epoch: sealedAt } = await alice.crypto.sealEntries(bytes)
            expect(sealedAt).toBe(epoch)
            expect(await bob.crypto.openEntries(sealed)).toEqual(bytes)
            const frame = await alice.crypto.wrap({ bytes })
            expect(await bob.crypto.unwrap({ bytes: frame })).toMatchObject({
              payload: bytes,
              senderDID: alice.did,
              epoch,
            })
          }
          group.setEpochHintOffset(0)
          const oldFrame = await carol.crypto.wrap({ bytes })
          await group.removeMember(2)
          const newEpoch = (await alice.crypto.exportSecret({ label: EXPORT_LABEL_A })).epoch
          const newFrame = await alice.crypto.wrap({ bytes })
          for (const offset of [0, -1, 1]) {
            group.setEpochHintOffset(offset)
            for (const [reader, frame, frameEpoch, handleEpoch] of [
              [alice.crypto, oldFrame, epoch, newEpoch],
              [carol.crypto, newFrame, newEpoch, epoch],
            ] as const) {
              await expect(
                Promise.resolve().then(() => reader.unwrap({ bytes: frame })),
              ).rejects.toMatchObject({
                name: 'FrameEpochError',
                reason: 'FRAME_EPOCH_MISMATCH',
                frameEpoch,
                handleEpoch,
              })
            }
          }
        },
      })
    }, 30_000)

    describe('hub epoch key', () => {
      for (const hub of [false, true]) {
        for (const kind of ['proof', 'delegation', 'rotation'] as const) {
          test(`refuses ${kind} for ${hub ? 'a foreign chain' : 'an unanchored group'}`, async () => {
            await withGroup({
              size: 2,
              id: `hub-refusal-${kind}-${hub}`,
              hub,
              run: async (group) => {
                const alice = memberAt(group.members, 0)
                const chainID = hub ? new Uint8Array(32) : CHAIN_ID
                await refuses(() => {
                  if (kind === 'proof')
                    return alice.crypto.signHubProof({
                      chainID,
                      audience: 'hub',
                      requesterDID: alice.did,
                      issuedAt: 123,
                    })
                  if (kind === 'delegation')
                    return alice.crypto.signHubDelegation({
                      chainID,
                      delegateKey: hubKeyPairFromSeed(new Uint8Array(32).fill(8)).publicKey,
                      requesterDID: alice.did,
                      notAfter: 456,
                      nonce: new Uint8Array(32),
                    })
                  return group.rotate({
                    chainID,
                    committerDID: alice.did,
                    commitTopic: COMMIT_TOPIC,
                    expectedHead: null,
                    publishID: 'refused',
                  })
                })
              },
            })
          })
        }
      }

      test('every member at an epoch holds one key, the epoch hint cannot move it, and a removal moves it for survivors only', async () => {
        await withGroup({
          size: 3,
          id: 'hub-key-members',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)
            const carol = memberAt(group.members, 2)
            const before = await alice.crypto.hubEpochKey()
            expect(before.publicKey).toHaveLength(32)
            expect(await bob.crypto.hubEpochKey()).toEqual(before)
            expect(await carol.crypto.hubEpochKey()).toEqual(before)
            for (const offset of [-1, 1]) {
              group.setEpochHintOffset(offset)
              expect(await alice.crypto.hubEpochKey()).toEqual(before)
            }
            group.setEpochHintOffset(0)
            await group.removeMember(2)
            const after = await alice.crypto.hubEpochKey()
            expect(after.epoch).toBe(before.epoch + 1)
            expect(after.publicKey).not.toEqual(before.publicKey)
            expect(await bob.crypto.hubEpochKey()).toEqual(after)
            expect(await carol.crypto.hubEpochKey()).toEqual(before)
          },
        })
      })

      test.each([
        HUB_EPOCH_KEY_LABEL,
        'kumiai/ledger-entries/v1',
        'kumiai/tunnel/',
        'kumiai/tunnel/v1/seal-key',
        'kumiai/tunnel/v2/unknown',
      ])('exportSecret refuses reserved label %s at any length', async (label) => {
        await withGroup({
          size: 3,
          id: 'hub-key-reserved',
          run: async ({ members }) => {
            for (const member of members) {
              for (const length of [undefined, 16, 32, 64]) {
                await refuses(() => member.crypto.exportSecret({ label, length }))
              }
            }
          },
        })
      })

      test("a proof and a delegation verify under the signer's epoch key and stop verifying after a commit", async () => {
        await withGroup({
          size: 2,
          id: 'hub-key-signatures',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)
            const key = await alice.crypto.hubEpochKey()
            const node = deriveNodeID({ chainID: CHAIN_ID, publicKey: key.publicKey })
            const proofParams = {
              audience: 'did:example:hub',
              requesterDID: alice.did,
              chainID: CHAIN_ID,
              issuedAt: 1_700_000_000_000,
            }
            const proof = await alice.crypto.signHubProof(proofParams)
            expect(proof.epoch).toBe(key.epoch)
            expect(proof.node).toEqual(node)
            expect(
              verifyHubStatement({ signed: proof.signed, publicKey: key.publicKey, kind: 'proof' }),
            ).toEqual({ kind: 'proof', ...proofParams, node })
            const bobProof = await bob.crypto.signHubProof({
              ...proofParams,
              requesterDID: bob.did,
            })
            const bobKey = await bob.crypto.hubEpochKey()
            expect(bobProof.epoch).toBe(bobKey.epoch)
            expect(bobProof.node).toEqual(node)
            expect(
              verifyHubStatement({
                signed: bobProof.signed,
                publicKey: bobKey.publicKey,
                kind: 'proof',
              }),
            ).toEqual({ kind: 'proof', ...proofParams, requesterDID: bob.did, node })
            const delegationParams = {
              chainID: CHAIN_ID,
              delegateKey: hubKeyPairFromSeed(new Uint8Array(32).fill(8)).publicKey,
              requesterDID: 'did:example:rejoiner',
              notAfter: 1_700_000_060_000,
              nonce: new Uint8Array(32).fill(9),
            }
            const delegation = await alice.crypto.signHubDelegation(delegationParams)
            expect(delegation.epoch).toBe(key.epoch)
            expect(delegation.node).toEqual(node)
            expect(
              verifyHubStatement({
                signed: delegation.signed,
                publicKey: key.publicKey,
                kind: 'delegation',
              }),
            ).toEqual({ kind: 'delegation', ...delegationParams, parent: node })
            await refuses(() =>
              alice.crypto.signHubDelegation({ ...delegationParams, nonce: new Uint8Array(16) }),
            )
            await group.advance()
            const after = await alice.crypto.hubEpochKey()
            expect(() =>
              verifyHubStatement({
                signed: proof.signed,
                publicKey: after.publicKey,
                kind: 'proof',
              }),
            ).toThrow()
          },
        })
      })

      test('a signed rotation names the parent the members held and the child key they adopt', async () => {
        await withGroup({
          size: 3,
          id: 'hub-key-rotation',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            let before = await alice.crypto.hubEpochKey()
            for (const expectedHead of ['41', null]) {
              const transcript = {
                chainID: CHAIN_ID,
                committerDID: 'did:example:committer',
                commitTopic: COMMIT_TOPIC,
                expectedHead,
                publishID: 'publish-1',
              }
              const rotation = await group.rotate(transcript)
              const after = await alice.crypto.hubEpochKey()
              for (const member of group.members)
                expect(await member.crypto.hubEpochKey()).toEqual(after)
              expect(after.epoch).toBe(before.epoch + 1)
              expect(rotation.epoch).toBe(after.epoch)
              expect(rotation.childKey).toEqual(after.publicKey)
              expect(rotation.parent).toEqual(
                deriveNodeID({ chainID: CHAIN_ID, publicKey: before.publicKey }),
              )
              expect(rotation.child).toEqual(
                deriveNodeID({ chainID: CHAIN_ID, publicKey: after.publicKey }),
              )
              expect(
                verifyHubStatement({
                  signed: rotation.signed,
                  publicKey: before.publicKey,
                  kind: 'rotation',
                }),
              ).toEqual({
                kind: 'rotation',
                ...transcript,
                parent: rotation.parent,
                epoch: after.epoch,
                childKey: after.publicKey,
                handover: null,
              })
              before = after
            }
          },
        })
      })
    })

    describe('exportSecret', () => {
      test('every member at an epoch derives the SAME secret, with nothing exchanged', async () => {
        await withGroup({
          size: 3,
          id: 'export-agreed',
          run: async ({ members }) => {
            const first = memberAt(members, 0)
            const { secret } = await first.crypto.exportSecret({ label: EXPORT_LABEL_A })
            expect(secret.length).toBeGreaterThan(0)
            for (const member of members.slice(1)) {
              expect((await member.crypto.exportSecret({ label: EXPORT_LABEL_A })).secret).toEqual(
                secret,
              )
            }
          },
        })
      })

      test('is PER-EPOCH: the group rotates onto a different secret and the removed member keeps the old one', async () => {
        await withGroup({
          size: 3,
          id: 'export-per-epoch',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const carol = memberAt(group.members, 2)
            const { secret: before } = await alice.crypto.exportSecret({ label: EXPORT_LABEL_A })
            expect((await carol.crypto.exportSecret({ label: EXPORT_LABEL_A })).secret).toEqual(
              before,
            )

            await group.removeMember(2)

            const { secret: after } = await alice.crypto.exportSecret({ label: EXPORT_LABEL_A })
            expect(after).not.toEqual(before)
            expect((await carol.crypto.exportSecret({ label: EXPORT_LABEL_A })).secret).toEqual(
              before,
            )
            expect((await carol.crypto.exportSecret({ label: EXPORT_LABEL_A })).secret).not.toEqual(
              after,
            )
          },
        })
      })

      test('is PER-LABEL: two different labels at the same epoch derive different secrets', async () => {
        await withGroup({
          size: 2,
          id: 'export-per-label',
          run: async ({ members }) => {
            const alice = memberAt(members, 0)
            const bob = memberAt(members, 1)
            const { secret: a } = await alice.crypto.exportSecret({ label: EXPORT_LABEL_A })
            const { secret: b } = await alice.crypto.exportSecret({ label: EXPORT_LABEL_B })
            expect(a).not.toEqual(b)
            expect((await bob.crypto.exportSecret({ label: EXPORT_LABEL_A })).secret).toEqual(a)
            expect((await bob.crypto.exportSecret({ label: EXPORT_LABEL_B })).secret).toEqual(b)
          },
        })
      })

      test('epoch() moves with the group and stands still for the member that could not follow', async () => {
        await withGroup({
          size: 3,
          id: 'export-epoch-number',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const carol = memberAt(group.members, 2)
            const before = alice.crypto.epoch()
            expect(carol.crypto.epoch()).toBe(before)
            await group.removeMember(2)
            expect(alice.crypto.epoch()).toBe(before + 1)
            expect(carol.crypto.epoch()).toBe(before)
          },
        })
      })
    })

    describe('wrap / unwrap', () => {
      test('round-trips and names the AUTHENTICATED sender', async () => {
        await withGroup({
          size: 2,
          id: 'roundtrip',
          run: async ({ members }) => {
            const alice = memberAt(members, 0)
            const bob = memberAt(members, 1)

            const fromAlice = await opened(
              bob.crypto,
              await alice.crypto.wrap({ bytes: utf8.encode('hello') }),
            )
            expect(text(fromAlice.payload)).toBe('hello')
            expect(fromAlice.senderDID).toBe(alice.did)

            const fromBob = await opened(
              alice.crypto,
              await bob.crypto.wrap({ bytes: utf8.encode('hi back') }),
            )
            expect(text(fromBob.payload)).toBe('hi back')
            expect(fromBob.senderDID).toBe(bob.did)
            expect(fromBob.senderDID).not.toBe(fromAlice.senderDID)
          },
        })
      })

      test('unwrap CONSUMES the frame: the second open of the same bytes does not succeed', async () => {
        await withGroup({
          size: 2,
          id: 'single-use',
          run: async ({ members }) => {
            const alice = memberAt(members, 0)
            const bob = memberAt(members, 1)
            const sealed = await alice.crypto.wrap({ bytes: utf8.encode('once') })
            expect(text((await opened(bob.crypto, sealed)).payload)).toBe('once')
            await refuses(() => bob.crypto.unwrap({ bytes: sealed }))
          },
        })
      })

      test('wrap is NOT PURE: two seals of one plaintext are two independently openable frames', async () => {
        await withGroup({
          size: 2,
          id: 'wrap-impure',
          run: async ({ members }) => {
            const alice = memberAt(members, 0)
            const bob = memberAt(members, 1)
            const first = await alice.crypto.wrap({ bytes: utf8.encode('same') })
            const second = await alice.crypto.wrap({ bytes: utf8.encode('same') })
            expect(text((await opened(bob.crypto, first)).payload)).toBe('same')
            expect(text((await opened(bob.crypto, second)).payload)).toBe('same')
          },
        })
      })

      test('unwrap opens at the CURRENT epoch and refuses one sealed at an epoch it has not reached', async () => {
        await withGroup({
          size: 3,
          id: 'unwrap-epoch',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)
            const carol = memberAt(group.members, 2)
            await group.removeMember(2)
            const atNew = await alice.crypto.wrap({ bytes: utf8.encode('after') })

            await refuses(() => carol.crypto.unwrap({ bytes: atNew }))
            expect(text((await opened(bob.crypto, atNew)).payload)).toBe('after')

            const live = await alice.crypto.wrap({ bytes: utf8.encode('still live') })
            expect(text((await opened(bob.crypto, live)).payload)).toBe('still live')
          },
        })
      })

      test('a frame one epoch below the current handle is refused', async () => {
        await withGroup({
          size: 2,
          id: 'unwrap-past',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const bob = memberAt(group.members, 1)
            const stale = await alice.crypto.wrap({ bytes: utf8.encode('long ago') })
            const from = bob.crypto.epoch()
            await group.advance()
            expect(bob.crypto.epoch()).toBe(from + 1)
            await expect(
              Promise.resolve().then(() => bob.crypto.unwrap({ bytes: stale })),
            ).rejects.toMatchObject({
              name: 'FrameEpochError',
              reason: 'FRAME_EPOCH_MISMATCH',
              frameEpoch: from,
              handleEpoch: from + 1,
            })
          },
        })
      })
    })

    describe('wrap / unwrap AAD', () => {
      test('frameAAD reads app AAD without a key and returns null for garbage', async () => {
        await withGroup({
          size: 3,
          id: 'aad-cleartext',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const removed = memberAt(group.members, 2)
            await group.removeMember(2)
            const aad = new Uint8Array([1, 1, 97])
            const sealed = await alice.crypto.wrap({ bytes: utf8.encode('hi'), aad })
            expect(removed.crypto.frameAAD(sealed)).toEqual(aad)
            expect(removed.crypto.frameAAD(new Uint8Array([0xff]))).toBeNull()
          },
        })
      })

      test('round-trips AAD: wrap with AAD, unwrap with matching expectedAAD', async () => {
        await withGroup({
          size: 2,
          id: 'aad-roundtrip',
          run: async ({ members }) => {
            const alice = memberAt(members, 0)
            const bob = memberAt(members, 1)
            const aad = utf8.encode('topic-x')
            const sealed = await alice.crypto.wrap({ bytes: utf8.encode('hi'), aad })
            const out = await bob.crypto.unwrap({ bytes: sealed, expectedAAD: aad })
            expect(text(out.payload)).toBe('hi')
            expect(out.senderDID).toBe(alice.did)
          },
        })
      })

      test('unwrap throws when expectedAAD does not match the frame', async () => {
        await withGroup({
          size: 2,
          id: 'aad-mismatch',
          run: async ({ members }) => {
            const alice = memberAt(members, 0)
            const bob = memberAt(members, 1)
            const sealed = await alice.crypto.wrap({
              bytes: utf8.encode('hi'),
              aad: utf8.encode('topic-a'),
            })
            await refuses(() =>
              bob.crypto.unwrap({ bytes: sealed, expectedAAD: utf8.encode('topic-b') }),
            )
          },
        })
      })

      test('mismatch is PRE-OPEN: the same bytes still open with the correct expectedAAD', async () => {
        await withGroup({
          size: 2,
          id: 'aad-preopen',
          run: async ({ members }) => {
            const alice = memberAt(members, 0)
            const bob = memberAt(members, 1)
            const aad = utf8.encode('topic-x')
            const sealed = await alice.crypto.wrap({ bytes: utf8.encode('hi'), aad })
            await refuses(() =>
              bob.crypto.unwrap({ bytes: sealed, expectedAAD: utf8.encode('wrong') }),
            )
            const out = await bob.crypto.unwrap({ bytes: sealed, expectedAAD: aad })
            expect(text(out.payload)).toBe('hi')
          },
        })
      })

      test('no-AAD round-trips (empty default) both ways', async () => {
        await withGroup({
          size: 2,
          id: 'aad-none',
          run: async ({ members }) => {
            const alice = memberAt(members, 0)
            const bob = memberAt(members, 1)
            const sealed = await alice.crypto.wrap({ bytes: utf8.encode('hi') })
            expect(text((await opened(bob.crypto, sealed)).payload)).toBe('hi')
          },
        })
      })

      test('a tampered frame is refused and does not consume the original', async () => {
        await withGroup({
          size: 2,
          id: 'aad-tamper',
          run: async ({ members }) => {
            const alice = memberAt(members, 0)
            const bob = memberAt(members, 1)
            const aad = utf8.encode('topic-x')
            const sealed = await alice.crypto.wrap({ bytes: utf8.encode('hi'), aad })
            const tampered = Uint8Array.from(sealed)
            tampered[tampered.length - 1] =
              ((tampered[tampered.length - 1] as number) ^ 0xff) & 0xff
            await refuses(() => bob.crypto.unwrap({ bytes: tampered, expectedAAD: aad }))
            const out = await bob.crypto.unwrap({ bytes: sealed, expectedAAD: aad })
            expect(text(out.payload)).toBe('hi')
          },
        })
      })
    })

    describe('frameEpoch', () => {
      test('reads the seal epoch from cleartext, including for a frame this member cannot open', async () => {
        await withGroup({
          size: 3,
          id: 'frame-epoch',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const carol = memberAt(group.members, 2)
            const old = alice.crypto.epoch()
            const atOld = await alice.crypto.wrap({ bytes: utf8.encode('before') })
            expect(alice.crypto.frameEpoch(atOld)).toBe(old)

            await group.removeMember(2)
            const atNew = await alice.crypto.wrap({ bytes: utf8.encode('after') })
            expect(alice.crypto.frameEpoch(atNew)).toBe(old + 1)

            expect(carol.crypto.epoch()).toBe(old)
            expect(carol.crypto.frameEpoch(atNew)).toBe(old + 1)
            await refuses(() => carol.crypto.unwrap({ bytes: atNew }))
          },
        })
      })

      test('is TOTAL: null for bytes that are not a readable sealed frame, and never throws', async () => {
        await withGroup({
          size: 1,
          id: 'frame-epoch-garbage',
          run: async ({ members }) => {
            const alice = memberAt(members, 0)
            for (const bytes of [
              new Uint8Array(),
              new Uint8Array([0]),
              new Uint8Array([1, 2, 3, 4, 5]),
              new Uint8Array(64).fill(0xff),
              utf8.encode('not a frame at all, just some text'),
            ]) {
              expect(alice.crypto.frameEpoch(bytes)).toBeNull()
            }
          },
        })
      })
    })

    describe('the ledger-entry seal', () => {
      test('is PER-EPOCH: a member at another epoch cannot open the blob', async () => {
        await withGroup({
          size: 3,
          id: 'entries-per-epoch',
          run: async (group) => {
            const alice = memberAt(group.members, 0)
            const carol = memberAt(group.members, 2)
            const { sealed: atOld } = await alice.crypto.sealEntries(utf8.encode('entries before'))
            await group.removeMember(2)
            const { sealed: atNew } = await alice.crypto.sealEntries(utf8.encode('entries after'))

            expect(text(await carol.crypto.openEntries(atOld))).toBe('entries before')
            await refuses(() => carol.crypto.openEntries(atNew))
            await refuses(() => alice.crypto.openEntries(atOld))
          },
        })
      })

      test('is AUTHENTICATED: a tampered blob is refused, not opened', async () => {
        await withGroup({
          size: 2,
          id: 'entries-tampered',
          run: async ({ members }) => {
            const alice = memberAt(members, 0)
            const bob = memberAt(members, 1)
            const { sealed } = await alice.crypto.sealEntries(utf8.encode('the real entries'))
            expect(text(await bob.crypto.openEntries(sealed))).toBe('the real entries')

            for (const index of [0, Math.floor(sealed.length / 2), sealed.length - 1]) {
              const tampered = Uint8Array.from(sealed)
              tampered[index] = ((tampered[index] as number) ^ 0xff) & 0xff
              await refuses(() => bob.crypto.openEntries(tampered))
            }

            await refuses(() => bob.crypto.openEntries(sealed.subarray(0, sealed.length - 1)))
          },
        })
      })

      test('refuses a ciphertext change with a matching linear-XOR tag correction', async () => {
        await withGroup({
          size: 2,
          id: 'entries-linear-forgery',
          run: async ({ members }) => {
            const alice = memberAt(members, 0)
            const bob = memberAt(members, 1)
            const { sealed } = await alice.crypto.sealEntries(
              utf8.encode('a message long enough to forge'),
            )
            for (const tagBytes of [8, 16, 32]) {
              const forged = Uint8Array.from(sealed)
              const index = tagBytes + 3
              const before = forged[index] as number
              forged[index] = before ^ 1
              forged[3] =
                (forged[3] as number) ^ ((before + 3) & 0xff) ^ (((before ^ 1) + 3) & 0xff)
              await refuses(() => bob.crypto.openEntries(forged))
            }
          },
        })
      })

      test('is AGREED: every member at an epoch opens what any other sealed, with nothing exchanged', async () => {
        await withGroup({
          size: 2,
          id: 'entries-agreed',
          run: async ({ members }) => {
            const alice = memberAt(members, 0)
            const bob = memberAt(members, 1)
            const { sealed: fromAlice } = await alice.crypto.sealEntries(
              utf8.encode('alice sealed'),
            )
            expect(text(await bob.crypto.openEntries(fromAlice))).toBe('alice sealed')
            const { sealed: fromBob } = await bob.crypto.sealEntries(utf8.encode('bob sealed'))
            expect(text(await alice.crypto.openEntries(fromBob))).toBe('bob sealed')
          },
        })
      })

      test('is PURE: opening twice gives the same answer and consumes no ratchet generation', async () => {
        await withGroup({
          size: 2,
          id: 'entries-pure',
          run: async ({ members }) => {
            const alice = memberAt(members, 0)
            const bob = memberAt(members, 1)
            const { sealed } = await alice.crypto.sealEntries(utf8.encode('opened twice'))
            expect(await bob.crypto.openEntries(sealed)).toEqual(
              await bob.crypto.openEntries(sealed),
            )

            const frame = await alice.crypto.wrap({ bytes: utf8.encode('still works') })
            expect(text((await opened(bob.crypto, frame)).payload)).toBe('still works')
          },
        })
      })

      test('is NOT the app seal: an entry blob does not open as a frame, and a frame does not open as entries', async () => {
        await withGroup({
          size: 2,
          id: 'entries-distinct',
          run: async ({ members }) => {
            const alice = memberAt(members, 0)
            const bob = memberAt(members, 1)
            const { sealed: blob } = await alice.crypto.sealEntries(utf8.encode('ledger bodies'))
            await refuses(() => bob.crypto.unwrap({ bytes: blob }))
            const frame = await alice.crypto.wrap({ bytes: utf8.encode('app payload') })
            await refuses(() => bob.crypto.openEntries(frame))
          },
        })
      })
    })
  })
}
