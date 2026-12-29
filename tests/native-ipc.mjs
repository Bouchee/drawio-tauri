// Run after cargo build --release on macOS.
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {promisify} from 'node:util'

const run = promisify(execFile)
const binary = resolve(process.argv[2] || 'target/release/drawio-native')
const root = mkdtempSync(join(tmpdir(), 'drawio-ipc-'))
const web = join(root,'dist')

// A real local page receives the native event before it asks for its diagram.
function exercise() {
  const {on, invoke} = window.desktop
  const off = on('host-ready', async ({jobId}) => {
    off()
    let data
    try {
      const [unknown, report, job] = await Promise.allSettled([
        invoke('unknown'),
        invoke('report', {message:'IPC ready'}),
        invoke('cli_job', {jobId})
      ])
      if (unknown.status !== 'rejected' || !/Unknown command/.test(unknown.reason.message) ||
          report.status !== 'fulfilled' || report.value !== null || job.status !== 'fulfilled') {
        throw Error('Request routing failed')
      }
      const label = atob(job.value.data)
      await invoke('report', {message:job.value.name})
      data = '<svg xmlns="http://www.w3.org/2000/svg"><text>' + label + '</text></svg>'
    } catch (error) {
      return invoke('cli_done', {jobId,error:String(error)})
    }
    // A late second completion must never replace the accepted one.
    await Promise.allSettled([invoke('cli_done', {jobId,data}), invoke('cli_done', {jobId,error:'late'})])
  })
}

function invoke(name, timeout = 5) {
  const input = join(root, name + '.drawio')
  writeFileSync(input, name.startsWith('A') ? 'first' : 'second')
  return run(binary, ['-x', '--dist', web, '--timeout', String(timeout), '-o', join(root,name+'.svg'), input],
    {timeout:10000, env:{...process.env, DRAWIO_DIAGNOSTICS:'1'}})
}

try {
  mkdirSync(web)
  copyFileSync(new URL('../bridge/host.js', import.meta.url), join(web,'host.js'))
  const index = join(web,'index.html')
  writeFileSync(index, `<!doctype html><script src="host.js"></script><script>(${exercise})()</script>`)
  const names = [process.platform === 'win32' ? 'A 中文' : 'A "中文"','B 空格']
  await Promise.all(names.map(async name => {
    const {stderr} = await invoke(name)
    assert.match(stderr, /IPC ready/)
    assert(stderr.includes(name + '.drawio'), stderr)
    const label = readFileSync(join(root,name+'.drawio'), 'utf8')
    assert(readFileSync(join(root,name+'.svg'), 'utf8').includes('<text>'+label+'</text>'))
  }))
  console.log('PASS host-ready, concurrent calls, isolated exports and duplicate completion')

  for (const [command,jobId,reason] of [
    ['cli_job', 1, /Expired job/],
    ['cli_done', 0, /Unexpected export command/]
  ]) {
    writeFileSync(index, `<!doctype html><script>window.desktop.invoke('${command}',{jobId:${jobId}})</script>`)
    await assert.rejects(invoke('invalid'), error => error.code === 1 && reason.test(error.stderr))
  }
  writeFileSync(index, '<!doctype html><script>window.dispatchEvent(new Event("pagehide"))</script>')
  await assert.rejects(invoke('closed', 0), error => error.code === 1 && /IPC page closed/.test(error.stderr))
  assert.deepEqual(readdirSync(root).filter(name => name.endsWith('.svg')).sort(), names.map(name => name+'.svg'))
  console.log('PASS stale job, premature completion and page close without a deadline')

  // The first page never finishes. The next page must get its own deadline and input.
  writeFileSync(index, `<!doctype html><script>
    desktop.on('host-ready', async ({jobId}) => {
      const job = await desktop.invoke('cli_job', {jobId})
      if (jobId !== 1 || window.cliJobId !== 1) return
      await desktop.invoke('cli_done', {jobId, data:'<svg xmlns="http://www.w3.org/2000/svg">'+job.name+'</svg>'})
    })
  </script>`)
  const out = join(root,'batch')
  await assert.rejects(run(binary, ['-x','--dist',web,'--timeout','2','-f','svg','-o',out,
    join(root,'invalid.drawio'),join(root,'closed.drawio')], {timeout:10000}),
    error => error.code === 1 && /invalid\.drawio: Export timed out/.test(error.stderr))
  assert.deepEqual(readdirSync(out), ['closed.svg'])
  assert.match(readFileSync(join(out,'closed.svg'),'utf8'), /closed\.drawio/)
  console.log('PASS timeout isolates the next batch item')

  // A continuation must keep the request sequence alive, but not let old replies win.
  writeFileSync(index, `<!doctype html><script>
    desktop.on('host-ready', async ({jobId}) => {
      while (jobId != null) {
        const job = await desktop.invoke('cli_job', {jobId})
        if (jobId === 1) {
          try { await desktop.invoke('cli_done', {jobId:0, error:'late'}); return }
          catch (error) { if (error.message !== 'Expired job') return }
        }
        const data = jobId === 3 && window.cliJobId === 3 ? '<bad/>' :
          '<svg xmlns="http://www.w3.org/2000/svg">'+window.cliJobId+':'+job.name+'</svg>'
        if (jobId === 2) {
          // No pending Promise accepts this reply. Restart the next job on a fresh page.
          window.ipc.postMessage(JSON.stringify({id:1000,command:'cli_done',args:{jobId,data}}))
          return
        }
        jobId = await desktop.invoke('cli_done', {jobId,data})
      }
    })
  </script>`)
  const reuse = join(root,'reuse')
  const diagrams = ['a.drawio','b.dio','c.xml','d.drawio','e.drawio','f.xml','g.csv','h.drawio'].map(name => {
    const path = join(root,name)
    writeFileSync(path,name)
    return path
  })
  await assert.rejects(run(binary, ['-x','--dist',web,'--timeout','4','-f','svg','-o',reuse,...diagrams],
    {timeout:18000}), error => error.code === 1 && /d\.drawio: Expected an SVG document/.test(error.stderr)
      && !/timed out/.test(error.stderr))
  assert.deepEqual(readdirSync(reuse).sort(), ['a.svg','b.svg','c.svg','e.svg','f.svg','g.svg','h.svg'])
  for (const item of ['0:a.drawio','0:b.dio','0:c.xml','4:e.drawio','4:f.xml','6:g.csv','7:h.drawio']) {
    assert(readFileSync(join(reuse,item[2]+'.svg'),'utf8').includes('>'+item+'</svg>'),item)
  }
  console.log('PASS SVG page reuse, stale replies, rejected handoff, invalid output and import isolation')

  // Cancel an in-flight capture, then verify that subsequent PDF replies reach their own page.
  writeFileSync(index, `<!doctype html><script>
    desktop.on('host-ready', async ({jobId}) => {
      try {
        while (jobId != null) {
          await desktop.invoke('cli_job', {jobId})
          const page = {svg:'<svg xmlns="http://www.w3.org/2000/svg"/>',width:jobId === 1 ? 0 : 144,
            height:72,transparent:false}
          if (jobId === 3) {
            if (window.cliJobId !== 2) throw Error('PDF window not reused')
            for (const old of [page,{...page,jobId:2}]) {
              const stale = await desktop.invoke('capture_pdf',old).then(()=>null,e=>e.message)
              if (stale !== 'Expired job') throw Error('Previous PDF request accepted')
            }
            page.jobId = jobId
          }
          const capture = desktop.invoke('capture_pdf', page)
          if (jobId === 0) window.dispatchEvent(new Event('pagehide'))
          const bytes = await capture
          if (!(bytes instanceof Uint8Array)) throw Error('Expected PDF bytes')
          jobId = await desktop.invoke('cli_done', {jobId, reuse:true, data:btoa(String.fromCharCode(...bytes))})
        }
      } catch (error) {
        if (jobId !== 0) await desktop.invoke('cli_done', {jobId,error:error.message})
      }
    })
  </script>`)
  const pdf = join(root,'pdf')
  const inputs = ['cancel','size','valid','next'].map(name => {
    const path = join(root,name+'.drawio')
    writeFileSync(path,name)
    return path
  })
  await assert.rejects(run(binary, ['-x','--dist',web,'--timeout','5','-o',pdf,...inputs], {timeout:18000}),
    error => error.code === 1 && /IPC page closed/.test(error.stderr) && /Invalid PDF page dimensions/.test(error.stderr))
  assert.deepEqual(readdirSync(pdf).sort(), ['next.pdf','valid.pdf'])
  assert.equal(readFileSync(join(pdf,'valid.pdf')).subarray(0,4).toString(), '%PDF')
  assert.equal(readFileSync(join(pdf,'next.pdf')).subarray(0,4).toString(), '%PDF')
  console.log('PASS cancelled PDF, invalid dimensions, reused page and stale capture rejection')
} finally {
  rmSync(root, {recursive:true,force:true})
}
