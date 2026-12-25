// macOS only. Run with the two app bundles, using disposable diagrams.
import {execFileSync, spawnSync} from 'node:child_process'
import {mkdtempSync,readFileSync,writeFileSync,rmSync,renameSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'

if (process.argv.length !== 4) throw Error("Pass both Tauri and Electron app bundle paths")
const dir = mkdtempSync(join(tmpdir(),'drawio-interop-'))
const apps = [
  [resolve(process.argv[2]),'drawio-tauri'],
  [resolve(process.argv[3]),'draw.io']
]
function convert(i,input,output,...opts) {
  const [app,name] = apps[i]
  console.log('convert',name,input,output)
  const run = spawnSync('/usr/bin/time',['-l',join(app,'Contents/MacOS',name),'-x','--timeout','15',...opts,
    '-o',join(dir,output),join(dir,input)],{encoding:'utf8',timeout:45000,cwd:dir,env:{...process.env,LC_ALL:'C'}})
  assert.equal(run.status,0,run.stderr + run.stdout)
  const data = readFileSync(join(dir,output))
  assert(data.length)
  return {data,seconds:Number(run.stderr.match(/([\d.]+) real/)?.[1]),rssMiB:Number(run.stderr.match(/(\d+)\s+maximum resident set size/)?.[1])/1048576}
}
try {
  const labels = ['机械设计-A8','齿轮-B9']
  const xml = '<mxfile>'+labels.map((v,i)=>`<diagram id="p${i}" name="Page${i}"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" parent="1" value="${v}" vertex="1"><mxGeometry x="20" y="30" width="140" height="60" as="geometry"/></mxCell></root></mxGraphModel></diagram>`).join('')+'</mxfile>'
  writeFileSync(join(dir,'source.drawio'),xml)
  for (const [i,[app,name]] of apps.entries()) {
    console.log(name,execFileSync('du',['-sk',app],{encoding:'utf8'}).trim())
    for (const ext of ['xml','pdf']) {
      const file = name+'.'+ext
      convert(i,'source.drawio',file,'-a',...(ext==='pdf'?['-e']:[]))
      const input = ext==='xml' ? name+'.drawio' : file
      if (file!==input) renameSync(join(dir,file),join(dir,input))
      const {data} = convert(1-i,input,name+'-read-'+ext+'.xml','-u','-a')
      for (const label of labels) assert(data.includes(label),data.toString().slice(0,600))
      console.log('PASS',name,ext,'both pages recovered by other app')
    }
  }
  const samples = [[],[]]
  for(let n=0;n<3;n++) for(const i of [0,1]) {
    const {seconds,rssMiB,data} = convert(i,'source.drawio',i+'-'+n+'.svg')
    assert(data.includes('<svg') && seconds>0 && rssMiB>0)
    samples[i].push({seconds,rssMiB})
  }
  for (const [i,runs] of samples.entries()) {
    const median = k => runs.map(r=>r[k]).sort((a,b)=>a-b)[1]
    console.log(apps[i][1],runs,'median',median('seconds'),median('rssMiB'))
  }
} finally { rmSync(dir,{recursive:true,force:true}) }
