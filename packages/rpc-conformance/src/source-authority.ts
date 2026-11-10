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
              if (alias === 'maintenance')
                expect(
                  (f.authority.aliasResult() as { workerPrimitives: number }).workerPrimitives,
                  'released ordinary maintenance worker initiates an actual primitive',
                ).toBeGreaterThan(0)
              if (alias === 'bindingRenewal')
                expect(
                  f.authority.aliasResult(),
                  'marked genuine controller binding reaches the released renewal callback',
                ).toEqual({ renewalRequired: true })
              if (alias === 'inspectCapture')
                expect(
                  f.authority.aliasResult(),
                  'valid standard-group capture must authenticate',
                ).not.toBeNull()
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
                expect(f.authority.aliasResult(), `${alias} returns live bound data`).not.toBeNull()
                zero(f.witness.counts())
              } else
                expect(
                  Object.values(f.witness.counts()).reduce((sum, value) => sum + value, 0),
                  `${alias} live ordinary adapter initiates an actual primitive`,
                ).toBeGreaterThan(0)
              await f.authority.cancel()
              f.witness.resetCounts()
              const result = await f.witness.invoke(alias).catch((error: unknown) => error)
              zero(f.witness.counts())
              if (alias === 'publicationSnapshot')
                expect(
                  f.authority.aliasResult(),
                  'closed publication snapshot refuses with null',
                ).toBeNull()
              else if (alias === 'manualTarget')
                expect(
                  f.authority.aliasResult(),
                  'target resolution retains data-only access without source initiation',
                ).toHaveProperty('id')
              else if (alias === 'manualRunner')
                expect(
                  f.authority.aliasResult(),
                  'completed manual replay returns the installed key without source work',
                ).toHaveProperty('incarnation')
              else if (alias === 'confirmedCallback')
                expect(
                  f.authority.aliasResult(),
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
            await f.witness.remove()
            f.witness.resetCounts()
            await f.witness.invoke(alias)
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
              f.authority.aliasResult(),
              'ordinary fork refresh schedules and emits through its real timer',
            ).toMatchObject({ scheduled: expect.any(Number), emitted: expect.any(Number) })
            const result = f.authority.aliasResult() as { scheduled: number; emitted: number }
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
              expect(
                f.witness.counts()[boundary],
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
            await f.witness.invoke(alias)
            await f.witness.remove()
            f.witness.resetCounts()
            await f.witness.invoke(alias)
            zero(f.witness.counts())
          } finally {
            await f.close()
          }
        })

        test('throwing primitive initiation is counted without classifying backend failures', async () => {
          const f = await fixture()
          try {
            await f.witness.invoke('exportSecret')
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
              expect(
                w.counts()[operation === 'seal' ? 'seal' : 'open'],
                'same-adapter live crypto control',
              ).toBeGreaterThan(0)
              const transactions = f.authority.transactions()
              pause = w.pauseNext('derive')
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

        test('terminal commit with delayed proof blocks deferred invocation', async () => {
          const f = await fixture()
          const w = f.witness
          let proof: ReturnType<typeof f.authority.holdTerminalProof> | undefined
          let fetchPause: ReturnType<typeof w.pauseNext> | undefined
          let publishPause: ReturnType<typeof w.pauseNext> | undefined
          let closing: Promise<void> | undefined
          try {
            await w.invoke('fetch')
            await w.invoke('publish')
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
              for (const alias of ['access', 'fetch', 'publish', 'recoveryRequest'])
                await reopened.witness.invoke(alias).catch(() => {})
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

        test('saved plaintext completion survives terminal source refusal', async () => {
          const f = await fixture()
          try {
            await f.witness.invoke('openBatch')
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
              retained.push({ kind, ref })
            }
            const fault = f.authority.rollbackNext()
            const closing = f.witness.remove().catch((error: unknown) => error)
            await fault.entered
            fault.release()
            expect(await closing).toBeInstanceOf(Error)
            await f.authority.fresh()
            await f.witness.invoke('seal')
            await f.witness.invoke('publish')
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
            expect(f.witness.counts().seal).toBeGreaterThan(0)
            const transactions = f.authority.transactions()
            pause = f.witness.pauseNext('derive')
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
          const held = cancelled.witness.pauseNext('derive')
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
              await f.witness.invoke('publish')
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
            await independent.witness.invoke('publish')
            await independent.witness.invoke('fetch')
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
            const order: Array<string> = []
            pause = f.witness.pauseNext('derive')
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
            const order: Array<string> = []
            pause = completion.witness.pauseNext('derive')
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
          try {
            await f.authority.prepareWelcome()
            f.witness.resetCounts()
            const root = f.authority.probeDeviceRoot()
            pause = f.witness.pauseNext('derive')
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
            pause.release()
            expect(await root, 'G holder refuses device-root dependency').toMatchObject({
              name: 'ReentrantOwnershipError',
            })
            await active
            await welcome
            await f.authority.fresh()
            await f.witness.invoke('seal')
            expect(f.witness.counts().seal).toBeGreaterThan(0)
          } finally {
            pause?.release()
            await welcome
            await f.close()
          }
        })

        test('issued Combined Welcome drains during registry disposal', async () => {
          const f = await fixture()
          await f.authority.prepareWelcome()
          const pause = f.witness.pauseNext('derive')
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
            ).toEqual({ checkpoint: true })
            await f.witness.remove()
            f.witness.resetCounts()
            expect(
              await f.authority.verifyPublic().catch((error: unknown) => error),
              'public verification stays source-free',
            ).toEqual({ checkpoint: true })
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
