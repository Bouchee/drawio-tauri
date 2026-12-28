// Synthetic events exercise Fusion in a debug host. Check native device routing separately.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {appendFileSync,cpSync,existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

function exercise(png, restart) {
  const ready = window.desktopReady
  const {invoke} = window.desktop
  const check = (ok,label) => { if (!ok) throw Error(label) }
  const wait = ms => new Promise(resolve=>setTimeout(resolve,ms))
  Object.defineProperty(navigator,'clipboard',{value:{read:async()=>[]}})
  window.desktopReady = ui => {
    ready(ui)
    test(ui).then(()=>'PASS pointer',e=>'FAIL '+e+' '+e.stack)
      .then(message=>invoke('report',{message})).finally(()=>invoke('close_editor'))
  }
  async function test(ui) {
    const graph = ui.editor.graph
    const canvas = graph.container
    const mac = mxClient.IS_MAC
    for (let i=0; i<120 && (!ui.getCurrentFile() || ui.isBehindModal(canvas)); i++) await wait(50)
    check(ui.getCurrentFile() && !ui.dialog && graph.isEnabled(),'blank editor')
    ui.editor.autosave = false
    if (restart) {
      check(Graph.zoomWheel === false,'wheel setting lost after restart')
      return
    }
    check(Graph.zoomWheel,'default wheel zoom')
    graph.zoomTo(1)
    await wait(400)
    const scale = () => graph.view.scale
    const original = () => Math.abs(scale()-1)<0.001
    async function wheel(target,deltaY,options={},precise=false) {
      const r = target.getBoundingClientRect()
      const event = new WheelEvent('wheel',{bubbles:true,cancelable:true,clientX:r.left+r.width/2,
        clientY:r.top+r.height/2,deltaY,...options})
      if (mac) window.desktopPrecise = precise
      else Object.defineProperties(event,{wheelDeltaX:{value:-(options.deltaX||0)},
        wheelDeltaY:{value:precise ? -deltaY : -120*Math.sign(deltaY)}})
      const free = target.dispatchEvent(event)
      await wait(700)
      return free
    }
    if (!mac) {
      const probe = Object.create(graph)
      probe.lastWheelTime = null
      const trackpad = (deltaY,timeStamp) => probe.isTrackpadWheelEvent({
        deltaMode:0,deltaX:0,deltaY,wheelDeltaX:0,wheelDeltaY:-120,timeStamp})
      check(trackpad(120,0) && trackpad(40,50) && !trackpad(40,500) && !trackpad(120,550),'gesture grouping')
    }
    check(!await wheel(canvas,-40) && scale()>1,'wheel zoom in '+scale())
    check(!await wheel(canvas,40) && original(),'wheel zoom out '+scale())
    // Synthetic unconsumed events do not perform the browser's default scroll.
    check(await wheel(canvas,12,{},true) && original(),'vertical trackpad handoff')
    check(await wheel(canvas,0,{deltaX:12},true) && original(),'horizontal trackpad handoff')
    const top = canvas.scrollTop
    await wheel(canvas,top>0 ? -12 : 12,{altKey:true})
    check(original() && canvas.scrollTop!==top,'Alt scroll')
    const left = canvas.scrollLeft
    await wheel(canvas,left>0 ? -12 : 12,{altKey:true,shiftKey:true})
    check(original() && canvas.scrollLeft!==left,'Alt+Shift scroll')
    Graph.zoomWheel = false
    check(await wheel(canvas,-40) && original(),'wheel zoom disabled')
    await wheel(canvas,-40,{altKey:true})
    check(scale()>1,'Alt zoom')
    await wheel(canvas,40,{ctrlKey:true})
    check(original(),'Ctrl zoom')
    Graph.zoomWheel = true
    await wheel(canvas,-9.5,{ctrlKey:true},true)
    check(scale()>1,'pinch zoom')
    graph.zoomTo(1)
    for (const panel of [ui.sidebar.container,ui.formatContainer]) {
      await wheel(panel,-40)
      check(original(),'panel changed canvas zoom')
    }
    const field = document.createElement('textarea')
    ui.showDialog(field,250,80,true,true)
    field.focus()
    await wheel(field,-40)
    await wheel(canvas,-40)
    check(original() && document.activeElement===field,'modal wheel')
    ui.hideDialog()
    await wait(350)
    await invoke('report',{message:'PASS Fusion wheel, gesture grouping, modifiers and panels'})

    const menu = graph.popupMenuHandler
    function popup(cell) {
      const event = new MouseEvent('contextmenu',{button:2,clientX:100,clientY:100})
      menu.popup(100,100,cell,event)
      try {
        check(menu.isMenuShowing(),'missing popup')
        // Fusion places common selection commands in a compact row of buttons.
        const labels = Array.from(menu.tbody.querySelectorAll('*'))
          .filter(node=>!node.childElementCount).map(node=>node.textContent.trim())
        // Copy and Duplicate share the same label in Simplified Chinese.
        const titles = ['copy','duplicate'].map(name => ui.actions.get(name).getTitle())
        for (const title of new Set(titles)) {
          const count = cell ? titles.filter(text=>text===title).length : 0
          check(labels.filter(text=>text===title).length===count,'popup '+title+' '+labels.filter(Boolean).join('|'))
        }
      } finally { menu.hideMenu() }
      check(!menu.isMenuShowing() && graph.getSelectionCell()==cell,'popup dismissal')
    }
    graph.clearSelection()
    popup(null)
    const cell = graph.insertVertex(graph.getDefaultParent(),null,'图形',80,80,100,50)
    graph.setSelectionCell(cell)
    popup(cell)
    const reject = async (command,args) => {
      const error = await invoke(command,args).then(()=>null,e=>e.message)
      check(error,'accepted invalid '+command)
      return error
    }
    const error = await reject('image_menu',{labels:['Save','Copy'],token:0})
    check(error==='Invalid image menu','image menu validation '+error)
    await invoke('image_menu',mac ? {labels:[],token:1} : {token:null})
    const file = ui.getCurrentFile()
    const pick = () => invoke('pick',{purpose:'image',source:null,name:'download.png',filters:[]})
    const image = await (await fetch('data:image/png;base64,'+png)).blob()
    await ui.saveEmbeddedImage(image,'download.png',()=>true) // Cancelled picker
    let current = true
    await ui.saveEmbeddedImage(image,'download.png',()=>{
      const valid = current
      current = false // Target changed while the picker was open.
      return valid
    })
    const invalid = await pick()
    await reject('write_image',{id:invalid.id,data:'!'})
    await reject('write_image',{id:invalid.id,data:png})
    await ui.saveEmbeddedImage(image,'download.png',()=>true)
    check(ui.getCurrentFile()===file && file.isModified() && !file.fileHandle,'image save rebound document')
    localStorage.setItem(Editor.configurationKey,JSON.stringify({zoomWheel:false}))
    await wait(600)
  }
}

const exe = resolve(process.argv[2] || 'src-native/target/debug/drawio-native')
const dir = mkdtempSync(join(tmpdir(),'drawio-pointer-'))
const web = join(dir,'dist')
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
try {
  cpSync('dist',web,{recursive:true})
  writeFileSync(join(dir,'picks.json'),JSON.stringify([null,'expired.png','invalid.png','图片.png']))
  for (const restart of [false,true]) {
    cpSync('dist/desktop.js',join(web,'desktop.js'))
    appendFileSync(join(web,'desktop.js'),'\n;('+exercise.toString()+')('+JSON.stringify(png)+','+restart+')\n')
    const result = spawnSync(exe,['-c','--dist',web],{cwd:dir,encoding:'utf8',timeout:35000,
      env:{...process.env,HOME:dir,CFFIXED_USER_HOME:dir,DRAWIO_NATIVE_DATA_DIR:dir,DRAWIO_TEST_DIR:dir,
        DRAWIO_SMOKE_TEST:'1',DRAWIO_DIAGNOSTICS:'1',WEBVIEW2_USER_DATA_FOLDER:join(dir,'webview')}})
    if (result.error) throw result.error
    assert.equal(result.status,0,result.stderr)
    assert.match(result.stderr,/PASS pointer/)
  }
  for (const name of ['invalid.png','expired.png']) assert(!existsSync(join(dir,name)))
  assert.deepEqual(readFileSync(join(dir,'图片.png')),Buffer.from(png,'base64'))
  console.log('PASS native wheel, restart, modifiers, local menus and image command boundaries')
} finally {
  rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:250})
}
