// Use only synthetic clipboard events in a disposable Fusion editor. Check OS handoff separately.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {appendFileSync,cpSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

function exercise() {
  const ready = window.desktopReady
  const {invoke} = window.desktop
  const check = (ok,label) => { if (!ok) throw Error(label) }
  async function until(test,label) {
    for (let i=0; i<150; i++) {
      if (test()) return
      await new Promise(resolve => setTimeout(resolve,50))
    }
    throw Error('timeout '+label)
  }
  function send(type,data) {
    const event = new Event(type,{bubbles:true,cancelable:true})
    Object.defineProperty(event,'clipboardData',{value:data})
    return !document.activeElement.dispatchEvent(event)
  }
  function transfer(text,file) {
    const data = new DataTransfer()
    if (text) data.setData('text/plain',text)
    if (file) {
      data.setData('text/html','<span>placeholder</span>')
      data.items.add(file)
    }
    return data
  }
  let writes = 0
  Object.defineProperty(navigator,'clipboard',{value:{
    async read() { return [] },
    async writeText() { writes++; throw new Error('test refusal') }
  }})
  window.desktopReady = ui => {
    ready(ui)
    run(ui).then(() => 'PASS native clipboard',error => 'FAIL '+error+' '+error.stack)
      .then(message => invoke('report',{message})).finally(() => invoke('close_editor'))
  }
  async function run(ui) {
    const graph = ui.editor.graph
    const canvas = () => !ui.dialog && !ui.isBehindModal(graph.container) && !ui.spinner.active
    await until(()=>ui.getCurrentFile() && canvas(),'blank canvas')
    ui.editor.autosave = false
    const layer = graph.getDefaultParent()
    const cells = () => graph.getChildCells(layer,true,true)
    const a = graph.insertVertex(layer,null,'入口',80,80,120,60,'fillColor=#123456;')
    const b = graph.insertVertex(layer,null,'出口',280,80,120,60)
    const edge = graph.insertEdge(layer,null,'连接',a,b)
    function connected() {
      const group = cells()
      const link = group.find(c=>c.edge)
      check(group.length===3 && link?.source?.value==='入口' && link.target?.value==='出口' &&
        group.includes(link.source) && group.includes(link.target) &&
        link.target.geometry.x-link.source.geometry.x===200 &&
        graph.getCellStyle(link.source).fillColor==='#123456','editable connected graph')
    }
    graph.container.focus()
    graph.setSelectionCells([a,b,edge])
    const copy = transfer()
    check(send('copy',copy) && cells().length===3,'copy')
    const xml = copy.getData('text/plain')
    check(xml.includes('mxGraphModel') && xml.includes('入口'),'clipboard XML')

    const errors = []
    // Let handleError stop the image loader before suppressing its modal dialog.
    ui.showError = (title,message) => errors.push(message)
    ui.actions.get('cut').funct()
    await until(()=>writes && errors.length,'rejected cut')
    check(writes===1 && errors.length===1,'cut dispatched twice')
    connected()
    let finish
    navigator.clipboard.writeText = () => new Promise(resolve => { finish = resolve })
    const pending = ui.actions.get('cut').funct()
    check(finish && cells().length===3,'cut before confirmation')
    graph.model.setValue(b,'编辑中')
    finish()
    await pending
    check(graph.model.contains(b) && b.value==='编辑中' && cells().length===3,'late cut deleted edits')
    graph.model.setValue(b,'出口')
    graph.setSelectionCells([a,b,edge])
    const cut = transfer()
    check(send('cut',cut) && cut.getData('text/plain')===xml && !cells().length,'cut')
    ui.undo()
    connected()
    ui.redo()
    check(!cells().length,'redo cut')

    // Fusion menu actions use the async Clipboard API instead of clipboard events.
    let menuXml
    navigator.clipboard.writeText = async value => { menuXml = value }
    navigator.clipboard.read = async () => [{types:['text/plain'],getType:async () => new Blob([menuXml])}]
    ui.undo()
    graph.setSelectionCells([a,b,edge])
    ui.actions.get('copy').funct()
    check(menuXml===xml,'menu copy')
    ui.redo()
    check(!cells().length,'redo after copy')
    ui.actions.get('paste').funct()
    await until(()=>cells().length,'menu paste')
    connected()
    ui.undo()
    check(!cells().length,'undo menu paste')

    const image = document.createElement('canvas')
    image.width = 32
    image.height = 16
    image.getContext('2d').fillRect(0,0,32,16)
    async function bitmap(type) {
      const blob = await new Promise(resolve=>image.toBlob(resolve,type))
      check(blob?.type===type,'image fixture '+type)
      return new File([blob],'sample.'+type.split('/')[1],{type})
    }
    const png = await bitmap('image/png')
    // A denied image write must not invoke the unimplemented desktop export picker.
    const errorsBefore = errors.length
    let fallback = false
    navigator.clipboard.write = async () => { throw Error('image write denied') }
    ui.writeImageToClipboardAsync(resolve => resolve(mxClient.IS_MAC
      ? 'data:image/png;base64,iVBORw0KGgo=' : image.toDataURL(),32,16),
      'image/png',null,() => { fallback = true })
    await until(()=>fallback || errors.length>errorsBefore,'denied PNG')
    check(!fallback && errors.length===errorsBefore+1 && !cells().length,'unexpected PNG export fallback')

    for (const text of [xml,encodeURIComponent(xml)]) {
      check(send('paste',transfer(text,png)),'graph paste')
      connected()
      ui.undo()
      check(!cells().length,'undo paste')
    }
    graph.clearSelection()
    send('cut',transfer())
    send('paste',transfer())
    check(!cells().length,'empty clipboard')
    send('paste',transfer(null,new File(['bad'],'bad.png',{type:'image/png'})))
    await until(()=>errors.length>errorsBefore+1,'invalid PNG error')
    check(errors.length===errorsBefore+2 && canvas(),'invalid PNG left the editor busy')
    check(!cells().length,'invalid PNG inserted')
    // Simulate another document becoming current while FileReader is still decoding.
    const getFile = ui.getCurrentFile
    const other = Object.create(ui.getCurrentFile())
    check(send('paste',transfer(null,png)) && ui.spinner.active,'start async image paste')
    ui.getCurrentFile = () => other
    try { await until(canvas,'late image') } finally { ui.getCurrentFile = getFile }
    check(!cells().length,'image crossed documents')
    for (const file of [png,await bitmap('image/jpeg')]) {
      check(send('paste',transfer(null,file)),'bitmap paste')
      await until(()=>cells().length && canvas(),file.type)
      const [cell] = cells()
      check(cells().length===1 && graph.getCellStyle(cell).image?.startsWith('data:'+file.type) &&
        cell.geometry.width===32 && cell.geometry.height===16,'bitmap instead of HTML '+file.type)
      ui.undo()
      check(!cells().length,'undo bitmap')
    }

    send('paste',copy)
    connected()
    const node = cells().find(c=>c.value==='入口')
    graph.setSelectionCell(node)
    const text = transfer('文字')
    send('paste',text)
    check(node.value==='文字' && cells().length===3,'plain text label')
    graph.startEditingAtCell(node)
    await until(()=>graph.isEditing() && graph.cellEditor.textarea?.contains(document.activeElement),'label')
    function leaveTextAlone() {
      for (const type of ['copy','cut','paste']) check(!send(type,text),'intercepted text '+type)
      check(cells().length===3 && text.getData('text/plain')==='文字','text affected diagram')
    }
    leaveTextAlone()
    graph.stopEditing(true)
    const field = document.createElement('input')
    ui.showDialog(field,250,80,true,true)
    field.focus()
    leaveTextAlone()
    window.desktopMenu('cut')
    window.desktopMenu('paste')
    check(cells().length===3 && graph.model.contains(node),'modal menu')
    ui.hideDialog()
    await until(canvas,'dialog closed')
    graph.container.focus()
    graph.setSelectionCell(node)
    const file = ui.getCurrentFile()
    const editable = file.isEditable
    file.isEditable = () => false
    try {
      await ui.actions.get('cut').funct()
      send('cut',transfer())
      send('paste',copy)
      check(cells().length===3 && graph.model.contains(node),'read-only file')
    } finally { file.isEditable = editable }
    graph.setEnabled(false)
    send('cut',transfer())
    send('paste',copy)
    check(cells().length===3 && graph.model.contains(node),'read-only canvas')
    graph.setEnabled(true)
    graph.removeCells(cells())
    graph.clearSelection()
    send('paste',transfer(null,png))
    await until(()=>cells().length===1 && canvas(),'PNG before save')
    const saved = graph.getCellStyle(cells()[0]).image
    check(saved?.startsWith('data:image/png') && await ui.saveFile(false),'save pasted PNG')
    await ui.pickFile()
    await until(()=>ui.getCurrentFile()!==file && canvas(),'reopen pasted PNG')
    const reopened = graph.getChildVertices(graph.getDefaultParent())
    check(reopened.length===1 && graph.getCellStyle(reopened[0]).image===saved,'PNG changed on reopen')
  }
}

const exe = resolve(process.argv[2] || 'src-native/target/debug/drawio-native')
const dir = mkdtempSync(join(tmpdir(),'drawio-clipboard-'))
const web = join(dir,'dist')
try {
  writeFileSync(join(dir,'picks.json'),JSON.stringify(['bitmap.drawio','bitmap.drawio']))
  cpSync('dist',web,{recursive:true})
  appendFileSync(join(web,'desktop.js'),'\n;('+exercise.toString()+')()\n')
  const result = spawnSync(exe,['-c','--dist',web],{cwd:dir,encoding:'utf8',timeout:35000,
    env:{...process.env,HOME:dir,CFFIXED_USER_HOME:dir,DRAWIO_NATIVE_DATA_DIR:dir,DRAWIO_TEST_DIR:dir,
      DRAWIO_SMOKE_TEST:'1',DRAWIO_DIAGNOSTICS:'1',WEBVIEW2_USER_DATA_FOLDER:join(dir,'webview')}})
  if (result.error) throw result.error
  assert.equal(result.status,0,result.stderr)
  assert.match(result.stderr,/PASS native clipboard/)
  console.log('PASS native clipboard, graph XML, rejected cut, undo, PNG, JPEG, text focus and PNG file readback')
} finally {
  rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:250})
}
