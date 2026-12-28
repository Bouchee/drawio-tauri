// Use a debug host for the temporary system picker queue. All windows use real Fusion and disk I/O.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {cpSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

function exercise(stage, a, b, copy) {
  const {invoke} = window.desktop
  const ready = window.desktopReady
  const report = message => invoke('report',{message})
  const check = (value,label) => { if (!value) throw Error(label) }
  const wait = ms => new Promise(resolve => setTimeout(resolve,ms))
  async function until(test,label) {
    for (let i=0; i<150; i++) {
      if (test()) return
      await wait(80)
    }
    throw Error('timeout '+label)
  }
  const create = window.createDrafts
  let writes = 0
  window.createDrafts = (ui,send) => create(ui,async payload => {
    await send(payload)
    if (payload.data) writes++
  })
  window.desktopReady = ui => {
    ready(ui)
    // Loading the file precedes the async release of draft locks and the close guard.
    const close = window.desktopClose
    window.desktopClose = async (...args) => {
      const result = await close(...args)
      if (args[2]?.entry) window.testOpened = true
      return result
    }
    run(ui).catch(err => report('FAIL '+stage+' '+err+' '+err.stack))
  }
  async function run(ui) {
    const graph = ui.editor.graph
    ui.editor.autosave = false
    const file = () => ui.getCurrentFile()
    const handle = () => file()?.fileHandle
    const first = () => graph.getChildVertices(graph.getDefaultParent())[0]
    await until(()=>window.testStartup,'startup')
    const {entry,draft} = window.testStartup
    const name = entry?.name
    const title = name === a ? '甲' : name === b ? '乙' : '未命名'
    if (stage === 'recover' && name) {
      await until(()=>ui.dialog && document.querySelector('.geDialog .gePrimaryBtn'),'recovery prompt')
      document.querySelector('.geDialog .gePrimaryBtn').click()
    }
    await until(()=>file() && !ui.dialog && (!entry || (window.testOpened && handle()?.name === name)),'load '+title)
    const edit = async label => {
      const count = writes
      if (!first()) graph.insertVertex(graph.getDefaultParent(),null,label,80,80,120,60)
      else graph.model.setValue(first(),label)
      check(file().isModified(),'edit '+label)
      window.dispatchEvent(new Event('blur'))
      await until(()=>writes>count,'draft '+label)
      if (handle()) {
        const list = await invoke('file_drafts',{id:handle().id})
        check(!list.length,'live draft offered')
      }
    }
    const answer = async label => {
      const button = () => [...document.querySelectorAll('.geDialog button')].find(b =>
        b.offsetWidth && b.textContent.trim() === mxResources.get(label))
      await until(()=>ui.dialog && button(),label)
      button().click()
    }
    const open = async target => {
      const previous = handle()
      await ui.actions.get('open').funct()
      await until(()=>handle() !== previous && handle()?.name === target && !ui.dialog,'open '+target)
    }
    if (stage === 'crash') {
      check(!draft && (!name || first()?.value === title),'initial '+title)
      await edit(title+'一版')
      await edit(title+'二版')
      if (name === a) await ui.actions.get('new').funct()
      await report('WRITTEN '+title)
    } else if (stage === 'recover') {
      await until(()=>first()?.value === title+'二版' && file().isModified(),'recover '+title)
      check(!!handle() === !!name && !!draft === !name,'recovery binding')
      check(ui.pages.length === (name ? 2 : 1),'page count')
      await report('RESTORED '+title)
      await window.desktopClose(false,async ()=>'discard')
    } else if (stage === 'conflict') {
      if (name) {
        // Each window has its own queue. Check the first pick without reopening the same file.
        const [source] = await window.showOpenFilePicker()
        check(source.name === a, 'unexpected first selection')
        await source.release()
        await edit('本地')
        await ui.actions.get('new').funct()
        await until(()=>file().inConflictState,'same-file conflict')
        const write = invoke('write_document',{id:handle().id,text:ui.getFileData(true)})
        check(await write.then(()=>false,()=>true),'stale write accepted')
        check(first().value==='本地' && file().isModified(),'local changes lost')
        check(await ui.saveFile(true) && handle().name === copy,'save local copy: '+handle()?.name)
        await report('SAVED copy')
      } else {
        check(await invoke('read_document',{id:0}).then(()=>false,()=>true),'cross-window handle')
        await open(a)
        check(first().value==='甲','wrong original')
        await edit('外部')
        check(await ui.saveFile(false),'second window save')
        await report('SAVED original')
      }
      await window.desktopClose()
    } else if (stage === 'quit') {
      if (name) {
        check(first()?.value==='外部','second window did not save')
        await edit('保存退出')
        await ui.actions.get('new').funct()
        await answer('save')
      } else {
        await open(b)
        await edit('保留修改')
        const quit = () => invoke('quit_editors')
        await quit()
        await answer('cancel')
        await until(()=>!ui.dialog,'quit cancelled')
        await wait(300)
        check(file().isModified() && first().value==='保留修改','cancel lost changes')
        let failed = false
        file().handleFileError = () => { failed = true; ui.spinner.stop() }
        await quit()
        await answer('save')
        await until(()=>failed && !ui.dialog,'expected backup failure')
        await edit('仍可编辑')
        await report('PASS cancelled quit and failed save')
        await quit()
        await answer('discardChanges')
      }
    } else {
      check(first()?.value === (name === copy ? '本地' : '保存退出'),'wrong saved label')
      await report('READ '+name)
      await window.desktopClose()
    }
  }
}

const exe = resolve(process.argv[2] || 'src-native/target/debug/drawio-native')
const root = mkdtempSync(join(tmpdir(),'drawio-recovery-'))
const path = name => join(root,name)
const a = '项目 甲.drawio', b = '项目 乙.drawio', copy = '副本.drawio'
const web = path('dist'), desktop = join(web,'desktop.js')
const xml = label => '<mxfile><diagram id="p1" name="第一页"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>'+
  '<mxCell id="2" value="'+label+'" vertex="1" parent="1"><mxGeometry width="120" height="60" as="geometry"/></mxCell>'+
  '</root></mxGraphModel></diagram><diagram id="p2" name="第二页"><mxGraphModel><root><mxCell id="0"/>'+
  '<mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>'
const named = () => readdirSync(root).filter(n=>n.endsWith('.dtmp'))
const drafts = () => readdirSync(path('drafts')).filter(n=>n.endsWith('.json'))

try {
  cpSync('dist',web,{recursive:true})
  const base = readFileSync(desktop,'utf8').replace("invoke('ready')","invoke('ready').then(info=>window.testStartup=info)")
  assert.ok(base.includes('window.testStartup'))
  writeFileSync(path(a),xml('甲'))
  writeFileSync(path(b),xml('乙'))
  async function run(stage,files,expected,picks=[]) {
    writeFileSync(path('picks.json'),JSON.stringify(picks))
    writeFileSync(desktop,base+'\n;('+exercise.toString()+')(...'+JSON.stringify([stage,a,b,copy])+')\n')
    const app = spawn(exe,['--dist',web,...files.map(path)],{cwd:root,stdio:['ignore','ignore','pipe'],timeout:45000,
      env:{...process.env,HOME:root,CFFIXED_USER_HOME:root,DRAWIO_NATIVE_DATA_DIR:root,DRAWIO_TEST_DIR:root,
        DRAWIO_DIAGNOSTICS:'1',WEBVIEW2_USER_DATA_FOLDER:path('webview-'+stage)}})
    let log='',crashed=false
    app.stderr.setEncoding('utf8').on('data',data=>{
      log+=data
      if (log.includes('FAIL ')) app.kill()
      else if (stage==='crash' && !crashed && expected.every(marker=>log.includes(marker))) crashed=app.kill('SIGKILL')
    })
    const [status,signal] = await once(app,'close')
    assert(!log.includes('FAIL '),log)
    if (stage==='crash') assert(crashed && signal==='SIGKILL',log)
    else assert.equal(status,0,log)
    for (const marker of expected) assert.equal(log.split(marker).length,2,log)
    console.log('PASS',stage,expected.join(', '))
  }
  const labels = ['甲','乙','未命名']
  await run('crash',[a,b],labels.map(label=>'WRITTEN '+label))
  assert.equal(named().length,2)
  assert.equal(drafts().length,1)
  const broken = path('drafts/broken.json')
  writeFileSync(broken,'{')
  await run('recover',[a,b],labels.map(label=>'RESTORED '+label))
  assert.deepEqual(named(),[])
  assert.deepEqual(drafts(),['broken.json'])
  assert.equal(readFileSync(broken,'utf8'),'{')
  rmSync(broken)
  assert.equal(readFileSync(path(a),'utf8'),xml('甲'))
  assert.equal(readFileSync(path(b),'utf8'),xml('乙'))
  await run('conflict',[a],['SAVED original','SAVED copy'],[a,copy])
  assert.deepEqual(named(),[])
  mkdirSync(path('.$'+b+'.bkp'))
  await run('quit',[a],['PASS cancelled quit and failed save'],[b])
  assert.equal(readFileSync(path(b),'utf8'),xml('乙'))
  assert.deepEqual(named(),[])
  await run('verify',[a,copy],['READ '+a,'READ '+copy])
} finally {
  rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:250})
}
