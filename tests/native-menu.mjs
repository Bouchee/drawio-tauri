// Run with a debug host. DOM shortcuts exercise Fusion; the OS accelerators need separate desktop checks.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {appendFileSync,cpSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

function exercise(name,copy) {
  const ready = window.desktopReady
  const {invoke} = window.desktop
  const check = (ok,label) => { if (!ok) throw Error(label) }
  const wait = ms => new Promise(resolve => setTimeout(resolve,ms))
  async function until(test,label) {
    for (let i=0; i<150; i++) {
      if (test()) return
      await wait(50)
    }
    throw Error('timeout '+label)
  }
  window.desktopReady = ui => {
    ready(ui)
    test(ui).then(() => 'PASS native menus',error => 'FAIL '+error+' '+error.stack)
      .then(message => invoke('report',{message})).finally(() => invoke('close_editor'))
  }
  async function test(ui) {
    const graph = ui.editor.graph
    const file = () => ui.getCurrentFile()
    const cells = () => graph.getChildVertices(graph.getDefaultParent())
    const canvas = () => !ui.dialog && !ui.isBehindModal(graph.container) && !ui.spinner.active
    await until(() => file() && canvas(),'blank canvas')
    ui.editor.autosave = false
    const mac = mxClient.IS_MAC
    const edit = key => window.desktopMenu(mac ? 'edit/'+key : key)
    function shortcut(letter,shiftKey=false,target=graph.container) {
      const code = letter.charCodeAt(0)
      const event = new KeyboardEvent('keydown',{key:letter.toLowerCase(),code:'Key'+letter,
        ctrlKey:!mac,metaKey:mac,shiftKey,bubbles:true,cancelable:true})
      Object.defineProperties(event,{keyCode:{value:code},which:{value:code}})
      target.dispatchEvent(event)
    }
    function fileMenu(command) {
      const keys = ['new','open','save','saveAs','close']
      if (mac) {
        ui.updateAppMenu()
        const {menus,blocked} = window.desktopMenus.readMenus(JSON.parse(ui.lastAppMenu))
        check(!blocked && menus.map(m=>m.key).join(' ')==='file edit view arrange help','menu order')
        const items = menus[0].items.filter(item=>keys.includes(item.key))
        check(items.map(item=>item.key).join()===keys.join() && items.every(item=>item.label),'File menu')
        if (command) window.desktopMenu('file/'+command)
      } else {
        const popup = new mxPopupMenu(()=>{})
        popup.showDisabled = true
        try {
          ui.menus.get('diagram').funct(popup,null)
          const rows = Array.from(popup.tbody.rows)
          for (const key of [...keys,'exit']) {
            const items = rows.filter(row=>row.cells[1]?.textContent === ui.actions.get(key).getTitle())
            check(items.length===1,'File menu '+key)
            if (key === command) items[0].activate(new MouseEvent('click'))
          }
        } finally { popup.destroy() }
      }
    }
    for (const [command,args,expected] of [
      ['interface_zoom',{scale:0},'Invalid interface zoom'],
      ['editor_fullscreen',{toggle:'yes'},'Invalid fullscreen request'],
      ['update_menu',{menus:[{id:'quit',label:'Quit'}]},mac?'Invalid editor menu':'Unknown command']
    ]) {
      const error = await invoke(command,args).then(()=>null,e=>e.message)
      check(error===expected,'invalid '+command+': '+error)
    }
    fileMenu()
    if (!mac) {
      const help = new mxPopupMenu(()=>{})
      try { ui.menus.get('help').funct(help,null) } finally { help.destroy() }
    }
    graph.container.focus()
    const cell = graph.insertVertex(graph.getDefaultParent(),null,'原图',80,80,120,60)
    graph.model.setValue(cell,'修改')
    shortcut('Z')
    check(cell.value==='原图','canvas undo')
    shortcut(mac?'Z':'Y',mac)
    check(cell.value==='修改','canvas redo')
    graph.clearSelection()
    edit('selectAll')
    check(graph.getSelectionCell()===cell,'canvas select all')
    graph.startEditingAtCell(cell)
    await until(()=>graph.isEditing() && graph.cellEditor.textarea?.contains(document.activeElement),'label editor')
    const label = graph.cellEditor.textarea
    if (mac) edit('undo')
    else shortcut('Z',false,label)
    check(graph.isEditing() && cell.value==='修改' && label.textContent.includes('修改'),
      'empty label undo escaped to canvas: editing='+graph.isEditing()+' value='+cell.value)
    getSelection().collapse(label,0)
    edit('selectAll')
    check(getSelection().toString().includes('修改'),'label selection')
    check(document.execCommand('insertText',false,'新标签') && label.textContent==='新标签','label insert')
    if (mac) edit('undo')
    else shortcut('Z',false,label)
    check(graph.isEditing() && cell.value==='修改' && label.textContent==='修改','label undo')
    if (mac) edit('redo')
    else shortcut('Y',false,label)
    check(graph.isEditing() && cell.value==='修改' && label.textContent==='新标签','label redo')
    graph.stopEditing(true)
    graph.clearSelection()
    const save = ui.saveFile
    const saves = []
    ui.saveFile = (...args) => {
      const result = save.apply(ui,args)
      saves.push(result)
      return result
    }
    const field = document.createElement('input')
    ui.showDialog(field,250,80,true,true)
    field.focus()
    check(document.execCommand('insertText',false,'文本') && field.value==='文本','input insert')
    edit('undo')
    check(!field.value && cell.value==='修改','input undo')
    edit('redo')
    check(field.value==='文本','input redo')
    edit('selectAll')
    check(field.selectionStart===0 && field.selectionEnd===2 && graph.isSelectionEmpty(),'input select all')
    shortcut('S')
    window.desktopMenu(mac?'file/save':'save')
    check(!saves.length && file().isModified(),'modal allowed save')
    ui.hideDialog()
    await until(canvas,'dialog closed')
    graph.container.focus()
    window.desktopMenu('zoomIn')
    await until(()=>graph.view.scale>1,'canvas zoom')
    window.desktopMenu('resetView')
    await until(()=>graph.view.scale===1,'reset zoom')
    for (const command of ['desktopZoomIn','desktopResetZoom']) {
      const zoom = ui[command]
      let pending
      ui[command] = () => pending = zoom()
      try { window.desktopMenu(command) } finally { ui[command] = zoom }
      check(pending instanceof Promise,command)
      await pending
      check(graph.view.scale===1,'interface changed canvas scale')
    }
    check(ui.actions.get('fullscreen').isSelected()===await invoke('editor_fullscreen',{toggle:false}),'fullscreen')
    shortcut('S')
    check(await saves[0] && saves.length===1 && file().fileHandle.name===name && !file().isModified(),'shortcut save')
    graph.model.setValue(cell,'副本')
    shortcut('S',true)
    check(await saves[1]===false && saves.length===2 && file().fileHandle.name===name && file().isModified(),'cancel Save As')
    fileMenu('saveAs')
    check(await saves[2] && saves.length===3 && file().fileHandle.name===copy && !file().isModified(),'menu Save As')
    fileMenu('open')
    await until(()=>file()?.fileHandle?.name===name && cells()[0]?.value==='修改','reopen original')
    window.desktopMenu(null)
    window.desktopMenu('constructor')
  }
}

const exe = resolve(process.argv[2] || 'src-native/target/debug/drawio-native')
const dir = mkdtempSync(join(tmpdir(),'drawio-menu-'))
const web = join(dir,'dist')
const name = '项目 甲.drawio', copy = '项目 乙.drawio'
try {
  cpSync('dist',web,{recursive:true})
  writeFileSync(join(dir,'picks.json'),JSON.stringify([name,null,copy,name]))
  appendFileSync(join(web,'desktop.js'),'\n;('+exercise.toString()+')(...'+JSON.stringify([name,copy])+')\n')
  const result = spawnSync(exe,['-c','--dist',web],{cwd:dir,encoding:'utf8',timeout:35000,
    env:{...process.env,HOME:dir,CFFIXED_USER_HOME:dir,DRAWIO_NATIVE_DATA_DIR:dir,DRAWIO_TEST_DIR:dir,
      DRAWIO_DIAGNOSTICS:'1',WEBVIEW2_USER_DATA_FOLDER:join(dir,'webview')}})
  if (result.error) throw result.error
  assert.equal(result.status,0,result.stderr)
  assert.match(result.stderr,/PASS native menus/)
  assert.match(readFileSync(join(dir,copy),'utf8'),/副本/)
  console.log('PASS native menus, text and canvas focus, modal guard, save, cancel, Save As and reopen')
} finally {
  rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:250})
}
