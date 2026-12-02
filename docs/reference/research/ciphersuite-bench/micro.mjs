// Primitive microbenchmarks. Usage: node [--jitless] micro.mjs --out results/micro.json

import { mkdirSync, writeFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import { ml_dsa44, ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { ml_kem512, ml_kem768, ml_kem1024 } from '@noble/post-quantum/ml-kem.js'
import { getCiphersuiteImpl } from 'ts-mls'

const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1]
  : 'results/micro.json'
const scale = process.execArgv.includes('--jitless') ? 0.3 : 1
const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  const q = (p) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]
  return { n: s.length, median: +q(0.5).toFixed(4), p90: +q(0.9).toFixed(4), min: +s[0].toFixed(4) }
}
async function bench(fn, { warmup = 5, minReps = 20, maxReps = 1000, budgetMs = 1500 } = {}) {
  for (let i = 0; i < warmup; i++) await fn()
  const xs = []
  const t0 = performance.now()
  while (
    xs.length < maxReps &&
    (xs.length < minReps || performance.now() - t0 < budgetMs * scale)
  ) {
    const s = performance.now()
    await fn()
    xs.push(performance.now() - s)
  }
  return stats(xs)
}
const msg = new Uint8Array(256).fill(1) // ~size of signed MLS content
const R = { node: process.version, jitless: scale !== 1, sig: {}, kem: {}, hpke: {} }

// signatures
const sigs = {
  'Ed25519 (noble)': {
    kg: () => {
      const sk = ed25519.utils.randomSecretKey()
      return { sk, pk: ed25519.getPublicKey(sk) }
    },
    sign: (k) => ed25519.sign(msg, k.sk),
    verify: (k, s) => ed25519.verify(s, msg, k.pk),
  },
}
for (const [n, a] of [
  ['ML-DSA-44', ml_dsa44],
  ['ML-DSA-65', ml_dsa65],
  ['ML-DSA-87', ml_dsa87],
]) {
  sigs[`${n} (noble)`] = {
    kg: () => {
      const k = a.keygen(crypto.getRandomValues(new Uint8Array(32)))
      return { sk: k.secretKey, pk: k.publicKey }
    },
    sign: (k) => a.sign(msg, k.sk),
    verify: (k, s) => a.verify(s, msg, k.pk),
  }
}
const ed = (await getCiphersuiteImpl('MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519')).signature
sigs['Ed25519 (WebCrypto, ts-mls default)'] = {
  kg: async () => {
    const k = await ed.keygen()
    return { sk: k.signKey, pk: k.publicKey }
  },
  sign: (k) => ed.sign(k.sk, msg),
  verify: (k, s) => ed.verify(k.pk, msg, s),
}
for (const [n, a] of Object.entries(sigs)) {
  const k = await a.kg()
  const s = await a.sign(k)
  if (!(await a.verify(k, s))) throw new Error(`${n} verify failed`)
  R.sig[n] = {
    pk: k.pk.length,
    sig: s.length,
    keygen: await bench(a.kg, { minReps: 20 }),
    sign: await bench(() => a.sign(k), { minReps: 50 }),
    verify: await bench(() => a.verify(k, s), { minReps: 50 }),
  }
  process.stderr.write(`sig ${n}\n`)
}

// raw KEMs
const kems = {
  'X25519 DH (noble)': {
    kg: () => {
      const sk = x25519.utils.randomSecretKey()
      return { sk, pk: x25519.getPublicKey(sk) }
    },
    enc: (k) => {
      const e = x25519.utils.randomSecretKey()
      return { ct: x25519.getPublicKey(e), ss: x25519.getSharedSecret(e, k.pk) }
    },
    dec: (k, c) => x25519.getSharedSecret(k.sk, c.ct),
  },
}
for (const [n, a] of [
  ['ML-KEM-512', ml_kem512],
  ['ML-KEM-768', ml_kem768],
  ['ML-KEM-1024', ml_kem1024],
  ['X-Wing (ML-KEM-768+X25519)', ml_kem768_x25519],
]) {
  kems[`${n} (noble)`] = {
    kg: () => {
      const k = a.keygen()
      return { sk: k.secretKey, pk: k.publicKey }
    },
    enc: (k) => {
      const r = a.encapsulate(k.pk)
      return { ct: r.cipherText, ss: r.sharedSecret }
    },
    dec: (k, c) => a.decapsulate(c.ct, k.sk),
  }
}
for (const [n, a] of Object.entries(kems)) {
  const k = a.kg()
  const c = a.enc(k)
  R.kem[n] = {
    pk: k.pk.length,
    ct: c.ct.length,
    keygen: await bench(a.kg),
    encap: await bench(() => a.enc(k)),
    decap: await bench(() => a.dec(k, c)),
  }
  process.stderr.write(`kem ${n}\n`)
}

// ts-mls HPKE seal/open of a 32-byte path secret (what UpdatePath/Welcome do per recipient)
for (const name of [
  'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519',
  'MLS_128_MLKEM512_AES128GCM_SHA256_Ed25519',
  'MLS_256_MLKEM768_AES256GCM_SHA384_Ed25519',
  'MLS_256_MLKEM1024_AES256GCM_SHA512_Ed25519',
  'MLS_256_XWING_AES128GCM_SHA256_Ed25519',
]) {
  const h = (await getCiphersuiteImpl(name)).hpke
  const kp = await h.generateKeyPair()
  const pt = new Uint8Array(32)
  const info = new Uint8Array(16)
  const c = await h.seal(kp.publicKey, pt, info)
  R.hpke[name] = {
    enc: c.enc.length,
    keygen: await bench(() => h.generateKeyPair()),
    seal: await bench(() => h.seal(kp.publicKey, pt, info)),
    open: await bench(() => h.open(kp.privateKey, c.enc, c.ct, info)),
  }
  process.stderr.write(`hpke ${name}\n`)
}
mkdirSync('results', { recursive: true })
writeFileSync(out, JSON.stringify(R, null, 2))
