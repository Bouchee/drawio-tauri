// Run after cargo build --release --manifest-path src-native/Cargo.toml on macOS.
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {promisify} from 'node:util'

const run = promisify(execFile)
const binary = resolve(process.argv[2] || 'src-native/target/release/drawio-native')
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
  await Promise.all(['A "中文"','B 空格'].map(async name => {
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
  assert.deepEqual(readdirSync(root).filter(name => name.endsWith('.svg')).sort(), ['A "中文".svg','B 空格.svg'])
  console.log('PASS stale job, premature completion and page close without a deadline')
} finally {
  rmSync(root, {recursive:true,force:true})
}
