// Exercise a private pair of binaries. No requests should reach an installed editor.
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join,resolve} from 'node:path'
import {createInterface} from 'node:readline'
import {setTimeout as wait} from 'node:timers/promises'

// Only the test copy of Fusion polls these files. Use ordinary editor actions to
// change user state independently of the MCP transport and revision checks.
function exercise(reopened) {
  const ready = window.desktopReady
  const report = message => window.desktop.invoke('report',{message})
  const wait = ms => new Promise(resolve=>setTimeout(resolve,ms))
  window.desktopReady = ui => {
    ready(ui)
    run(ui).catch(error=>report('FAIL '+error+' '+error.stack))
  }
  async function run(ui) {
    const graph = ui.editor.graph
    const file = () => ui.getCurrentFile()
    while (!window.testStartup || !file() || (window.testStartup.entry && !file().fileHandle)) await wait(40)
    const key = window.testStartup.entry ? 'first' : 'second'
    ui.editor.autosave = false
    if (file().fileHandle && !reopened) {
      file().isAutosave = () => false
      const cell = graph.model.getCell('a')
      graph.model.setValue(cell,'未保存')
      graph.setSelectionCells([cell,graph.model.getCell('e')])
    }
    await report('READY '+key)
    if (!document.hasFocus()) await new Promise(resolve=>window.addEventListener('focus',resolve,{once:true}))
    await report('FOCUS '+key)
    let previous = 0
    for (;;) {
      await wait(60)
      const [step,action,ids] = await (await fetch(key+'.json',{cache:'no-store'})).json()
      if (step <= previous) continue
      previous = step
      switch (action) {
        case 'new': await ui.actions.get('new').funct(); break
        case 'open': await ui.actions.get('open').funct(); break
        case 'next': ui.selectPage(ui.pages[1]); break
        case 'back': ui.selectPage(ui.pages[0]); break
        case 'editing': graph.startEditingAtCell(graph.model.getCell('a')); break
        case 'cancel': graph.stopEditing(true); break
        case 'drag': graph.isMouseDown = true; break
        case 'disabled': graph.setEnabled(false); break
        case 'conflict': file().inConflictState = true; break
        case 'saving': file().savingFile = true; break
        case 'dialog': ui.showDialog(document.createElement('div'),200,100,true,false); break
        case 'reset':
          graph.isMouseDown = file().inConflictState = file().savingFile = false
          graph.setEnabled(true)
          if (ui.dialog) ui.hideDialog()
          break
        case 'user': graph.model.setValue(graph.model.getCell('a'),'用户编辑'); break
        case 'save':
          if (!await ui.saveFile(false)) throw Error('Save failed')
          break
        case 'inspect': {
          const [a,b,e] = ids.map(id=>graph.model.getCell(id))
          const {x,y,width,height} = a.geometry
          if (x!==95 || y!==180 || width!==155 || height!==65 || a.value!=='修改后的输入' ||
              graph.getCellStyle(a).fillColor.toLowerCase()!=='#123456' || b.value!=='输出' ||
              e.source!==a || e.target!==b || e.value!=='传输') throw Error('Unexpected graph state')
          break
        }
        case 'close': return window.desktopClose(false,async ()=>'discard')
        default: throw Error('Unknown test action '+action)
      }
      await report('STEP '+step+' '+action)
    }
  }
}

const source = resolve(process.argv[2] || 'target/debug/drawio-native')
const stage = process.argv[3] || 'read'
assert(['read','edit','undo'].includes(stage))
const root = realpathSync(mkdtempSync(join(tmpdir(),'drawio-live-')))
const path = name => join(root,name)
const suffix = process.platform === 'win32' ? '.exe' : ''
const host = path('drawio-mcp'+suffix), editor = path('drawio-native'+suffix)
const web = path('dist')
const env = {...process.env,HOME:root,CFFIXED_USER_HOME:root,DRAWIO_NATIVE_DATA_DIR:root,DRAWIO_TEST_DIR:root,
  DRAWIO_DIAGNOSTICS:'1',WEBVIEW2_USER_DATA_FOLDER:path('profile')}
const children = []
function start(exe,args,stdio) {
  const proc = spawn(exe,args,{cwd:root,env,stdio,timeout:90000})
  children.push({proc,done:once(proc,'close')})
  return proc
}
async function client() {
  const proc = start(host,[],['pipe','pipe','inherit'])
  const lines = createInterface({input:proc.stdout})[Symbol.asyncIterator]()
  let id = 0
  const send = request => proc.stdin.write(JSON.stringify({jsonrpc:'2.0',...request})+'\n')
  async function request(method,params) {
    send({id:++id,method,params})
    const reply = JSON.parse((await lines.next()).value)
    assert.equal(reply.id,id)
    assert(reply.result,JSON.stringify(reply.error))
    return reply.result
  }
  const {serverInfo} = await request('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'native-live',version:'1'}})
  assert.equal(serverInfo.name,'drawio-mcp')
  assert.equal(serverInfo.version,'0.5.0')
  send({method:'notifications/initialized'})
  assert.equal((await request('tools/list',{})).tools.length,16)
  return async (name,args={},error) => {
    const reply = await request('tools/call',{name,arguments:args})
    const text = reply.content[0].text
    if (error==='race' && reply.isError) { assert.match(text,/changed/); return null }
    assert.equal(!!reply.isError,!!error && error!=='race',name+' '+text.slice(0,300))
    if (reply.isError) return assert.match(text,error)
    return name === 'get_page' ? text : JSON.parse(text)
  }
}

const model = label => '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>'+
  '<mxCell id="a" value="'+label+'" vertex="1" parent="1"><mxGeometry width="120" height="60" as="geometry"/></mxCell>'+
  '<mxCell id="b" vertex="1" parent="1"><mxGeometry x="240" width="120" height="60" as="geometry"/></mxCell>'+
  '<mxCell id="locked" style="locked=1;" vertex="1" parent="1"><mxGeometry x="460" width="80" height="60" as="geometry"/></mxCell>'+
  '<mxCell id="e" edge="1" source="a" target="b" parent="1"><mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel>'
const drawing = label => '<mxfile><diagram id="p1" name="第一页">'+model(label)+'</diagram>'+
  '<diagram id="p2" name="第二页">'+model('换页')+'</diagram></mxfile>'
let log = '', step = 0
async function until(marker) {
  for (let i=0; i<300 && !log.includes('FAIL '); i++) {
    if (log.includes(marker)) return
    await wait(50)
  }
  throw Error('Missing '+marker+'\n'+log)
}
async function action(name,key='first',ids) {
  // Publish a whole command even if the WebView is reading the previous one.
  writeFileSync(path('step.json'),JSON.stringify([++step,name,ids]))
  renameSync(path('step.json'),join(web,key+'.json'))
  await until(name==='close' ? 'native window closed '+(key==='first'?1:2) : 'STEP '+step+' '+name)
}
try {
  cpSync(source,editor)
  cpSync(join(dirname(source),'drawio-mcp'+suffix),host)
  const dll = join(dirname(source),'WebView2Loader.dll')
  if (suffix && existsSync(dll)) cpSync(dll,path('WebView2Loader.dll'))
  cpSync(existsSync('dist')?'dist':'web',web,{recursive:true})
  writeFileSync(join(web,'second.json'),'[0]')
  const desktop = join(web,'desktop.js')
  const base = readFileSync(desktop,'utf8').replace("invoke('ready')","invoke('ready').then(info=>window.testStartup=info)")
  assert.ok(base.includes('window.testStartup'))

  const name = '项目.drawio'
  mkdirSync(path('one'))
  const a = join(root,'one',name), b = path(name)
  writeFileSync(a,drawing('磁盘'))
  writeFileSync(b,drawing('另一个窗口'))
  writeFileSync(path('picks.json'),JSON.stringify([name]))
  const call = await client()
  const active = () => call('get_active_document')
  const page = () => call('get_current_page')
  await call('get_active_document',{},/.+/)
  async function launch(reopened) {
    log = ''
    writeFileSync(join(web,'first.json'),'[0]')
    writeFileSync(desktop,base+'\n;('+exercise.toString()+')('+reopened+')\n')
    const app = start(editor,['--dist',web,a],['ignore','ignore','pipe'])
    app.stderr.setEncoding('utf8').on('data',data=>{ log+=data })
    await until('READY first')
    // A scheduled Windows test can restart in the background. Only activate
    // this test process, while it still owns exactly one window.
    if (process.platform === 'win32') {
      const script = '(New-Object -ComObject WScript.Shell).AppActivate('+app.pid+')'
      execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:8000})
    }
    await until('FOCUS first')
    return app
  }
  async function close() {
    await action('close')
    assert.equal((await children.find(c=>c.proc===app).done)[0],0,log)
    await call('get_active_document',{},/.+/)
  }
  let app = await launch(false)
  const doc = await active()
  assert.equal(doc.path,a)
  assert.equal(doc.unsavedChanges,true)
  assert.equal(doc.editing,false)
  assert.deepEqual(doc.page,{id:'p1',name:'第一页',index:0})
  assert.ok(doc.revision)
  const first = await page()
  assert.equal(first.revision,doc.revision)
  assert.match(first.xml,/未保存/)
  assert.match(await call('get_page',{path:a,page:'0'}),/磁盘/)
  const {selection,revision} = await call('get_selection')
  assert.equal(revision,doc.revision)
  assert.equal(selection.length,2)
  assert.ok(selection.some(c=>c.id==='a' && c.label==='未保存' && c.parent==='1'))
  assert.ok(selection.some(c=>c.id==='e' && c.source==='a' && c.target==='b'))
  await action('new')
  await until('FOCUS second')
  assert.equal((await active()).path,null)
  await action('open','second')
  const second = await page()
  assert.equal(second.path,b)
  assert.notEqual(second.revision,revision)
  assert.match(second.xml,/另一个窗口/)
  const stale = async () => {
    if (stage==='read') return
    const before = await page()
    await call('update_cells',{revision,cells:[{id:'a',label:'旧窗口'}]},/changed/)
    assert.deepEqual(await page(),before)
  }
  await stale()
  await action('close','second')
  assert.equal((await active()).path,a)
  await action('next')
  const next = await page()
  assert.equal(next.page.id,'p2')
  assert.notEqual(next.revision,revision)
  assert.match(next.xml,/换页/)
  await stale()
  await action('back')
  assert.match((await page()).xml,/未保存/)
  assert.equal(readFileSync(a,'utf8'),drawing('磁盘'))
  assert.equal(readFileSync(b,'utf8'),drawing('另一个窗口'))
  console.log('PASS live queries, unsaved vs disk, selection, blank and same-name windows, page switch')
  if (stage!=='read') {
    const cells = [{label:'输入',x:60,y:160},{label:'输出',x:340,y:160}]
    const edit = (id,label) => ({id,label})
    const bad = async (name,args,error) => {
      const before = await page()
      await call(name,{revision:before.revision,...args},error)
      const after = await page()
      assert.equal(after.revision,before.revision)
      assert.equal(after.xml,before.xml)
    }
    await bad('insert_cells',{cells:[cells[0],{...cells[1],width:-1}]},/geometry/)
    await bad('update_cells',{cells:[edit('a','无效'),edit('a','重复')]},/duplicate/)
    await bad('update_cells',{cells:[edit('a','无效'),edit('locked','锁定')]},/locked/)
    await bad('connect_cells',{source:'a',target:'a'},/connection/)
    await action('editing')
    assert.equal((await active()).editing,true)
    await bad('insert_cells',{cells},/busy/)
    await action('cancel')
    for (const mode of ['drag','disabled','conflict','saving','dialog']) {
      await action(mode)
      await bad('insert_cells',{cells},/busy|read-only/)
      await action('reset')
    }
    const before = await page()
    const peer = await client()
    const batch = {revision:before.revision,cells}
    const race = await Promise.all([call,peer].map(send=>send('insert_cells',batch,'race')))
    assert.equal(race.filter(Boolean).length,1)
    const inserted = race.find(Boolean)
    const [source,target] = inserted.ids
    assert.ok(source && target && source!==target)
    assert.notEqual(inserted.revision,before.revision)
    assert.equal((await page()).revision,inserted.revision)
    await bad('update_cells',{revision:before.revision,cells:[edit(source,'迟到')]},/changed/)
    if (stage==='undo') {
      const undone = await call('undo',{revision:inserted.revision})
      assert.equal((await page()).xml,before.xml)
      await bad('undo',{revision:undone.revision},/No current/)
      const changed = await call('update_cells',{revision:undone.revision,cells:[edit('a','工具编辑')]})
      await action('user')
      await bad('undo',{revision:changed.revision},/changed/)
      await bad('undo',{},/No current/)
      assert.match((await page()).xml,/用户编辑/)
      console.log('PASS one-step batch undo, repeat and user-history guards')
    } else {
      const changed = await call('update_cells',{revision:inserted.revision,
        cells:[{id:source,label:'修改后的输入',x:95,y:180,width:155,height:65,fill:'#123456'}]})
      assert.deepEqual(changed.ids,[source])
      assert.notEqual(changed.revision,inserted.revision)
      const edge = await call('connect_cells',{revision:changed.revision,source,target,label:'传输'})
      assert.equal(edge.ids.length,1)
      assert.notEqual(edge.revision,changed.revision)
      const snapshot = await page()
      assert.equal(snapshot.revision,edge.revision)
      assert.match(snapshot.xml,/修改后的输入/)
      assert.match(snapshot.xml,/传输/)
      await action('inspect','first',[source,target,edge.ids[0]])
      assert.equal(readFileSync(a,'utf8'),drawing('磁盘'))
      await action('save')
      assert.equal((await active()).unsavedChanges,false)
      assert.notEqual(readFileSync(a,'utf8'),drawing('磁盘'))
      await action('open')
      assert.equal((await active()).path,b)
      await bad('update_cells',{revision:edge.revision,cells:[edit('a','旧文档')]},/changed/)
      await close()
      app = await launch(true)
      assert.equal((await active()).path,a)
      await action('inspect','first',[source,target,edge.ids[0]])
      assert.match((await page()).xml,/修改后的输入/)
      assert.equal(readFileSync(b,'utf8'),drawing('另一个窗口'))
      console.log('PASS real insert, update, connect, guarded batch, editor state, race, save and reopen')
    }
  }
  await close()
} finally {
  for (const {proc,done} of children) {
    if (proc.stdin) proc.stdin.end()
    else if (proc.exitCode===null) proc.kill()
    await done
  }
  rmSync(root,{recursive:true,force:true,maxRetries:8})
}
