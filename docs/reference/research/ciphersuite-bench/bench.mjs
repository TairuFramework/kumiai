// Throwaway ciphersuite perf probe for ts-mls 2.0.0. Usage:
//   node bench.mjs --suites 1,0xf013 --ns 2,10,50 --steady 10,50 --out results/x.json [--provider default|noble] [--smoke]

import { mkdirSync, writeFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import {
  ciphersuites,
  clientStateEncoder,
  createApplicationMessage,
  createCommit,
  createGroup,
  defaultCredentialTypes,
  encode,
  generateKeyPackage,
  getCiphersuiteImpl,
  joinGroup,
  keyPackageEncoder,
  mlsMessageEncoder,
  nobleCryptoProvider,
  processKeyPackage,
  processMessage,
  protocolVersions,
  unsafeTestingAuthenticationService,
  wireformats,
} from 'ts-mls'

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (a.startsWith('--'))
      acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true])
    return acc
  }, []),
)
const idToName = Object.fromEntries(Object.entries(ciphersuites).map(([n, id]) => [id, n]))
const suiteIds = (args.suites ?? Object.values(ciphersuites).join(',')).split(',').map(Number)
const ns = (args.ns ?? '2,10').split(',').filter(Boolean).map(Number)
const steadyNs = (args.steady ?? '10').split(',').filter(Boolean).map(Number)
const smoke = !!args.smoke
const provider = args.provider === 'noble' ? nobleCryptoProvider : undefined
const out = args.out ?? 'results/out.json'

const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  const q = (p) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]
  return {
    n: s.length,
    median: +q(0.5).toFixed(3),
    p90: +q(0.9).toFixed(3),
    min: +s[0].toFixed(3),
    max: +s[s.length - 1].toFixed(3),
  }
}
// Adaptive: warm-up, then at least minReps, stop at maxReps or after budgetMs.
async function bench(fn, { warmup = 1, minReps = 5, maxReps = 50, budgetMs = 3000 } = {}) {
  if (smoke) {
    warmup = 0
    minReps = 1
    maxReps = 1
  }
  for (let i = 0; i < warmup; i++) await fn()
  const xs = []
  const t0 = performance.now()
  while (xs.length < maxReps && (xs.length < minReps || performance.now() - t0 < budgetMs)) {
    const s = performance.now()
    await fn()
    xs.push(performance.now() - s)
  }
  return stats(xs)
}
const b64len = (n) => 4 * Math.ceil(n / 3)
const te = new TextEncoder()
// ~did:key length identity, basic credential (kumiai's real credential is larger: see report).
const cred = (i) => ({
  credentialType: defaultCredentialTypes.basic,
  identity: te.encode(`did:key:z6Mk${String(i).padStart(44, 'x')}`),
})

async function suiteRun(id) {
  const name = idToName[id]
  const r = { id: `0x${id.toString(16)}`, name, sections: {} }
  const impl = await getCiphersuiteImpl(name, provider)
  const context = { cipherSuite: impl, authService: unsafeTestingAuthenticationService }
  r.hpkeKeyLength = impl.hpke.keyLength

  // 1. keygen + key package
  const s1 = {}
  s1.sigKeygen = await bench(() => impl.signature.keygen(), {
    minReps: 10,
    maxReps: 100,
    budgetMs: 1500,
  })
  s1.hpkeKeygen = await bench(() => impl.hpke.generateKeyPair(), {
    minReps: 10,
    maxReps: 100,
    budgetMs: 1500,
  })
  s1.keyPackageGen = await bench(
    () => generateKeyPackage({ credential: cred(0), cipherSuite: impl }),
    { minReps: 10, maxReps: 100, budgetMs: 2000 },
  )
  const kp = await generateKeyPackage({ credential: cred(0), cipherSuite: impl })
  const kpBytes = encode(keyPackageEncoder, kp.publicPackage).length
  const kpMsgBytes = encode(mlsMessageEncoder, {
    keyPackage: kp.publicPackage,
    wireformat: wireformats.mls_key_package,
    version: protocolVersions.mls10,
  }).length
  s1.keyPackageBytes = kpBytes
  s1.keyPackageB64Chars = b64len(kpBytes)
  s1.keyPackageMlsMessageBytes = kpMsgBytes
  s1.hubHeadroomChars = 16384 - b64len(kpBytes)
  const sk = await impl.signature.keygen()
  s1.sigPublicKeyBytes = sk.publicKey.length
  s1.sigSecretKeyBytes = sk.signKey.length
  s1.signatureBytes = (await impl.signature.sign(sk.signKey, new Uint8Array(64))).length
  const hk = await impl.hpke.generateKeyPair()
  s1.hpkePublicKeyBytes = (await impl.hpke.exportPublicKey(hk.publicKey)).length
  r.sections.keygen = s1

  // 2./3./4. groups
  r.sections.groups = {}
  for (const N of ns) {
    const g = {}
    const kps = []
    for (let i = 0; i < N; i++)
      kps.push(await generateKeyPackage({ credential: cred(i), cipherSuite: impl }))
    const groupId = te.encode('bench-group')
    const creator = await createGroup({
      context,
      groupId,
      keyPackage: kps[0].publicPackage,
      privateKeyPackage: kps[0].privatePackage,
    })

    // (a) one commit adding N-1 (creator side), ratchet tree in Welcome (kumiai's path) and not.
    const addAll = async (state, list, ratchetTreeExtension) => {
      const props = []
      for (const k of list)
        props.push(await processKeyPackage({ context, state, keyPackage: k.publicPackage }))
      return createCommit({ context, state, extraProposals: props, ratchetTreeExtension })
    }
    const reps =
      N >= 50
        ? { warmup: 1, minReps: 3, maxReps: 5, budgetMs: 4000 }
        : { warmup: 1, minReps: 5, maxReps: 20, budgetMs: 3000 }
    const others = kps.slice(1)
    g.createAndAddAll = await bench(async () => {
      const c = await createGroup({
        context,
        groupId,
        keyPackage: kps[0].publicPackage,
        privateKeyPackage: kps[0].privatePackage,
      })
      await addAll(c, others, true)
    }, reps)
    const resRT = await addAll(creator, others, true)
    const resNoRT = await addAll(creator, others, false)
    g.addAllCommitBytes = encode(mlsMessageEncoder, resRT.commit).length
    g.addAllWelcomeBytesWithRatchetTree = encode(mlsMessageEncoder, resRT.welcome).length
    g.addAllWelcomeBytesNoRatchetTree = encode(mlsMessageEncoder, resNoRT.welcome).length
    // join from the add-all Welcome (member N-1 joins a group of N)
    const last = kps[N - 1]
    g.joinFromWelcomeRT = await bench(
      () =>
        joinGroup({
          context,
          welcome: resRT.welcome.welcome,
          keyPackage: last.publicPackage,
          privateKeys: last.privatePackage,
        }),
      reps,
    )
    g.joinFromWelcomeNoRT = await bench(
      () =>
        joinGroup({
          context,
          welcome: resNoRT.welcome.welcome,
          keyPackage: last.publicPackage,
          privateKeys: last.privatePackage,
          ratchetTree: resNoRT.newState.ratchetTree,
        }),
      reps,
    )

    // (b) existing member processes an Add commit: creator adds N-2, member1 joins, creator adds last.
    if (N >= 3) {
      const phaseA = await addAll(creator, kps.slice(1, N - 1), true)
      const m1 = await joinGroup({
        context,
        welcome: phaseA.welcome.welcome,
        keyPackage: kps[1].publicPackage,
        privateKeys: kps[1].privatePackage,
      })
      const phaseB = await addAll(phaseA.newState, [last], true)
      g.addOneCommitBytes = encode(mlsMessageEncoder, phaseB.commit).length
      g.addOneWelcomeBytesWithRatchetTree = encode(mlsMessageEncoder, phaseB.welcome).length
      g.processAddCommit = await bench(
        () => processMessage({ context, state: m1, message: phaseB.commit }),
        reps,
      )
      // sanity: reprocessing from the same (immutable) state works
      const p1 = await processMessage({ context, state: m1, message: phaseB.commit })
      const p2 = await processMessage({ context, state: m1, message: phaseB.commit })
      if (p1.newState.groupContext.epoch !== p2.newState.groupContext.epoch)
        throw new Error('state reuse mismatch')
      const creatorN = phaseB.newState
      const m1N = p1.newState

      if (steadyNs.includes(N)) {
        // path commit (empty commit = full UpdatePath); fresh tree => many blank parents => worst-case fan-out
        g.pathCommitCreate = await bench(() => createCommit({ context, state: creatorN }), reps)
        const pc = await createCommit({ context, state: creatorN })
        g.pathCommitBytes = encode(mlsMessageEncoder, pc.commit).length
        g.pathCommitProcess = await bench(
          () => processMessage({ context, state: m1N, message: pc.commit }),
          reps,
        )
        // second path commit by member1 after creator's, tree now has a filled creator path
        const m1b = (await processMessage({ context, state: m1N, message: pc.commit })).newState
        const pc2 = await createCommit({ context, state: m1b })
        g.pathCommit2Bytes = encode(mlsMessageEncoder, pc2.commit).length
        g.pathCommit2Create = await bench(() => createCommit({ context, state: m1b }), reps)
        // application message 1 KiB
        const payload = new Uint8Array(1024).fill(7)
        const msgReps = { warmup: 3, minReps: 20, maxReps: 200, budgetMs: 2000 }
        g.appEncrypt = await bench(
          () => createApplicationMessage({ context, state: creatorN, message: payload }),
          msgReps,
        )
        const am = await createApplicationMessage({ context, state: creatorN, message: payload })
        g.appMessageBytes = encode(mlsMessageEncoder, am.message).length
        g.appOverheadBytes = g.appMessageBytes - 1024
        g.appDecrypt = await bench(
          () => processMessage({ context, state: m1N, message: am.message }),
          msgReps,
        )
        // 4. persisted state
        g.clientStateBytesMember = encode(clientStateEncoder, m1N).length
        g.clientStateBytesCreator = encode(clientStateEncoder, creatorN).length
      }
    }
    r.sections.groups[N] = g
    process.stderr.write(`  ${r.id} N=${N} done\n`)
  }
  return r
}

const results = {
  node: process.version,
  provider: args.provider ?? 'default',
  started: new Date().toISOString(),
  suites: [],
}
mkdirSync('results', { recursive: true })
for (const id of suiteIds) {
  const t = performance.now()
  try {
    results.suites.push(await suiteRun(id))
  } catch (e) {
    results.suites.push({
      id: `0x${id.toString(16)}`,
      name: idToName[id],
      error: String(e?.stack ?? e),
    })
  }
  process.stderr.write(`${idToName[id]} ${((performance.now() - t) / 1000).toFixed(1)}s\n`)
  writeFileSync(
    out,
    JSON.stringify(results, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2),
  )
}
results.finished = new Date().toISOString()
writeFileSync(
  out,
  JSON.stringify(results, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2),
)
