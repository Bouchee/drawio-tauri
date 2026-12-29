import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

const source = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
const host = source('bridge/host.js')
const ipc = source('src-native/src/ipc.js')
const desktop = source('bridge/desktop.js')

function page(fallback = false) {
  const messages = []
  const events = {}
  const window = {
    addEventListener: (name, fn) => { events[name] = fn },
    ipc: {postMessage: text => messages.push(JSON.parse(text))}
  }
  runInNewContext((fallback ? 'delete Uint8Array.prototype.toBase64; ' : '') + ipc,
    {window, setTimeout, clearTimeout, atob, btoa})
  runInNewContext(host, {window})
  return {window, messages, close:events.pagehide, ...window.desktop}
}

test('Tauri preserves binary values, options and native errors', async () => {
  const input = new Uint8Array([0,128,255]).buffer
  const headers = {headers:{width:'1',height:'1'}}
  const result = new Uint8Array([9,8,7])
  const window = {__TAURI__:{core:{invoke:async (command,args,options) => {
    if (command === 'pick') throw 'mx:busy'
    assert.equal(command, 'encode_webp')
    assert.equal(args, input)
    assert.equal(options, headers)
    return result
  }}}}
  runInNewContext(host, {window})
  const {invoke} = window.desktop
  assert.equal(await invoke('encode_webp', input, headers), result)
  await assert.rejects(invoke('pick'), error => error === 'mx:busy')
})

test('Wry print preserves the PDF byte range and paper, or sends no arguments on Windows', async () => {
  const paper = [{width:210000,height:297000},true]
  const bytes = Uint8Array.from({length:50005},(_,i)=>i%256).subarray(2,-1)
  for (const fallback of [false,true]) {
    const p = page(fallback)
    await assert.rejects(p.invoke('print_preview',bytes,{headers:{paper:'invalid'}}))
    assert.equal(p.messages.length,0)
    const mac = p.invoke('print_preview',bytes,{headers:{paper:JSON.stringify(paper)}})
    const win = p.invoke('print_preview')
    assert.deepEqual(p.messages,[
      {command:'print_preview',args:{data:Buffer.from(bytes).toString('base64'),paper},id:1},
      {command:'print_preview',id:2}
    ])
    for (const {id} of p.messages) p.receive({id,result:null})
    await Promise.all([mac,win])
  }
})

test('Wry decodes private PNG readback and empty clipboard acknowledgments', async () => {
  const p = page()
  const data = 'iVBORw0KGgo='
  for (const result of [data,'']) {
    const pending = p.invoke('copy_png',{data})
    p.receive({id:p.messages.at(-1).id,result})
    const bytes = await pending
    assert(ArrayBuffer.isView(bytes))
    assert.deepEqual([...bytes],[...Buffer.from(result,'base64')])
  }
})

test('reverse replies, errors and notifications stay in their own page', async () => {
  const a = page()
  const b = page()
  const first = a.invoke('first', {id:19, command:'data'})
  const second = a.invoke('second')
  const other = b.invoke('first')
  const [one,two] = a.messages
  assert.notEqual(one.id, two.id)
  assert.equal(one.command, 'first')
  assert.deepEqual(one.args, {id:19, command:'data'})
  const received = []
  const off = a.on('host-ready', value => received.push(value))
  const event = {event:'host-ready', payload:{jobId:0}}
  b.receive(event)
  a.receive(event)
  off()
  a.receive(event)
  assert.deepEqual(received, [{jobId:0}])
  a.receive({id:two.id, error:'Unknown command'})
  assert.equal(a.receive({id:two.id, result:'late'}), false)
  a.receive({id:one.id, result:'中文'})
  b.receive({id:b.messages[0].id, result:'other'})
  await assert.rejects(second, /Unknown command/)
  assert.equal(await first, '中文')
  assert.equal(await other, 'other')
})

test('argument serialization can invoke another command, fail or close the page', async () => {
  const p = page()
  let report
  const job = p.invoke('cli_job', {
    get jobId() {
      report = p.invoke('report', {message:'nested'})
      return 0
    }
  })
  const [first, second] = p.messages
  assert.equal(first.command, 'report')
  assert.equal(second.command, 'cli_job')
  assert(first.id < second.id)
  p.receive({id:second.id, result:'job'})
  p.receive({id:first.id, result:null})
  assert.equal(await report, null)
  assert.equal(await job, 'job')

  await assert.rejects(p.invoke('fail', {toJSON() { throw Error('cannot encode') }}), /cannot encode/)
  assert.equal(p.messages.length, 2)
  const empty = p.invoke('empty')
  const last = p.messages.at(-1)
  assert(!('args' in last))
  p.receive({id:last.id, result:null})
  assert.equal(await empty, null)
  await assert.rejects(p.invoke('closing', {toJSON:p.close}), /closed/)
  assert.deepEqual(p.messages.slice(3), [{event:'pagehide'}])
})

test('timeout, transport failure and page close retire outstanding requests', async () => {
  const p = page()
  await assert.rejects(p.invoke('slow', {}, {timeoutMs:5}), /timed out/)
  assert.equal(p.receive({id:p.messages[0].id, result:'late'}), false)
  const malformed = p.invoke('malformed')
  p.receive({id:p.messages.at(-1).id, result:'conflict', error:'failed'})
  await assert.rejects(malformed, /Malformed/)
  const pending = p.invoke('pending')
  const last = p.messages.at(-1).id
  p.window.ipc.postMessage = () => { throw Error('transport failed') }
  await assert.rejects(p.invoke('fail'), /transport failed/)
  p.close()
  await assert.rejects(pending, /closed/)
  assert.equal(p.receive({id:last, result:'late'}), false)
  await assert.rejects(p.invoke('after-close'), /closed/)
})

test('only the accepted final reply retires remaining calls and listeners', async () => {
  const p = page()
  p.on('host-ready', () => assert.fail('notification after shutdown'))
  const final = p.invoke('cli_done', {jobId:0})
  const waiting = p.invoke('report', {message:'waiting'})
  const [one,two] = p.messages
  assert.equal(p.receive({id:one.id+5, terminal:true, result:null}), false)
  assert.equal(p.receive({id:one.id, terminal:true, result:null}), true)
  assert.equal(await final, null)
  await assert.rejects(waiting, /closed/)
  assert.equal(p.receive({id:two.id, result:null}), false)
  assert.equal(p.receive({event:'host-ready',payload:{jobId:0}}), false)
})

test('a failed terminal response is not sent twice, even if reporting fails', async () => {
  const calls = []
  const window = {
    desktopCli:true, cliSvg:true, cliJobId:0, renderCli:async () => '<svg/>',
    addEventListener() {},
    desktop:{invoke:async name => {
      calls.push(name)
      if (name !== 'cli_job') throw Error('disconnected')
    }}
  }
  const failures = []
  runInNewContext(desktop, {window, console:{error:e => failures.push(e.message)}})
  window.desktopReady({})
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['cli_job','cli_done','report'])
  assert.deepEqual(failures, ['disconnected'])
})
