// Exercise the real Fusion preview in a disposable copy of the prepared editor.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {appendFileSync, cpSync, mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'

function exercise() {
  const ready = window.desktopReady
  const report = message => window.desktop.invoke('report',{message})
  const wait = ms => new Promise(resolve => setTimeout(resolve,ms))
  const check = (ok, message) => { if (!ok) throw Error(message) }
  const visible = element => {
    const rect = element?.getBoundingClientRect()
    return rect?.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
      rect.left < innerWidth && rect.top < innerHeight && getComputedStyle(element).visibility !== 'hidden'
  }
  window.desktopReady = ui => {
    ready(ui)
    test(ui).catch(async error => {
      await report('FAIL preview ' + error + ' ' + error.stack)
      await window.desktop.invoke('close_editor')
    })
  }
  async function test(ui) {
    const graph = ui.editor.graph
    for (let i=0; i<100 && !ui.getCurrentFile(); i++) await wait(50)
    await wait(300)
    check(window.nativePreview && !window.__TAURI__, 'unexpected host')
    check(Editor.isSimpleModern() && document.querySelector('.geSimpleModern') &&
      document.querySelector('link[href*="fusion.min.css"]')?.sheet, 'missing Fusion')
    for (const [name,panel] of Object.entries({toolbar:ui.smToolPill, sidebar:ui.sidebar.container,
      canvas:graph.container, format:ui.formatContainer})) {
      check(visible(panel), 'not visible: '+name)
    }
    check(ui.getCurrentFile() && graph.isEnabled() && !ui.dialog, 'blank editor not ready')
    check(ui.isSimpleLibraryOn('flowchart'), 'missing default flowchart library')
    for (const enabled of [false,true]) {
      ui.setSimpleLibraryOn('flowchart',enabled)
      check(mxSettings.getLibraries().split(';').includes('flowchart') === enabled, 'flowchart preference')
    }
    for (const command of ['cli_job','open_recent']) {
      const error = await window.desktop.invoke(command,{}).then(() => null, e => e.message)
      check(error === 'Unknown command', 'unexpected access to '+command)
    }
    const page = {svg:'<svg xmlns="http://www.w3.org/2000/svg"/>',width:72,height:72,transparent:false}
    if (mxClient.IS_WIN || mxClient.IS_MAC) {
      const limits = mxClient.IS_MAC ? ui.desktopPdfSeries : ui.desktopPdfBatch
      check(!(ui.desktopPdfSeries && ui.desktopPdfBatch),'ambiguous PDF host')
      check(!!limits?.series===!!mxClient.IS_MAC,'editor PDF response format')
      check(limits?.sheets===8 && limits.bytes===8*1024*1024,'editor PDF limits')
      const rejected = extra => window.desktop.invoke('capture_pdf',{...page,...extra}).then(()=>null,e=>e.message)
      check(await rejected({jobId:0,following:[page.svg]})==='Expired job','CLI job accepted by editor')
      check(await rejected({following:Array(limits.sheets).fill(page.svg)})==='PDF sheet group too large','oversized PDF group')
      if (mxClient.IS_MAC) {
        check(limits.tiles===true,'editor PDF tiles')
        check(await rejected({tiles:[0,2]})==='Invalid PDF layout','empty PDF layout')
        check(await rejected({tiles:[3,3]})==='PDF sheet group too large','oversized PDF layout')
        check(await rejected({tiles:[3,2],following:[page.svg]})==='Invalid PDF layout','mixed PDF sources')
      }
    }
    const error = await window.desktop.invoke('capture_pdf',{...page,width:0}).then(()=>null,e=>e.message)
    check(error === 'Invalid PDF page dimensions', 'invalid PDF dimensions: '+error)
    const bytes = await window.desktop.invoke('capture_pdf',page)
    check(bytes instanceof Uint8Array && new TextDecoder().decode(bytes.slice(0,5)) === '%PDF-', 'PDF after rejection')
    await report('PASS Fusion panels and blank editor')
    const parent = graph.getDefaultParent()
    check(!graph.getChildVertices(parent).length, 'nonempty document')
    const cell = graph.insertVertex(parent,null,'',100,100,120,60)
    graph.scrollCellToVisible(cell,true)
    // Wait for Fusion to finish arranging the canvas before hit-testing the shape.
    let startX, startY, stable = 0
    for (let i=0; i<80 && stable<5; i++) {
      await wait(60)
      const shape = graph.view.getState(cell).shape.node
      const bounds = shape.getBoundingClientRect()
      const x = bounds.x + bounds.width/2, y = bounds.y + bounds.height/2
      stable = x === startX && y === startY && shape.contains(document.elementFromPoint(x,y)) ? stable+1 : 0
      startX = x
      startY = y
    }
    check(stable === 5, 'no stable hit target for drag')
    const start = cell.geometry.clone()
    const mouse = (type,x,y) => {
      const pressed = type !== 'up'
      const options = {bubbles:true,cancelable:true,view:window,pointerId:1,pointerType:'mouse',isPrimary:true,
        clientX:startX+x,clientY:startY+y,button:0,buttons:pressed?1:0}
      const target = document.elementFromPoint(startX+x,startY+y)
      target.dispatchEvent(mxClient.IS_POINTER ? new PointerEvent('pointer'+type,options) : new MouseEvent('mouse'+type,options))
    }
    mouse('down',0,0)
    await wait(50)
    mouse('move',30,20)
    await wait(65)
    mouse('move',70,40)
    await wait(50)
    mouse('up',70,40)
    await wait(100)
    check(cell.geometry.x > start.x && cell.geometry.y > start.y, 'drag did not move the shape')
    graph.startEditingAtCell(cell)
    await wait(120)
    const text = graph.cellEditor.textarea
    check(graph.isEditing() && visible(text), 'no label editor')
    text.textContent = '窗口验证'
    text.dispatchEvent(new Event('input',{bubbles:true}))
    graph.stopEditing(false)
    const scale = graph.view.scale
    graph.zoomIn()
    await wait(400)
    check(graph.view.scale > scale, 'no zoom')
    graph.zoomActual()
    await wait(300)
    check(Math.abs(graph.view.scale-scale)<0.001,'zoom not restored')
    check(graph.view.getState(cell).shape.node.isConnected && graph.container.textContent.includes('窗口验证') &&
      mxUtils.getXml(ui.editor.getGraphXml()).includes('窗口验证'), 'edited label not rendered or serialized')
    check(ui.getCurrentFile().isModified(), 'edit was lost')
    check(!document.querySelector('.geSmShareBtn'), 'unavailable controls')
    await report('PASS shape drag, label and zoom')
    for (const name of ['open','save','saveAs']) {
      check(ui.actions.get(name)?.isEnabled(), 'disabled file command '+name)
    }
    const answer = async label => {
      window.desktop.receive({event:'close-requested'})
      await wait(150)
      check(ui.dialog, 'missing close dialog')
      // The previous dialog can remain in the DOM until its closing animation finishes.
      const buttons = [...ui.dialog.container.querySelectorAll('button')].filter(visible)
      check(buttons.some(b => b.textContent.trim()===mxResources.get('save')), 'missing Save on close')
      const button = buttons.find(b => b.textContent.trim()===mxResources.get(label))
      check(button, 'missing close dialog action '+label)
      button.click()
    }
    await answer('cancel')
    await wait(150)
    check(!ui.dialog && ui.getCurrentFile().isModified() && graph.getModel().contains(cell),'cancel discarded edit')
    await report('PASS file actions and cancelled close')
    await answer('discardChanges')
  }
}

const binary = resolve(process.argv[2] || 'target/release/drawio-native')
const dir = mkdtempSync(join(tmpdir(),'drawio-window-'))
try {
  const web = join(dir,'dist')
  cpSync('dist',web,{recursive:true})
  appendFileSync(join(web,'desktop.js'),'\n;('+exercise.toString()+')()\n')
  const result = spawnSync(binary,['-c','--dist',web],{encoding:'utf8',timeout:30000,
    env:{...process.env, HOME:dir,CFFIXED_USER_HOME:dir,DRAWIO_NATIVE_DATA_DIR:dir,DRAWIO_DIAGNOSTICS:'1',
      WEBVIEW2_USER_DATA_FOLDER:join(dir,'webview')}})
  console.log(result.stderr)
  if (result.error) throw result.error
  assert.equal(result.status,0)
  assert.doesNotMatch(result.stderr,/FAIL preview/)
  assert.match(result.stderr,/PASS file actions and cancelled close/)
} finally {
  rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200})
}
