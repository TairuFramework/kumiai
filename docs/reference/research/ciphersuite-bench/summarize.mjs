// Print markdown tables from results/*.json. Usage: node summarize.mjs results/runA.json [results/runB.json ...]
import { readFileSync } from 'node:fs'

const files = process.argv.slice(2)
const suites = []
for (const f of files)
  for (const s of JSON.parse(readFileSync(f)).suites) suites.push({ ...s, file: f })
const base = (f) => suites.find((s) => s.id === '0x1' && s.file === f && !s.error)
const md = (x) => (x == null ? '-' : typeof x === 'object' ? `${x.median}` : `${x}`)
const ratio = (x, b) =>
  (x == null || b == null ? '-' : (x.median ?? x) / (b.median ?? b)).toFixed?.(1) ?? '-'
const seen = new Set()
console.log('\n### keygen / key package (ms median; ratio vs suite 1)\n')
console.log(
  '| id | name | sig kg | hpke kg | KP gen | KP gen p90 | KP bytes | KP b64 | hub headroom | ratio KP gen |',
)
console.log('|---|---|---|---|---|---|---|---|---|---|')
for (const s of suites) {
  if (s.error) {
    console.log(`| ${s.id} | ${s.name} | ERROR ${s.error.split('\n')[0]} |`)
    continue
  }
  const key = s.id + s.file
  if (seen.has(key)) continue
  seen.add(key)
  const k = s.sections.keygen
  const b = base(s.file)?.sections.keygen
  console.log(
    `| ${s.id} | ${s.name} | ${md(k.sigKeygen)} | ${md(k.hpkeKeygen)} | ${md(k.keyPackageGen)} | ${k.keyPackageGen.p90} | ${k.keyPackageBytes} | ${k.keyPackageB64Chars} | ${k.hubHeadroomChars} | ${ratio(k.keyPackageGen, b?.keyPackageGen)} |`,
  )
}
const Ns = [...new Set(suites.flatMap((s) => Object.keys(s.sections?.groups ?? {})))]
  .map(Number)
  .sort((a, b) => a - b)
for (const N of Ns) {
  console.log(`\n### N=${N} (ms median / p90; ratio vs suite 1 in brackets)\n`)
  console.log(
    '| id | create+add N-1 | commit B | welcome B (RT / noRT) | join RT | join noRT | process Add | path create | path process | path B | app enc | app dec | app overhead B | state B (member) |',
  )
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
  for (const s of suites) {
    const g = s.sections?.groups?.[N]
    if (!g) continue
    const bg = base(s.file)?.sections.groups?.[N] ?? {}
    const t = (k) => (g[k] ? `${g[k].median}/${g[k].p90} (${ratio(g[k], bg[k])}x)` : '-')
    console.log(
      `| ${s.id} | ${t('createAndAddAll')} | ${g.addAllCommitBytes} | ${g.addAllWelcomeBytesWithRatchetTree} / ${g.addAllWelcomeBytesNoRatchetTree} | ${t('joinFromWelcomeRT')} | ${t('joinFromWelcomeNoRT')} | ${t('processAddCommit')} | ${t('pathCommitCreate')} | ${t('pathCommitProcess')} | ${md(g.pathCommitBytes)} | ${t('appEncrypt')} | ${t('appDecrypt')} | ${md(g.appOverheadBytes)} | ${md(g.clientStateBytesMember)} |`,
    )
  }
}
