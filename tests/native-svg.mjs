// node tests/native-svg.mjs <Tauri executable> [Wry executable] [rounds]
import assert from 'node:assert/strict'
import {execFile, spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {promisify} from 'node:util'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'

const [, , baseline, candidate = 'src-native/target/release/drawio-native', count = '18'] = process.argv
assert(baseline, 'Pass the drawio-tauri executable as the first argument')
const rounds = Number(count)
assert(Number.isSafeInteger(rounds) && rounds >= 0 && rounds % 2 === 0, 'Use an even round count, or 0 for checks only')
const hosts = {tauri: resolve(baseline), wry: resolve(candidate)}

function graph(label, nodes = 1, attributes = '') {
  const cells = Array.from({length:nodes}, (_, i) =>
    `<mxCell id="${i+2}" value="${label}-${i}" vertex="1" parent="1">` +
    `<mxGeometry x="${i%20*160}" y="${Math.floor(i/20)*64}" width="140" height="50" as="geometry"/></mxCell>`)
  return `<mxGraphModel ${attributes}><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells.join('')}</root></mxGraphModel>`
}

const cases = {
  '中文 空格': graph('中文 &amp; ABC'),
  large: graph('node', 400),
  multi: `<mxfile><diagram id="a" name="One">${graph('FIRST')}</diagram><diagram id="b" name="Two">${graph('SECOND')}</diagram></mxfile>`,
  colored: graph('blue', 1, 'background="#4488ff"')
}

function normalize(svg) {
  const root = svg.match(/<svg\b[^>]*>/)?.[0]
  assert(root?.includes('viewBox="') && svg.trimEnd().endsWith('</svg>'), 'Expected a complete SVG')
  const id = root.match(/\sid="(ge-svg-[\w-]+)"/)?.[1]
  return id ? svg.replaceAll(id, 'ge-svg-ID') : svg
}

function compare(svg, reference, name) {
  assert(normalize(svg) === reference, name + ' differs from the Tauri export')
}

const dir = mkdtempSync(join(tmpdir(), 'drawio-native-'))
function run(host, name, {timeout = 8, extra = [], fail = false} = {}) {
  const source = join(dir, name + '.drawio')
  const output = join(dir, name + '-' + host + '.svg')
  const input = readFileSync(source)
  const args = ['-x', '--timeout', String(timeout), '-o', output, ...extra, source]
  const start = performance.now()
  const result = spawnSync(hosts[host], args, {encoding:'utf8', timeout:15000})
  const ms = Math.round((performance.now() - start) * 100) / 100
  if (result.error) throw result.error
  assert.equal(result.signal, null, name + ' terminated by signal')
  assert.deepEqual(readFileSync(source), input)
  if (fail) {
    assert(result.status > 0 && result.stderr.trim(), name + ' must report an error')
    return {output, error:result.stderr}
  }
  assert.equal(result.status, 0, result.stderr)
  const written = extra.includes('-k') ? output.replace(/\.svg$/, '-1.svg') : output
  const svg = readFileSync(written, 'utf8')
  rmSync(written)
  return {svg, ms}
}

function stats(ms) {
  const sorted = ms.toSorted((a,b) => a-b)
  const mid = sorted.length / 2
  return {ms, medianMs:(sorted[mid-1] + sorted[mid])/2, minMs:sorted[0], maxMs:sorted.at(-1)}
}

try {
  const references = {}
  for (const [name, xml] of Object.entries(cases)) {
    writeFileSync(join(dir, name + '.drawio'), xml)
    const {svg} = run('tauri', name)
    const reference = normalize(svg)
    if (name === '中文 空格') {
      assert.match(svg, /中文 &amp; ABC-0/)
      assert.throws(() => compare(svg.replace('ABC-0','CHANGED'), reference, name), /differs/)
    }
    if (name === 'large') assert.equal(new Set(svg.match(/node-\d+/g)).size, 400)
    if (name === 'colored') assert.match(svg, /background: #4488ff/)
    if (name === 'multi') {
      assert.match(svg, /FIRST-0/)
      assert.doesNotMatch(svg, /SECOND-0/)
    }
    compare(run('wry', name).svg, reference, name)
    references[name] = reference
    console.log('PASS SVG', name)
  }

  for (const [name, data] of Object.entries({broken:'<mxGraphModel><root>', empty:'', invalid:Buffer.from([255,254])})) {
    writeFileSync(join(dir, name + '.drawio'), data)
    for (const host of Object.keys(hosts)) {
      assert(!existsSync(run(host, name, {fail:true}).output))
    }
    console.log('PASS rejection', name)
  }

  const existing = join(dir, 'multi-wry.svg')
  writeFileSync(existing, 'preserve')
  compare(run('wry', 'multi', {extra:['-k']}).svg, references.multi, 'numbered output')
  assert.equal(readFileSync(existing, 'utf8'), 'preserve')
  compare(run('wry', 'multi').svg, references.multi, 'replaced output')
  const idle = join(dir, 'idle')
  mkdirSync(idle)
  writeFileSync(join(idle, 'index.html'), '<!doctype html><title>Idle</title>')
  const before = readdirSync(dir)
  const failure = run('wry', 'colored', {timeout:1, extra:['--dist',idle], fail:true})
  assert.match(failure.error, /time[ -]?out|timed out/i)
  assert.deepEqual(readdirSync(dir), before)
  console.log('PASS existing output and timeout')

  // Both exporters can pass the initial existence check before either commits.
  const race = join(dir, 'race')
  mkdirSync(race)
  const shared = join(race, 'shared.svg')
  const exportOnce = () => promisify(execFile)(hosts.wry,
    ['-x', '-o', shared, join(dir, 'large.drawio')], {timeout:15000})
  const writers = await Promise.allSettled([exportOnce(), exportOnce()])
  assert.equal(writers.filter(result => result.status === 'fulfilled').length, 1)
  const failureCode = writers.find(result => result.status === 'rejected').reason.code
  assert.equal(failureCode, 1)
  assert.deepEqual(readdirSync(race), ['shared.svg'])
  compare(readFileSync(shared, 'utf8'), references.large, 'concurrent output')
  console.log('PASS concurrent output')

  for (const name of ['中文 空格','large']) {
    if (!rounds) break
    const samples = {tauri:[], wry:[]}
    for (let i = 0; i <= rounds; i++) {
      const order = i % 2 ? ['tauri','wry'] : ['wry','tauri']
      for (const host of order) {
        const {svg, ms} = run(host, name)
        compare(svg, references[name], name)
        if (i) samples[host].push(ms)
      }
    }
    console.log(JSON.stringify({name, tauri:stats(samples.tauri), wry:stats(samples.wry)}))
  }
} finally {
  rmSync(dir, {recursive:true, force:true})
}
