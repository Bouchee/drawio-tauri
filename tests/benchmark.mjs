import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'

const app = process.argv[2] || 'src-tauri/target/aarch64-apple-darwin/release/bundle/macos/draw.io Tauri.app'
const exe = join(app, 'Contents/MacOS/drawio-tauri')
console.log({app, executableBytes: statSync(exe).size,
  appKiB: parseInt(execFileSync('du', ['-sk', app], {encoding:'utf8'}))})

const dir = mkdtempSync(join(tmpdir(), 'drawio-bench-'))
const file = join(dir, '画布.drawio')

async function measure() {
  const start = performance.now()
  const proc = spawn(exe, [file], {env: {...process.env, DRAWIO_DIAGNOSTICS:'1', HOME:dir},
    stdio: ['ignore','ignore','pipe'], timeout: 20000})
  const closed = once(proc, 'close')
  let readyMs
  try {
    for await (const line of createInterface({input:proc.stderr})) {
      const ms = Math.round(performance.now() - start)
      if (line.startsWith('ready ')) readyMs = ms
      if (!line.startsWith('{') || !line.includes('"canvas"')) continue
      const {canvas, local, vertices, rendered, fusion} = JSON.parse(line)
      assert(readyMs && canvas.every(x => x > 0) && local && vertices === 1 && rendered === 1, line)
      assert.equal(fusion,true,line)
      const mainRssKiB = Number(execFileSync('ps', ['-p', String(proc.pid), '-o', 'rss=']))
      assert(mainRssKiB > 0)
      // The existing diagnostic samples the canvas after a fixed two-second delay.
      return {readyMs, canvasSampleMs:ms, mainRssKiB, canvas, rendered, fusion}
    }
    throw Error('No rendered local diagram reported')
  } finally {
    proc.kill()
    await closed
  }
}

try {
  writeFileSync(file, '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
    '<mxCell id="2" value="测试" vertex="1" parent="1"><mxGeometry x="40" y="40" width="100" height="50" as="geometry"/></mxCell></root></mxGraphModel>')
  const runs = []
  for (let i = 0; i < 3; i++) {
    const sample = await measure()
    runs.push(sample)
    console.log(JSON.stringify(sample))
  }
  const median = key => runs.map(run => run[key]).sort((a,b) => a-b)[1]
  console.log('median', {readyMs:median('readyMs'), canvasSampleMs:median('canvasSampleMs'), mainRssKiB:median('mainRssKiB')})
} finally {
  rmSync(dir, {recursive:true, force:true})
}
