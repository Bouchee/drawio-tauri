// Run with a debug native binary and, optionally, a Tauri binary for independent readback.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {chmodSync,cpSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {deflateRawSync} from 'node:zlib'

function exercise({stage,name,label}) {
  const ready = window.desktopReady
  const loads = []
  const install = window.installDesktopFiles
  window.installDesktopFiles = () => {
    install()
    const loaded = App.prototype.fileLoaded
    App.prototype.fileLoaded = function(file,...args) {
      loads.push(file?.fileHandle?.name || 'blank')
      return loaded.call(this,file,...args)
    }
  }
  const {invoke} = window.desktop
  const check = (ok,step) => { if (!ok) throw Error(step) }
  const waitFor = async (test,step) => {
    for (let i=0; i<160; i++) {
      if (test()) return
      await new Promise(resolve => setTimeout(resolve,50))
    }
    throw Error('timeout: '+step)
  }
  const denied = async (command,args) => {
    try { await invoke(command,args) } catch { return }
    throw Error('unexpected success: '+command)
  }
  window.desktopReady = ui => {
    ready(ui)
    // The document becomes visible before startup has released the switch guard.
    const close = window.desktopClose
    window.desktopClose = async (...args) => {
      const result = await close(...args)
      if (args[2]?.entry) window.testOpened = true
      return result
    }
    test(ui).then(() => 'PASS '+stage, err => 'FAIL '+stage+' '+err+' '+err.stack)
      .then(message => invoke('report',{message})).finally(() => window.desktopClose(false,async ()=>'discard'))
  }
  async function test(ui) {
    const graph = ui.editor.graph
    const file = () => ui.getCurrentFile()
    const handle = () => file()?.fileHandle
    const first = () => graph.getChildVertices(graph.getDefaultParent())[0]
    const xml = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>'
    const edit = value => {
      graph.model.setValue(first(),value)
      check(file().isModified(), 'edit not tracked')
    }
    const save = async (as,expected) => {
      check(await ui.saveFile(as),'save '+expected)
      check(!file().isModified() && handle()?.name === expected, 'wrong binding '+expected)
    }
    if (stage === 'fallback') {
      let errors = 0
      ui.handleError = (error,title,done) => { errors++; done?.() }
      await waitFor(() => window.testOpened && file() && graph.isEnabled(),'usable fallback')
      check(errors === 1 && loads.join() === 'blank' && !handle() && !first(),'invalid fallback '+loads)
      await ui.actions.get('open').funct()
      await waitFor(() => first()?.value === '压缩','open after error')
      return
    }
    await waitFor(() => file() && (!name || (window.testOpened && handle()?.name === name)),'load '+name)
    check(loads.length === 1 && loads[0] === (name || 'blank'),'initial loads '+loads)
    ui.editor.autosave = false
    if (label) {
      await waitFor(() => first()?.value === label && graph.container.textContent.includes(label),'label '+label)
      check(!file().isModified(), 'dirty on open')
    }
    if (stage === 'create') {
      graph.insertVertex(graph.getDefaultParent(),null,'原始',100,100,120,60)
      await window.desktopClose(false,async () => 'save')
      check(!handle() && file().isModified(),'cancel first save on close')
      await save(false,'项目 图纸.drawio')
      edit('本地编辑')
      await save(false,'项目 图纸.drawio')
      const original = handle()
      edit('副本')
      check(!await ui.saveFile(true) && handle() === original && file().isModified(),'cancel Save As')
      const fail = file().handleFileError
      let failed = false
      file().handleFileError = () => { failed = true; ui.spinner.stop() }
      check(!await ui.saveFile(true) && failed && handle() === original && file().isModified(),'backup failure')
      file().handleFileError = fail
      await save(true,'副本.drawio')
      await denied('read_document',{id:original.id})
      await denied('write_document',{id:original.id,text:xml})
      await denied('write_document',{path:original.path,text:xml})
      await denied('write_document',{id:handle().id,text:xml,data:'QQ=='})
      // Introduce a second edit after serialization but before the native commit.
      const writable = handle().createWritable
      handle().createWritable = async () => {
        const writer = await writable()
        const close = writer.close
        writer.close = () => { edit('后续修改'); return close() }
        return writer
      }
      edit('副本更新')
      check(!await ui.saveFile(false) && file().isModified() && first().value === '后续修改','late edit lost')
    } else if (stage === 'undo') {
      const original = file()
      edit('撤销')
      ui.actions.get('undo').funct()
      check(file() === original && first().value === label,'first undo replaced file')
    } else if (stage === 'open') {
      const original = file()
      await ui.actions.get('open').funct()
      check(file() === original,'cancel open')
      const onError = ui.handleError
      let failed = false
      ui.handleError = (error,title,done) => { failed = true; done?.() }
      edit('保留编辑')
      await window.desktopClose(true,async () => 'discard',{})
      ui.handleError = onError
      check(failed && file() === original && first().value === '保留编辑' && file().isModified(),'invalid open replaced file')
      await window.desktopClose(true,async () => 'discard',{})
      await waitFor(() => handle()?.name === '压缩.xml' && first()?.value === '压缩','compressed XML')
      edit('保存 XML')
      await save(false,'压缩.xml')
      await save(true,'图形.png')
    } else if (stage === 'png' || stage === 'svg') {
      await denied('write_document',{id:handle().id,text:xml})
      edit(stage+' 编辑')
      await save(false,name)
      if (stage === 'png') await save(true,'图形.svg')
    } else if (stage === 'conflict') {
      const external = async text => {
        const {id} = await invoke('refresh_document',{id:handle().id})
        await invoke('write_document',{id,text,backup:false})
        await invoke('release_document',{id})
      }
      const data = await (await handle().getFile()).text()
      await external(data)
      check(!await invoke('changed',{id:handle().id}), 'metadata-only replacement')
      const replacement = value => '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>'+
        '<mxCell id="2" value="'+value+'" vertex="1" parent="1"><mxGeometry width="90" height="40" as="geometry"/></mxCell></root></mxGraphModel>'
      await external(replacement('刷新'))
      await waitFor(() => first()?.value === '刷新' && !file().isModified(),'clean refresh')
      edit('未保存')
      await external(replacement('外部编辑'))
      await waitFor(() => file().inConflictState,'conflict warning')
      await denied('write_document',{id:handle().id,text:xml})
      check(first().value === '未保存' && file().isModified(),'external edit replaced local')
      await save(true,'保留.drawio')
    } else if (stage === 'readonly') {
      check(!await invoke('writable',{id:handle().id}),'read-only reported writable')
      await denied('write_document',{id:handle().id,text:xml})
    }
  }
}

const binary = resolve(process.argv[2] || 'target/debug/drawio-native')
const tauri = process.argv[3] && resolve(process.argv[3])
const dir = mkdtempSync(join(tmpdir(),'drawio-files-'))
const path = name => join(dir,name)
const web = path('dist')
const desktop = join(web,'desktop.js')
const env = {...process.env, HOME:dir,CFFIXED_USER_HOME:dir,DRAWIO_NATIVE_DATA_DIR:dir,DRAWIO_DIAGNOSTICS:'1',DRAWIO_TEST_DIR:dir,
  WEBVIEW2_USER_DATA_FOLDER:path('webview')}
const read = name => readFileSync(path(name))
const initial = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>'+
  '<mxCell id="2" value="压缩" vertex="1" parent="1"><mxGeometry width="90" height="40" as="geometry"/></mxCell></root></mxGraphModel>'
const compressed = '<mxfile><diagram id="page" name="页面">'+deflateRawSync(encodeURIComponent(initial)).toString('base64')+'</diagram></mxfile>'

try {
  cpSync('dist',web,{recursive:true})
  const base = readFileSync(desktop,'utf8')
  function run(stage,name,label,picks=[]) {
    writeFileSync(path('picks.json'),JSON.stringify(picks))
    writeFileSync(desktop,base+'\n;('+exercise.toString()+')('+JSON.stringify({stage,name,label})+')\n')
    const result = spawnSync(binary,['--dist',web,name ? path(name) : '-c'],{env,cwd:dir,encoding:'utf8',timeout:35000})
    if (result.error) throw result.error
    assert.equal(result.status,0,result.stderr)
    assert.ok(result.stderr.includes('PASS '+stage),result.stderr)
    console.log('PASS',stage,name || '')
  }
  writeFileSync(path('占用.drawio'),initial)
  mkdirSync(path('.$占用.drawio.bkp'))
  writeFileSync(path('损坏.drawio'),'')
  writeFileSync(path('压缩.xml'),compressed)
  run('undo','压缩.xml','压缩')
  run('fallback','损坏.drawio',null,['压缩.xml'])
  run('create',null,null,[null,'项目 图纸.drawio',null,'占用.drawio','副本.drawio'])
  assert.equal(read('占用.drawio').toString(),initial)
  assert.ok(read('.$项目 图纸.drawio.bkp').length > 0)
  run('open','项目 图纸.drawio','本地编辑',[null,'损坏.drawio','压缩.xml','图形.png'])
  assert.equal(read('.$压缩.xml.bkp').toString(),compressed)
  run('png','图形.png','保存 XML',['图形.svg'])
  run('svg','图形.svg','png 编辑')
  assert.equal(read('图形.png').subarray(1,4).toString(),'PNG')
  assert.match(read('图形.svg').toString(),/<svg\b/)
  run('conflict','副本.drawio','副本更新',['保留.drawio'])
  assert.match(read('副本.drawio').toString(),/外部编辑/)
  run('readback','保留.drawio','未保存')
  writeFileSync(path('只读.drawio'),initial)
  chmodSync(path('只读.drawio'),0o444)
  try { run('readonly','只读.drawio','压缩') }
  finally { chmodSync(path('只读.drawio'),0o600) }
  assert.equal(read('只读.drawio').toString(),initial)
  if (tauri) {
    for (const [name,expected] of [['项目 图纸.drawio','本地编辑'],['压缩.xml','保存 XML'],['图形.png','png 编辑'],['图形.svg','svg 编辑']]) {
      const out = name+'.read.xml'
      const result = spawnSync(tauri,['-x','-u','-o',path(out),path(name)],{env,cwd:dir,encoding:'utf8',timeout:30000})
      assert.equal(result.status,0,result.error?.message || result.stderr)
      assert.ok(read(out).toString().includes(expected),'Tauri readback '+name)
    }
    console.log('PASS Tauri readback')
  }
} finally {
  rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:250})
}
