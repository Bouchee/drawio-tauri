import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'

export function checkPalettes(dir, initial, run) {
  const home = mkdtempSync(join(dir,'palettes-'))
  let xml = initial
  for (const stage of ['flow','reopen','search','refresh','note','recent','retry','toggle','restore']) {
    const file = join(home,'palette-'+stage+'.drawio')
    writeFileSync(file,stage==='search' ? initial : xml)
    // A saved recent shape can load its library before the failure hook is installed.
    const fresh = ['note','recent','retry'].includes(stage)
    run([file],new RegExp('PASS palette '+stage),fresh ? mkdtempSync(join(dir,'fresh-')) : home)
    xml = readFileSync(file)
  }
}

// Injected only into the smoke bundle. The eager baseline already has every library.
export async function exercise(ui,stage,baseline=false) {
  const report = message => window.__TAURI__.core.invoke('report',{message})
  const check = (ok,label) => { if (!ok) throw Error(label) }
  const wait = ms => new Promise(resolve => setTimeout(resolve,ms))
  const graph = ui.editor.graph
  const sidebar = ui.sidebar
  const parent = () => graph.getDefaultParent()
  const shapes = () => graph.getChildVertices(parent())
  const count = () => Object.keys(sidebar.palettes).length
  const hidden = 'bpmn2General'
  const search = (term,closed) => new Promise((resolve,reject) =>
    sidebar.searchEntries(term,40,0,resolve,reject,closed,false,true))
  // Exercise the template's real drop handler without depending on window coordinates.
  function drag(entry) {
    let drop
    const create = sidebar.createDragSource
    sidebar.createDragSource = function(elt,handler,...args) {
      drop = handler
      return create.call(this,elt,handler,...args)
    }
    try { entry() } finally { sidebar.createDragSource = create }
    check(drop,'template not draggable')
    return x => drop(graph,new MouseEvent('mouseup'),null,x,100,true)
  }
  check(Editor.isSimpleModern(),'open Fusion')
  ui.editor.autosave = false
  // The local scratchpad can finish loading after the document in WebView2.
  for (let i=0; i<100 && !sidebar.palettes['L.scratchpad']; i++) await wait(30)
  const start = count()
  const visible = sidebar.getShownPalettes()
  await report(JSON.stringify({stage,start,visible}))
  check(visible.includes('general'),'missing general')
  if (stage==='restore') {
    check(visible.includes(hidden) && visible.indexOf(hidden)<visible.indexOf('general'),'configured order')
    const edge = graph.getChildEdges(parent())[0]
    check(shapes().length===2 && shapes().every(c=>c.style.includes('mxgraph.bpmn.')) &&
      edge?.source===shapes()[0] && edge.target===shapes()[1],'reopened BPMN templates and edge')
    sidebar.resetPaletteOrder()
    check(sidebar.getShownPalettes().indexOf('general')<sidebar.getShownPalettes().indexOf(hidden),'reset order')
    return
  }
  check(visible.includes('L.scratchpad') && !visible.includes(hidden),'default libraries')
  if (!baseline) check(!sidebar.palettes[hidden],'eager BPMN palette')
  if (stage==='flow' || stage==='reopen') {
    const enabled = stage==='flow'
    const stored = () => String(mxSettings.getLibraries() || '').split(';').includes('flowchart')
    check(visible.includes('flowchart')===enabled && !!ui.isSimpleLibraryOn('flowchart')===enabled,'flowchart after restart')
    if (enabled) {
      if (!baseline) {
        // Recreate an unindexed sidebar and drop both shapes before the first idle slice.
        // Normal refresh keeps the old maps until the new ones finish.
        sidebar.resetEntries()
        sidebar.endLibMapsRebuild()
        sidebar.refresh()
        check(!sidebar.isStyleToLibsLoaded(),'expected pending styles')
      }
      const beforeDrop = count()
      drag(sidebar.paletteEntries.general[0])(120)
      const style = shapes()[0]?.style
      check(shapes().length===1 && !sidebar.getShapeName(style) && !sidebar.getKeyStyle(style),'plain rectangle')
      check(count()===beforeDrop,'rectangle loaded hidden libraries')
      const index = sidebar.getPaletteCells('flowchart').findIndex(item=>item.cells[0].style.includes('flowchart.decision'))
      check(index>=0,'missing decision')
      drag(sidebar.paletteEntries.flowchart[index])(360)
      check(shapes().length===2 && shapes()[1].style.includes('flowchart.decision'),'decision drop')
      check(count()===beforeDrop,'decision loaded hidden libraries')
      await report(JSON.stringify({beforeDrop,afterDrop:count(),nodes:shapes().length}))
      ui.actions.get('undo').funct()
      check(shapes().length===1,'undo decision')
      ui.actions.get('redo').funct()
      check(shapes().length===2,'redo decision')
      graph.labelChanged(shapes()[0],'提交申请')
      graph.labelChanged(shapes()[1],'审批通过？')
      graph.insertEdge(parent(),null,'',...shapes())
      check(await ui.saveFile(false),'save flowchart')
    } else {
      check(!stored(),'flowchart preference lost')
    }
    const [rect,decision] = shapes()
    const edge = graph.getChildEdges(parent())[0]
    check(rect?.value==='提交申请' && decision?.value==='审批通过？' && decision.style.includes('flowchart.decision') &&
      edge?.source===rect && edge.target===decision,'flowchart labels and endpoints')
    ui.actions.get('shapes').funct()
    let toggle
    for (let i=0; i<100 && !toggle; i++) {
      await wait(20)
      toggle = Array.from(ui.smLibsList?.querySelectorAll('input.geSmLibSwitch') || [])
        .find(input=>input.smId==='flowchart' && input.closest('.geSmLibRow').getClientRects().length)
    }
    const preview = Array.from(ui.smLibsList.querySelectorAll('.geSmLibRowName')).find(el=>el.smId==='bpmn2')
    check(preview?.nodeName==='BUTTON','missing BPMN preview before search')
    preview.click()
    check(ui.smLibPeek?.id==='bpmn2' && !ui.isSimpleLibraryOn('bpmn2'),'BPMN preview')
    sidebar.refresh()
    const panel = ui.smLibPeek?.palettes[0]
    check(ui.smLibPeek?.id==='bpmn2' && panel?.elts[0].isConnected &&
      panel.elts===sidebar.palettes[panel.id] && !ui.isSimpleLibraryOn('bpmn2'),'BPMN preview after refresh')
    ui.goBackSimpleLibraries()
    check(!ui.smLibPeek && !ui.isSimpleLibraryOn('bpmn2') &&
      !sidebar.getShownPalettes().includes(hidden),'preview enabled BPMN')
    // Returning from a preview rebuilds the list.
    toggle = Array.from(ui.smLibsList.querySelectorAll('input.geSmLibSwitch')).find(el=>el.smId==='flowchart')
    check(toggle?.checked===enabled,'flowchart switch')
    toggle.click()
    check(sidebar.getShownPalettes().includes('flowchart')===!enabled && stored()===!enabled,'save flowchart preference')
    ui.goBackSimpleLibraries()
    return
  }
  check(visible.includes('flowchart'),'flowchart not restored')
  if (stage==='note') {
    sidebar.updateStyleToLibs()
    const style = 'shape=note;size=15;align=left;spacingLeft=10;html=1;whiteSpace=wrap;'
    const cell = graph.insertVertex(parent(),null,'',40,40,160,60,style)
    const shown = sidebar.getShownPalettes().join()
    ui.addRecentShapesOfCopies([cell])
    const matches = sidebar.getShapeMatches(style)
    const key = sidebar.getKeyStyle(style)
    check(matches?.some(m => m.lib.id==='sysml' && m.key===key),'expected exact SysML note instead of a similar note')
    check(sidebar.getRecentShapes('sysml')?.length,'missing recent SysML note')
    check(sidebar.getShownPalettes().join()===shown,'copy revealed hidden libraries')
    return
  }
  if (stage==='recent') {
    sidebar.updateStyleToLibs()
    const style = 'shape=mxgraph.bpmn.data2;labelPosition=center;verticalLabelPosition=bottom;align=center;verticalAlign=top;size=15;html=1;'
    const cell = graph.insertVertex(parent(),null,'',40,40,60,60,style)
    ui.addRecentShapesOfCopies([cell])
    check(sidebar.getRecentShapes('bpmn2')?.length,'missing recent shape from hidden library')
    check(!sidebar.getShownPalettes().includes(hidden),'copy revealed BPMN')
    return
  }
  if (stage==='retry') {
    let attempted = false
    const add = sidebar.addBpmn2Palette
    sidebar.addBpmn2Palette = function() {
      attempted = true
      this.addBpmn2Palette = add
      throw Error('simulated palette failure')
    }
    check((await search('bpmn data object',true)).length,'failed search after retry')
    check(attempted && sidebar.palettes[hidden] && !sidebar.getShownPalettes().includes(hidden),'failed recovery')
    check(new Set(sidebar.getCurrentPaletteOrder()).size===sidebar.getCurrentPaletteOrder().length,'partial registration')
    return
  }
  if (stage==='refresh') {
    check(sidebar.getRecentShapes('bpmn2')?.some(item=>item.name==='mxgraph.bpmn.data2'),'missing recent BPMN after reopening')
    await search('bpmn data object',true)
    sidebar.refresh()
    if (!baseline) check(!sidebar.palettes[hidden],'refresh eagerly loaded BPMN')
    sidebar.showEntries('general;bpmn2',false,true)
    check(sidebar.getShownPalettes().includes(hidden),'missing BPMN after refresh')
    sidebar.customEntries = [{entries:[{id:'local',libs:[{title:'User shapes',data:[]}]}]}]
    sidebar.refresh()
    sidebar.showEntries('general;local',false,true)
    check(sidebar.getShownPalettes().includes('local.0'),'missing custom library')
    check(sidebar.palettes[hidden],'custom configuration must use original initialization')
    return
  }
  if (stage==='search') {
    const t = performance.now()
    check((await search('rectangle',false)).length,'first open-only search')
    const results = await search('bpmn data object',true)
    const order = results.map(fn=>fn.parentLibraries?.[0]?.lib)
    await report(JSON.stringify({searchMs:Math.round(performance.now()-t),results:results.length,first:order.slice(0,5)}))
    check(order[0]===hidden,'index order after open-only search')
    check((await search('bpmn data object',true)).map(fn=>fn.parentLibraries?.[0]?.lib).join()===order.join(),'search order')
    const bpmnResult = entry => entry.parentLibraries?.some(lib=>lib.id==='bpmn2')
    check(results.some(bpmnResult),'missing BPMN result in closed libraries')
    check(!(await search('bpmn data object',false)).some(bpmnResult),'closed library in open-only search')
    check((await search('rectangle',false)).length,'search open libraries')
    check(sidebar.getShownPalettes().join()===visible.join(),'search changed visibility')
    const title = sidebar.getPaletteTitle(hidden)
    check(title && title!==hidden,'missing title for BPMN search results')
    if (!baseline) check(!sidebar.palettes[hidden],'search built hidden panels')
    const drop = drag(results.find(bpmnResult))
    drop(120)
    check(shapes().length===1 && shapes()[0].style.includes('mxgraph.bpmn.'),'missing BPMN shape')
    check(sidebar.getRecentShapes('bpmn2')?.some(item=>item.name==='mxgraph.bpmn.data2'),'missing recent BPMN search result')
    ui.actions.get('undo').funct()
    check(!shapes().length,'undo')
    ui.actions.get('redo').funct()
    check(shapes().length===1,'redo')
    drop(360)
    check(shapes().length===2,'second drop')
    const panels = ui.getSimpleLibraryPalettes('bpmn2')
    check(panels.some(p=>p.id===hidden && p.elts[0].isConnected),'BPMN preview after search')
    check(sidebar.getPaletteTitle(hidden)===title,'BPMN title changed after preview')
    check(!ui.isSimpleLibraryOn('bpmn2'),'preview enabled library after search')
    sidebar.showEntries('general;bpmn2',false,true)
    check(sidebar.getShownPalettes().includes(hidden),'show BPMN after search')
    check(sidebar.getCurrentPaletteOrder().filter(id=>id===hidden).length===1,'duplicate BPMN panel')
    check((await search('bpmn data object',true)).length===results.length,'duplicate entries after reveal')
    graph.insertEdge(parent(),null,'',...shapes())
    check(await ui.saveFile(false),'save')
    return
  }
  check(stage==='toggle','unexpected palette stage')
  const t = performance.now()
  sidebar.showEntriesAndReveal('general;bpmn2',false,true)
  await report(JSON.stringify({revealMs:Math.round(performance.now()-t),count:count()}))
  check(sidebar.getShownPalettes().includes(hidden),'missing BPMN')
  const loaded = count()
  sidebar.showEntries('general',false,true)
  check(!sidebar.getShownPalettes().includes(hidden),'BPMN still visible')
  sidebar.showEntries('general;bpmn2',true,true)
  check(count()===loaded && sidebar.getCurrentPaletteOrder().filter(x=>x===hidden).length===1,'duplicate panel')
  sidebar.movePalette(hidden,'general')
}
