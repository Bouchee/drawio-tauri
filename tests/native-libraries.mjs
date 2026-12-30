// Run with a native release binary. --baseline also accepts an eagerly loaded sidebar.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {cpSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

function exercise(stage,baseline) {
  // Reproduce a drop before the sidebar's first idle slice, regardless of WebView timing.
  let scheduleStyles
  if (stage==='flow' && !baseline) {
    const install = window.installDeferredPalettes
    window.installDeferredPalettes = () => {
      install()
      scheduleStyles = Sidebar.prototype.scheduleStyleToLibsUpdate
      Sidebar.prototype.scheduleStyleToLibsUpdate = () => {}
    }
  }
  const ready = window.desktopReady
  const report = message => window.desktop.invoke('report',{message})
  const check = (ok,label) => { if (!ok) throw Error(label) }
  const wait = ms => new Promise(resolve => setTimeout(resolve,ms))
  window.desktopReady = ui => {
    ready(ui)
    test(ui).then(()=>report('PASS '+stage),e=>report('FAIL '+stage+' '+e+' '+e.stack))
      .finally(()=>window.desktopClose(false,async ()=>'discard'))
  }

  async function test(ui) {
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
    for (let i=0; i<150 && !ui.getCurrentFile()?.fileHandle; i++) await wait(50)
    check(ui.getCurrentFile()?.fileHandle?.name==='library.drawio' && Editor.isSimpleModern(),'open Fusion')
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
          Sidebar.prototype.scheduleStyleToLibsUpdate = scheduleStyles
          sidebar.scheduleStyleToLibsUpdate()
          check(!sidebar.isStyleToLibsLoaded(),'expected pending startup styles')
        }
        drag(sidebar.paletteEntries.general[0])(120)
        const style = shapes()[0]?.style
        check(shapes().length===1 && !sidebar.getShapeName(style) && !sidebar.getKeyStyle(style),'plain rectangle')
        check(count()===start,'rectangle loaded hidden libraries')
        const index = sidebar.getPaletteCells('flowchart').findIndex(item=>item.cells[0].style.includes('flowchart.decision'))
        check(index>=0,'missing decision')
        drag(sidebar.paletteEntries.flowchart[index])(360)
        check(shapes().length===2 && shapes()[1].style.includes('flowchart.decision'),'decision drop')
        check(count()===start,'decision loaded hidden libraries')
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
      const add = sidebar.addBpmn2Palette
      sidebar.addBpmn2Palette = function() {
        this.addBpmn2Palette = add
        throw Error('simulated palette failure')
      }
      check((await search('bpmn data object',true)).length,'failed search after retry')
      check(sidebar.palettes[hidden] && !sidebar.getShownPalettes().includes(hidden),'failed recovery')
      check(new Set(sidebar.getCurrentPaletteOrder()).size===sidebar.getCurrentPaletteOrder().length,'partial registration')
      return
    }
    if (stage==='refresh') {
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
      const drop = drag(results.find(bpmnResult))
      drop(120)
      check(shapes().length===1 && shapes()[0].style.includes('mxgraph.bpmn.'),'missing BPMN shape')
      ui.actions.get('undo').funct()
      check(!shapes().length,'undo')
      ui.actions.get('redo').funct()
      check(shapes().length===1,'redo')
      drop(360)
      check(shapes().length===2,'second drop')
      graph.insertEdge(parent(),null,'',...shapes())
      check(await ui.saveFile(false),'save')
      return
    }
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
}

const binary = resolve(process.argv[2] || 'target/release/drawio-native')
const dir = mkdtempSync(join(tmpdir(),'drawio-libraries-'))
try {
  const web = join(dir,'dist')
  cpSync('dist',web,{recursive:true})
  const bridge = join(web,'desktop.js')
  const source = readFileSync(bridge,'utf8')
  const file = join(dir,'library.drawio')
  for (const stage of ['flow','reopen','search','refresh','note','recent',...(process.argv.includes('--baseline') ? [] : ['retry']),'toggle','restore']) {
    if (stage==='flow' || stage==='search') {
      writeFileSync(file,'<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>')
    }
    writeFileSync(bridge,source+'\n;('+exercise.toString()+')("'+stage+'",'+process.argv.includes('--baseline')+')\n')
    const result = spawnSync(binary,['--dist',web,file],{encoding:'utf8',timeout:30000,
      env:{...process.env,HOME:dir,CFFIXED_USER_HOME:dir,DRAWIO_NATIVE_DATA_DIR:dir,
        DRAWIO_DIAGNOSTICS:'1',WEBVIEW2_USER_DATA_FOLDER:join(dir,'webview')}})
    console.log(result.stderr)
    if (result.error) throw result.error
    assert.equal(result.status,0)
    assert(result.stderr.includes('PASS '+stage),stage)
  }
} finally {
  rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200})
}
