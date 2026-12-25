// node tests/svg-bench.mjs baseline [candidate [electron]]
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const apps = process.argv.slice(2)
assert(apps.length >= 1 && apps.length <= 3, 'Pass baseline [candidate [electron]] executable paths')
const dir = mkdtempSync(join(tmpdir(),'drawio-svg-'))
try {
  for (const [count, files] of [[1,1],[500,1],[1,6]]) {
    const inputs = Array.from({length:files}, (_,i) => {
      const file = join(dir,'input'+i+'.drawio')
      const cells = Array.from({length:count}, (_,j) =>
        `<mxCell id="${j+2}" vertex="1" parent="1" value="齿轮${i}-${j}"><mxGeometry x="${j%20*120}" y="${Math.floor(j/20)*60}" width="100" height="40" as="geometry"/></mxCell>`)
      writeFileSync(file,'<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>'+cells.join('')+'</root></mxGraphModel>')
      return file
    })
    const samples = apps.map(() => [])
    const baseline = new Map()
    for (let round=0; round<5; round++) {
      const order = [...apps.keys()]
      if (round%2) order.reverse()
      for (const index of order) {
        const out = mkdtempSync(join(dir,'out-'))
        const start = performance.now()
        execFileSync(apps[index],['-x','--timeout','20','-f','svg','-o',out,...inputs],{timeout:45000})
        samples[index].push(Math.round(performance.now()-start))
        const names = readdirSync(out).filter(name=>name.endsWith('.svg')).sort()
        assert.equal(names.length,files)
        names.forEach((name,i) => {
          const svg = readFileSync(join(out,name),'utf8')
          assert.match(svg,/<svg\b[^>]*\bviewBox="/)
          if (index === 2) return // Electron uses a different serializer.
          const labels = new Set(svg.match(/齿轮\d+-\d+/g))
          assert.equal(labels.size,count)
          for (let j=0; j<count; j++) assert(labels.has(`齿轮${i}-${j}`),name)
          const id = svg.match(/ id="(ge-svg-[^"]+)"/)?.[1]
          const normalized = id ? svg.replaceAll(id,'ge-svg') : svg
          if (!index && !round) baseline.set(name,normalized)
          assert.equal(normalized,baseline.get(name),name+' differs from baseline')
        })
      }
    }
    samples.forEach((ms,i)=>console.log(JSON.stringify({
      count, files, exe:apps[i], ms, medianMs:[...ms].sort((a,b)=>a-b)[2]
    })))
  }
} finally {
  rmSync(dir,{recursive:true,force:true})
}
