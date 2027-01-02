import {test} from 'node:test'
import assert from 'node:assert/strict'

test('startup restore respects explicit library opens and closes', async () => {
  const {runInNewContext} = await import('node:vm')
  const {readFileSync} = await import('node:fs')
  const script = ['import','library'].map(name=>readFileSync(new URL('../bridge/'+name+'.js',import.meta.url),'utf8')).join('\n')
  const app = readFileSync(new URL('../dist/js/app.min.js',import.meta.url),'utf8')
  const loader = app.match(/EditorUi\.prototype\.loadLibrary=function[\s\S]*?(?=EditorUi\.prototype\.getLibraryStorageHint=)/)[0]
  const xml = '<mxlibrary>[]</mxlibrary>'
  for (const order of ['restore-first','open-first','closed','closing']) {
    const loaded = [], released = [], registered = []
    const source = id => ({id,release:()=>released.push(id)})
    const reading = Promise.withResolvers(), resume = Promise.withResolvers()
    const restored = {...source(1),getFile:async () => ({
      text() { reading.resolve(); return resume.promise }
    })}
    const forget = Promise.withResolvers()
    const invoke = async (command,args) => {
      if (command === 'remember_library') registered.push(args.id)
      if (command === 'restore_libraries') return [[restored,'Fa']]
      if (command === 'forget_library' && order === 'closing') return forget.promise
      return 'Fa'
    }
    const window = {}
    let parses = 0, loads = 0
    const ui = {
      pickLibrary(){}, saveLibrary(){}, closeLibrary(){ this.openLibraries = [] }, showSidebar(){},
      libraryLoaded(file,images,title,expand,tags) {
        assert.equal(file.getHash(),'Fa')
        assert.equal(title,'Local')
        assert.equal(tags,'Tags')
        loaded.push(file.desktopSource.id)
        this.openLibraries = [{file}]
      }
    }
    runInNewContext(loader+script,{
      window, EditorUi:{prototype:ui}, mxResources:{get:key=>key},
      LocalLibrary:class { constructor(ui,data){this.getData=()=>data} isModified(){return this.modified} },
      mxUtils:{parseXml:data=>{parses++;return {documentElement:{nodeName:'mxlibrary',data,
        getAttribute:key=>key==='title'?'Local':'Tags'}}},getTextContent:node=>node.data===xml?'[]':'{}'}
    })
    const load = ui.loadLibrary
    ui.loadLibrary = function(...args){loads++;return load.apply(this,args)}
    const pending = window.installLibraries(ui,entry=>entry,invoke)
    await reading.promise
    if (order !== 'restore-first') await ui.openDesktopLibrary(source(2),xml)
    // The sidebar close button removes its entry before calling closeLibrary.
    const closing = order === 'closed' || order === 'closing' ? ui.closeLibrary(ui.openLibraries.shift().file) : null
    if (order === 'closed') await closing
    resume.resolve(xml)
    await pending
    if (order === 'restore-first') await ui.openDesktopLibrary(source(2),xml)
    assert.deepEqual(loaded,order === 'restore-first' ? [1,2] : [2])
    if (closing) {
      forget.resolve()
      await closing
      assert.deepEqual(released,order === 'closing' ? [1,2] : [2,1])
      assert.equal(ui.openLibraries.length,0)
      await ui.openDesktopLibrary(source(3),xml)
      assert.deepEqual(loaded,[2,3])
      continue
    }
    assert.deepEqual(released,[1])
    ui.openLibraries[0].file.modified = true
    await assert.rejects(ui.openDesktopLibrary(source(3),xml),/unsavedChanges/)
    await ui.closeLibrary(ui.openLibraries[0].file)
    assert.deepEqual(released,[1,3,2])
    await assert.rejects(ui.openDesktopLibrary(source(4),'<mxlibrary>{}</mxlibrary>'),/notALibraryFile/)
    assert.deepEqual(released,[1,3,2,4])
    assert.deepEqual(registered,[2,3])
    assert.equal(loads,parses)
    assert.equal(parses,order === 'restore-first' ? 4 : 3)
  }
})

test('a delayed URL image cannot open in another document', async () => {
  const {runInNewContext} = await import('node:vm')
  const {readFileSync} = await import('node:fs')
  const window = {}
  runInNewContext(readFileSync(new URL('../bridge/import.js',import.meta.url),'utf8'), {
    window, URL, File, Blob, mxClient:{language:'fr'}, mxUtils:{getXml:xml => xml}, EditorUi:{isVisioFilename:() => false}, mxResources:{get:key => key}
  })
  let current = {}, error, opened = false
  const ui = {
    getCurrentFile:() => current, handleError:e => { error = e.message },
    extractGraphModelFromPng:() => '<mxfile/>', openLocalFile:() => { opened = true }
  }
  window.diagramImport.model = xml => xml
  window.installUrlImport(ui,async () => { current = {}; return 'data:image/png;base64,AA==' },async (name,args) => {
    assert.equal(name,'download_diagram')
    assert.equal(args.language,'fr')
    return new Uint8Array([1])
  })
  await ui.desktopUrlImport('openFrom','https://example.invalid/test.png')
  assert.equal(error,'fileChanged')
  assert.equal(opened,false)
})

test('file picker localizes host resource keys and preserves cancellation and OS failures', async () => {
  const {runInNewContext} = await import('node:vm')
  const {readFileSync} = await import('node:fs')
  let error = 'mx:busy'
  const window = {addEventListener(){},__TAURI__:{core:{invoke:async () => { throw error }}}}
  runInNewContext(readFileSync(new URL('../bridge/desktop.js',import.meta.url),'utf8'), {
    window, mxResources:{get:key => 'resource/' + key}
  })
  await assert.rejects(window.showOpenFilePicker(),e => e === 'resource/busy')
  for (error of ['AbortError','Access denied',new Error('disk')]) {
    await assert.rejects(window.showOpenFilePicker(),e => e === error)
  }
})

test('CLI export hooks forward binary headers and localize host errors once', async () => {
  const {runInNewContext} = await import('node:vm')
  const {readFileSync} = await import('node:fs')
  const data = new Uint8ClampedArray(8)
  const calls = [], errors = []
  const invoke = async (name,body,options) => {
    if (name === 'encode_webp') {
      calls.push({body,headers:options?.headers})
      throw 'mx:busy'
    }
  }
  const window = {desktopCli:true,cliJobId:0,addEventListener(){},__TAURI__:{core:{invoke}},
    renderCli:async ()=>'done'}
  const context = {window,Editor:{},mxResources:{get:key=>'resource/'+key}}
  for (const name of ['export','desktop']) {
    runInNewContext(readFileSync(new URL('../bridge/'+name+'.js',import.meta.url),'utf8'),context)
  }
  const ui = {saveCanvas(){},getBaseFilename:()=>'test',handleError:e=>errors.push(e.message)}
  window.desktopReady(ui)
  ui.saveCanvas({width:2,height:1,getContext:()=>({getImageData:()=>({data})})},null,'webp')
  await new Promise(setImmediate)
  assert.equal(calls.length,1)
  assert.equal(calls[0].body,data.buffer)
  assert.deepEqual({...calls[0].headers},{width:'2',height:'1'})
  assert.deepEqual(errors,['resource/busy'])
})

test('CLI reports a failed delivery for the same job and stops if diagnostics fail', async () => {
  const {runInNewContext} = await import('node:vm')
  const {readFileSync} = await import('node:fs')
  const calls = [], errors = []
  const invoke = async (command, args) => {
    calls.push([command, args.jobId, args.error ?? args.message ?? args.data])
    if (command !== 'cli_job') throw Error(command + ' failed')
  }
  const window = {
    desktopCli:true, cliSvg:true, cliJobId:7, renderCli:async () => '<svg/>',
    addEventListener(){}, __TAURI__:{core:{invoke}}
  }
  runInNewContext(readFileSync(new URL('../bridge/desktop.js',import.meta.url),'utf8'), {
    window, console:{error:e => errors.push(e.message)}
  })
  window.desktopReady({})
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [
    ['cli_job',7,undefined], ['cli_done',7,'<svg/>'],
    ['cli_done',7,'cli_done failed'], ['report',undefined,'Error: cli_done failed']
  ])
  assert.deepEqual(errors,['report failed'])
})

test('CLI isolates math and external fonts across documents', async () => {
  const {runInNewContext} = await import('node:vm')
  const {readFileSync} = await import('node:fs')
  const window = {}
  runInNewContext(readFileSync(new URL('../bridge/cli.js',import.meta.url),'utf8'), {window})
  const graph = {extFonts:[]}
  const ui = {editor:{graph}, pages:[{}, {viewState:{}}]}
  assert.equal(window.canReuseCli(ui), true)
  for (const state of [graph, ui.pages[1].viewState]) {
    state.mathEnabled = true
    assert.equal(window.canReuseCli(ui), false)
    state.mathEnabled = false
    state.extFonts = [{name:'Custom'}]
    assert.equal(window.canReuseCli(ui), false)
    state.extFonts = []
    assert.equal(window.canReuseCli(ui), true)
  }
})

for (const bundle of ['app','viewer-static']) test('CLI reuses validated XML and retains parser errors in '+bundle, async () => {
  const {runInNewContext} = await import('node:vm')
  const {readFileSync} = await import('node:fs')
  const app = readFileSync(new URL('../dist/js/'+bundle+'.min.js',import.meta.url),'utf8')
  const source = '<mxfile><diagram id="a"/><diagram id="b"/></mxfile>'
  const window = {desktopCli:true,cliJobId:0}
  let parsed, extracted, serialized, validation, loaded, invalid
  const ui = {editor:{graph:{model:{}},setGraphXml(node){loaded=node.id}},
    validateFileData(text){if (text) validation++; return text},
    getHashObject:()=>({}), applyHiddenTagsForPage(){},scrollToPage(){}, getFileData:()=>loaded}
  const context = {window,TextEncoder,TextDecoder,atob,urlParams:{},mxResources:{get:k=>k},
    EditorUi:{prototype:ui,isVisioFilename:()=>false,debug(){}},
    Editor:{extractGraphModel:ui.editor.extractGraphModel=node=>{extracted++;return node},
      extractParserError:()=>invalid?'bad XML':null},
    DiagramPage:class {
      constructor(node){this.node=node}
      getId(){return this.node.id}
      getName(){return this.getId()}
      setDiagramModified(){}
    },
    mxUtils:{getXml(){serialized++;return source},parseXml(){
      parsed++
      const pages = ['a','b'].map(id=>({id,getAttribute:()=>id,remove(){pages.splice(pages.indexOf(this),1)}}))
      return {documentElement:{nodeName:'mxfile',getElementsByTagName:()=>pages,getAttribute:()=>null,removeAttribute(){}}}
    }}}
  runInNewContext(app.match(/EditorUi\.prototype\.setFileData=function[\s\S]*?(?=EditorUi\.prototype\.)/)[0],context)
  for (const file of ['export','import','cli']) runInNewContext(readFileSync(new URL('../bridge/'+file+'.js',import.meta.url),'utf8'),context)
  const run = from=>window.renderCli(ui,{format:'xml',name:'test.drawio',data:btoa(source),from},0)
  parsed = extracted = serialized = validation = 0
  const extract = ui.editor.extractGraphModel
  const output = await run(2)
  assert.deepEqual({parsed,extracted,serialized,validation},{parsed:1,extracted:1,serialized:0,validation:1})
  assert.equal(new TextDecoder().decode(output),'b')
  assert.deepEqual(Array.from(ui.pages,p=>p.getId()),['b'])
  assert.equal(ui.editor.extractGraphModel,extract)
  for (const from of [0,1.5,3]) await assert.rejects(run(from),/Page out of range/)
  assert.equal(ui.editor.extractGraphModel,extract)
  await run()
  assert.deepEqual(Array.from(ui.pages,p=>p.getId()),['a','b'])
  invalid = true
  await assert.rejects(run(1),/bad XML/)
  invalid = false
  ui.validateFileData = text=>text.replace('id="a"','id="repaired"')
  await run(1)
  assert.equal(serialized,0,'the original loader validates the input before filtering')
})

test('CLI fits one SVG per raster and applies the fitted stroke scale only to paper', async () => {
  const {runInNewContext} = await import('node:vm')
  const {readFileSync} = await import('node:fs')
  const app = readFileSync(new URL('../dist/js/app.min.js',import.meta.url),'utf8')
  const scales = []
  let calls = 0, pending = true
  const graph = {
    view:{},shadowVisible:true, hasPendingOutlines:()=>pending,
    waitForOutlines(done){assert.equal(this,graph); pending=false; queueMicrotask(done)},
    createSvgImageExport:()=>({drawState(){scales.push(this.rasterScale)}}),
    getSvg(...args) {
      calls++
      const svg = {width:116,height:36,querySelectorAll:()=>[],style:{setProperty(){}},getAttribute(k){return this[k]}}
      const image = args[7] ?? this.createSvgImageExport()
      image.drawState(null,{root:{parentNode:svg}})
      return svg
    },
    addSvgShadow(svg,group,createOnly) {
      if (!createOnly) {svg.width+=6;svg.height+=6}
      return 6
    }
  }
  const editor = {graph,convertImages:(svg,done)=>done(svg),embedExtFonts:done=>done(),loadFonts:done=>done(),
    isHtmlInCanvasExport:()=>true,drawSvgWithHtmlInCanvas:(svg,canvas,ctx,done)=>done()}
  const window = {cliJobId:0}
  const context = {window,Editor:{prototype:editor},EditorUi:{isVisioFilename:()=>false},mxConstants:{},mxClient:{},Image:class {},
    mxUtils:{getXml(){},bind:(self,fn)=>fn.bind(self)},TextEncoder,TextDecoder,atob,
    document:{fonts:{},createElement:()=>({setAttribute(k,v){this[k]=v},getContext:()=>({scale(){}})})}}
  // Exercise the packaged exportToCanvas, including its retry after waiting for image outlines.
  runInNewContext(app.match(/Editor\.prototype\.exportToCanvas=function[\s\S]*?(?=Editor\.crcTable=)/)[0] +
    app.match(/Editor\.prototype\.getMaxCanvasScale=function[^}]+};/)[0] +
    app.match(/EditorUi\.getSvgPixelSize=function[^}]+};/)[0],context)
  for (const file of ['bridge/import.js','bridge/cli.js','dist/export.js']) {
    runInNewContext(readFileSync(new URL('../'+file,import.meta.url),'utf8'),context)
  }
  editor.extractGraphModel = node=>node
  const ui = {editor,setFileData(){editor.extractGraphModel({nodeName:'mxGraphModel'},true)},createPageGraph(){},createImageDataUri:c=>'data:image/png;base64,'+c.width+'x'+c.height}
  const run = options => window.renderCli(ui,{name:'test.drawio',data:'',format:'png',transparent:true,...options},0)
  assert.equal(await run({size:'page',width:255}),'255x88')
  assert.equal(await run({width:400,height:84}),'244x84')
  assert.equal(await run({height:42}),'122x42')
  assert.equal(await run({}),'122x42')
  assert.equal(calls,4)
  assert.deepEqual(scales,[255/122*(1-Number.EPSILON),1,1,1])
})

test('only an untouched startup document accepts a system open', async () => {
  const {runInNewContext} = await import('node:vm')
  const {readFileSync} = await import('node:fs')
  const script = readFileSync(new URL('../bridge/desktop.js',import.meta.url),'utf8')
  const importScript = readFileSync(new URL('../bridge/import.js',import.meta.url),'utf8')
  const noop = () => {}
  async function trial(mode) {
    let retry, released = 0, claims = 0, errors = 0
    const blank = {getTitle:()=>null}, root = {}, layer = {}
    let file = blank
    const listeners=[]
    const changed = () => { for (const fn of listeners) fn() }
    const model = {
      addListener:(_,fn)=>listeners.push(fn),
      removeListener:fn=>listeners.splice(listeners.indexOf(fn),1),
      getRoot:()=>root, getChildCount:cell=>cell===root ? 1 : 0
    }
    const graph = {model,getDefaultParent:()=>layer,isEditing:()=>false,isEnabled:()=>true}
    let library
    const choices = []
    const ui = {
      showDialog:noop,hideDialog:noop,
      openDesktopLibrary:source=>{ library=source },
      editor:{graph,undoManager:{history:[]}},pages:[{}],getCurrentFile:()=>file,
      openFileHandle:noop,handleError:()=>errors++,validateFileData:data=>data,
      getPagesForNode:()=>[{}],fileLoaded:next=>{ file=next },
      loadFileSystemEntry(source,done,fail) {
        if (mode==='cancel') return fail({name:'AbortError'})
        if (mode==='failure') return fail(Error('read failed'))
        if (mode==='race') changed()
        done({fileHandle:source,getData:()=>mode==='library' ? '<mxlibrary/>' : mode==='foreign' ? '<graphml />' : '<mxGraphModel/>'})
      }
    }
    const invoke = async (command,args) => {
      if (command==='ready') return {initial:mode!=='explicit'}
      if (command==='claim_initial') { claims++; return {id:1,name:'test.drawio'} }
      if (command==='file_drafts') return ['blank','failure','race'].includes(mode) ? [{data:'<mxfile/>'}] : []
      if (command==='choose_draft') choices.push({...args})
      if (command==='release_document') released++
      if (command==='finish_initial') retry=args.retry
    }
    const window = {
      __TAURI__:{core:{invoke}},addEventListener:noop,installEnvironment:noop,installSaveFilters:noop,
      createDrafts:()=>({clear:noop}),installDocumentSave:()=>noop,installSync:ui=>{ui.refreshRecent=noop;return noop},
      installExports:noop,installMenu:noop,installUrlImport:noop,installLive:noop,installLibraries:noop,
      desktopIsUnsaved:()=>false
    }
    const context = {window,queueMicrotask,clearInterval,EditorUi:{isVisioFilename:()=>false},mxClient:{},
      mxResources:{get:key=>key},DraftDialog:class {
        constructor(ui,title,data,restore,discard) {this.init=()=>discard(0)}
      },mxEvent:{CHANGE:'change'},
      mxSettings:{getDraftSaveDelay:()=>0},document:{addEventListener:noop,querySelector:noop},
      MutationObserver:class {observe(){}},mxUtils:{parseXml:()=>({documentElement:{}})},
      Editor:{extractParserError:noop}}
    runInNewContext(importScript,context)
    runInNewContext(script,context)
    window.desktopReady(ui)
    await new Promise(setImmediate)
    if (mode==='explicit') return assert.equal(window.desktopOpenInitial,undefined)
    if (mode==='redo') ui.editor.undoManager.history.push({})
    if (mode==='dialog') ui.dialogs=[{}]
    if (mode==='edited') {
      let notified=false
      model.addListener('change',()=>{ notified=true })
      changed()
      assert(notified)
    }
    if (mode==='renamed') blank.getTitle=()=>'Named'
    if (mode==='replaced') file={}
    const original=file
    await window.desktopOpenInitial()
    assert.equal(window.desktopOpenInitial,undefined)
    const busy=['redo','dialog','edited','replaced','renamed'].includes(mode)
    assert.equal(claims,busy ? 0 : 1)
    assert.equal(retry,busy || mode==='race' || mode==='foreign')
    assert.equal(file===original,mode!=='blank')
    assert.equal(released,['race','failure','cancel','foreign'].includes(mode) ? 1 : 0)
    if (mode==='library') assert.equal(library.id,1)
    // Discard the old draft only after its replacement actually became the current file.
    if (mode==='blank') assert.deepEqual(choices,[{index:0,restore:false}])
    if (mode==='race'||mode==='failure') assert.deepEqual(choices,[{index:null,restore:false}])
    assert.equal(errors,mode==='failure' ? 1 : 0)
  }
  for (const mode of ['explicit','blank','foreign','library','renamed','redo','edited','dialog','replaced','race','cancel','failure']) await trial(mode)
})

test('desktopLive issues revisions on demand and loses undo ownership after a user edit', async () => {
  const {createContext,runInContext} = await import('node:vm')
  const {readFileSync} = await import('node:fs')
  let calls = 0
  const context = createContext({
    window:{},document:{},mxClient:{},navigator:{},
    mxUtils:{isNumeric:n=>!isNaN(n),indexOf:(a,x)=>a?.indexOf(x) ?? -1,bind:(obj,fn)=>fn.bind(obj)},
    crypto:{getRandomValues(a){calls++; return crypto.getRandomValues(a)}}
  })
  const load = path => runInContext(readFileSync(new URL('../'+path+'.js',import.meta.url),'utf8'),context)
  for (const name of ['util/mxEvent','util/mxEventSource','util/mxEventObject','util/mxUndoManager',
    'util/mxUndoableEdit','util/mxPoint','util/mxRectangle','model/mxGeometry','model/mxCell','model/mxGraphModel']) {
    load('drawio/src/main/webapp/mxgraph/src/'+name)
  }
  load('bridge/document-save')
  load('dist/live')
  const {window,mxEvent,mxGraphModel,mxUndoManager,mxCell} = context
  const model = new mxGraphModel(), undoManager = new mxUndoManager()
  model.addListener(mxEvent.UNDO,(_,event)=>undoManager.undoableEditHappened(event.getProperty('edit')))
  const graph = {
    model,getDefaultParent:()=>model.getChildAt(model.root,0),
    isEditing:()=>false,isEnabled:()=>true,isCellLocked:()=>false,
    insertVertex:(parent,id,label)=>model.add(parent,new mxCell(label))
  }
  const file = {getTitle:()=>'example',isModified:()=>true,isEditable:()=>true}
  window.installLive({editor:{graph,undoManager},getCurrentFile:()=>file},()=>true,()=>false)
  const read = () => window.desktopLive('get_active_document',{}).revision
  const insert = revision => window.desktopLive('insert_cells',{revision,cells:[{x:0,y:0,label:'A'}]},Date.now()+3500)
  const undo = revision => window.desktopLive('undo',{revision},Date.now()+3500)
  const stale = revision => assert.match(insert(revision).error,/Canvas changed/)
  stale(null)
  stale(undefined)
  assert.equal(calls,0)
  const initial = read()
  assert.equal(typeof initial,'string')
  assert.equal(read(),initial)
  assert.equal(calls,1)
  const edit = insert(initial)
  assert.notEqual(edit.revision,initial)
  const restored = undo(edit.revision)
  assert.equal(typeof restored.revision,'string')
  const next = insert(restored.revision)
  const cell = model.getCell(next.ids[0])
  assert.equal(calls,4)
  model.setValue(cell,'B')
  model.setValue(cell,'C')
  stale(null)
  stale(undefined)
  stale(next.revision)
  assert.equal(calls,4)
  undoManager.undo()
  undoManager.undo()
  assert.match(undo(read()).error,/No current MCP edit/)
  assert.equal(model.getCell(cell.id).value,'A')

  const revision=read(), history=undoManager.indexOfNextAdd
  const valid={x:-100000,y:100000,width:1,height:100000,label:'A'.repeat(4096)}
  const batch=cells=>window.desktopLive('insert_cells',{revision:read(),cells},Date.now()+3500)
  for (const invalid of [{x:-100001},{y:100001},{width:0},{height:100001},{y:NaN},
    {label:'A'.repeat(4097)},{label:'\0'},{stroke:'#xyz'},{fill:123},{id:'illegal'}]) {
    assert(batch([valid,{...valid,...invalid}]).error)
  }
  for(const cells of [[],Array(101).fill(valid),[{x:1,y:2}]]) assert(batch(cells).error)
  assert.equal(read(),revision)
  assert.equal(undoManager.indexOfNextAdd,history)
  assert.equal(batch([valid]).ids.length,1)
  assert.equal(batch(Array(100).fill({...valid,label:'short'})).ids.length,100)
})

test('only an unmodified single CLI diagram reuses its graph and restores paper settings on failure', async () => {
  const {runInNewContext} = await import('node:vm')
  const {readFileSync} = await import('node:fs')
  const root = {}, tab = {root}, pages = [tab]
  const graph = {
    model:{root}, view:{getBackgroundPageBounds:()=>null}, pageFormat:{width:300,height:400}, pageScale:1,
    normalizeModel(){}, hasPendingOutlines:()=>false, getPageLayout:()=>({width:1,height:1}),
    getSvg(){throw Error('rendering active graph')}
  }
  const original = graph.view.getBackgroundPageBounds
  const ui = {
    currentPage:tab, pages, editor:{graph,extractGraphModel:n=>n}, setFileData(){this.editor.extractGraphModel(node,true)},
    getFileData(){throw Error('snapshot')}, getXmlFileData(){throw Error('snapshot')}
  }
  const node = {nodeName:'mxfile', getElementsByTagName:()=>pages,removeAttribute(){}}
  const window = {
    desktopCli:true, cliJobId:1, getExportTitle(){}
  }
  const context = {window,Editor:{webpSupported:true},document:{fonts:{}},mxUtils:{getXml(){}},TextEncoder,TextDecoder,atob}
  runInNewContext(readFileSync(new URL('../dist/export.js',import.meta.url),'utf8'),context)
  for (const file of ['import','cli']) {
    runInNewContext(readFileSync(new URL('../bridge/'+file+'.js',import.meta.url),'utf8'),context)
  }
  window.diagramImport = {foreign:()=>false,model:()=>node}
  window.installExports(ui,assert.fail)
  assert.equal(ui.print,undefined)
  const run = extra => window.renderCli(ui,{format:'pdf',nativeDiagram:true,name:'doc.drawio',data:'',...extra},1)
  await assert.rejects(run(),/rendering active graph/)
  assert(!Object.hasOwn(graph,'getPageSize'))
  assert.equal(graph.view.getBackgroundPageBounds,original)
  for (const options of [{embed:true},{name:'doc.svg',nativeDiagram:false},{from:1,to:1},{normalize:true}]) {
    await assert.rejects(run(options),/snapshot/)
  }
  pages.push({getAttribute:()=>null,node:{firstElementChild:{nodeName:'mxGraphModel'}},remove(){}})
  await assert.rejects(run(),/snapshot/)
})

test('a full editor takes the preloaded viewer job only once, then reads the next job', async () => {
  const {runInNewContext} = await import('node:vm')
  const {readFileSync} = await import('node:fs')
  const requests = [], completed = [], decoded = []
  const invoke = async (command,{jobId,data}) => {
    if (command === 'cli_job') {
      requests.push(jobId)
      return {data:btoa('input'+jobId),name:jobId+'.drawio',format:'xml'}
    }
    assert.equal(command,'cli_done')
    completed.push([jobId,data])
    return jobId === 0 ? 3 : null
  }
  const window = {
    desktopCli:true,cliViewer:true,cliSvg:true,cliJobId:0,addEventListener(){},
    __TAURI__:{core:{invoke}}
  }
  const DOMParser = class {
    parseFromString(){ return {documentElement:{getElementsByTagName:key=>key==='diagram' ? [{},{}] : []}} }
  }
  class Decoder extends TextDecoder {
    decode(bytes){const value=super.decode(bytes);decoded.push(value);return value}
  }
  const context = {window,DOMParser,TextDecoder:Decoder,TextEncoder,Uint8Array,atob,Editor:{}}
  const ui={editor:{graph:{},resetGraph(){},extractGraphModel:n=>n},
    setFileData(data){this.data=data;this.editor.extractGraphModel({nodeName:'mxGraphModel'},true)},
    getFileData(){return this.data}}
  context.EditorUi={isVisioFilename:()=>false,readEmbedBlob:(blob,mode,done)=>blob.text().then(text=>done('data:,'+text))}
  context.Blob=Blob
  for (const path of ['bridge/export.js','bridge/import.js','bridge/cli.js','bridge/desktop.js','upstream/patches/viewer.js']) {
    runInNewContext(readFileSync(new URL('../'+path,import.meta.url),'utf8'),context)
  }
  await context.startViewer(()=>window.desktopReady(ui))
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(requests,[0,3])
  assert.deepEqual(completed,[[0,'input0'],[3,'input3']])
  assert.deepEqual(decoded,['input0','input3'])
})

test('CLI viewer rejects unsupported shapes, fonts and multiple pages before rendering', async () => {
  const {readFileSync} = await import('node:fs')
  const {runInNewContext} = await import('node:vm')
  const source = readFileSync(new URL('../upstream/patches/viewer.js', import.meta.url),'utf8')
  const supports = runInNewContext(source+';viewerSupports', {
    mxCellRenderer:{defaultShapes:{rectangle:{}}},
    mxStencilRegistry:{getStencil:name=>name==='mxgraph.basic.arc'}
  })
  const model = (style,fonts=false) => ({
    nodeName:'mxGraphModel', hasAttribute:key=>key==='extFonts' && fonts,
    getElementsByTagName:key=>key==='mxCell' ? [{getAttribute:()=>style}] : []
  })
  assert(supports(model('shape=rectangle;indicatorShape=mxgraph.basic.arc;')))
  assert(!supports(model('shape=rectangle;indicatorShape=custom;')))
  assert(!supports(model('shape=mxgraph.basic.missing;')))
  assert(!supports(model('shape=rectangle;',true)))
  assert(!supports(model('shape=rectangle;',true),true))
  assert(!supports(model('shape=custom.box;'),true))
  assert(supports(model('shape=mxgraph.basic.arc;'),true))
  const partial = {...model('shape=rectangle;'),getElementsByTagName:key=>key==='parsererror' ? [{}] : []}
  assert(!supports(partial,true))
  assert(supports({getElementsByTagName:key=>key==='diagram' ? [{firstElementChild:null}] : []},true))
  assert(!supports({getElementsByTagName:()=>[{},{}]}))
})

test('Windows CLI keeps uncertain and crossing cells and restores the drawing after serialization fails', async () => {
  const {runInNewContext} = await import('node:vm')
  const {readFileSync} = await import('node:fs')
  const root = {}, layer = {parent:root}
  const cells = ['left','right','cross','rotated','shadow','link','child','unknown','a','b','c','d'].map(id=>({
    id,parent:layer,getAttribute:()=>id,closest:()=>null,querySelector:()=>null,
    get nextSibling(){return nodes[nodes.indexOf(this)+1] ?? null},
    remove(){nodes.splice(nodes.indexOf(this),1)},
    parentNode:{insertBefore(node,next){nodes.splice(next ? nodes.indexOf(next) : nodes.length,0,node)}}
  }))
  const nodes = cells.slice(), pages = []
  const svg = {diagramOrigin:{x:0,y:0},getAttribute:key=>key==='viewBox'?null:'100px',setAttribute(){},querySelector:()=>null,
    querySelectorAll:key=>key==='g[data-cell-id]' ? nodes.slice() : []}
  const graph = {
    model:{root,getRoot:()=>root,getCell:id=>cells.find(c=>c.id===id),getChildCount:c=>c.id==='child' ? 1 : 0},
    pageFormat:{width:100,height:100}, pageScale:1, getPageLayout:()=>({x:0,y:0,width:2,height:1}),
    getSvg:()=>svg,hasPendingOutlines:()=>false,getLinkForCell:c=>c.id==='link',
    view:{scale:2,translate:{x:10,y:0},states:{visit(){}},
      getState:cell=>({cell,shape:{boundingBox:{}},style:{rotation:cell.id==='rotated'?45:0,shadow:cell.id==='shadow'}}),
      getBoundingBox:({cell})=>({x:cell.id==='unknown'?NaN:cell.id==='right'?320:40,y:0,
        width:cell.id==='cross'?210:40,height:40})}
  }
  const window = {desktopCli:true}, tab = {root,getName(){},getId(){}}
  const ui = {currentPage:tab,pages:[tab],actions:{get:()=>({})},showPrintDialog(){},
    editor:{graph,addFontCss(){},convertImages:(_,done)=>done()}}
  const mxUtils = {getXml(){
    pages.push(nodes.map(c=>c.id))
    if (pages.length===2) throw Error('end of test')
    return '<svg viewBox="0 0 100 100"/>'
  }}
  runInNewContext(readFileSync(new URL('../dist/export.js',import.meta.url),'utf8'),
    {window,Editor:{webpSupported:true},EditorUi:{getSvgPixelSize:()=>[100,100]},document:{fonts:{}},mxUtils,mxscript(){throw Error('end of test')}})
  window.installExports(ui,assert.fail)
  await assert.rejects(ui.desktopPdf({jobId:0,to:1,capture:{mode:'batch',batch:{cliSheets:12},preview:true}}),/end of test/)
  const all = cells.map(c=>c.id)
  assert.deepEqual(pages,[all.filter(id=>id!=='right'),all.slice(1,8)])
  assert.deepEqual(nodes.map(c=>c.id),all)
})

for (const bundle of ['app','viewer-static']) test('CLI SVG reports errors and embeds once in '+bundle, async () => {
  const {readFileSync} = await import('node:fs')
  const {runInNewContext} = await import('node:vm')
  const script = name=>readFileSync(new URL('../'+name,import.meta.url),'utf8')
  const app = script('dist/js/'+bundle+'.min.js')
  const root = {nodeName:'svg',setAttribute(k,v){this[k]=v},getAttribute:()=> '100px'}
  const graph = {isSelectionEmpty:()=>true,hasPendingOutlines:()=>false,
    createSvgImageExport:()=>({}),getSvg:()=>root}
  const calls = []
  const ui = {
    editor:{graph,extractGraphModel:n=>n},
    setFileData(){this.editor.extractGraphModel({nodeName:'mxGraphModel'},true)},
    getBaseFilename:()=> 'file',getSvgWithFontLookup:(fonts,img,draw)=>draw(),
    embedFonts:(svg,done)=>done(svg),getFileData(...args){calls.push(!!args[9]);return 'xml'},
    spinner:{spin(){assert.fail('CLI must use the quiet error callback')}}
  }
  const window = {cliJobId:0}
  let parses = 0, serializations = 0
  const context = {window,atob,TextDecoder,TextEncoder,EditorUi:{prototype:ui,isVisioFilename:()=>false},Editor:{},Graph:{},
    document:{fonts:{}},mxConstants:{},mxResources:{get:k=>k},
    mxUtils:{bind:(obj,f)=>f.bind(obj),getXml(){serializations++;return '<svg/>'},parseXml(){parses++;return {documentElement:root}}}}
  runInNewContext(app.match(/EditorUi\.prototype\.exportSvg=function[\s\S]*?(?=EditorUi\.prototype\.)/)[0],context)
  runInNewContext(app.match(/EditorUi\.getSvgPixelSize=function[^}]+};/)[0],context)
  runInNewContext(script('bridge/export.js'),context)
  runInNewContext(script('bridge/import.js'),context)
  runInNewContext(script('bridge/cli.js'),context)
  const run=opts=>window.renderCli(ui,{name:'file.drawio',data:'',format:'svg',...opts},0)
  await run({embed:true,uncompressed:true})
  assert.deepEqual(calls,[true])
  assert.equal(parses,0)
  await run({embed:true})
  assert.deepEqual(calls,[true,false])
  await run({embed:true,uncompressed:true,width:200})
  assert.deepEqual(calls,[true,false,true])
  assert.equal(root.width,'200px')
  root.getAttribute = k=>k==='viewBox'?'0 0 120.5 60.25':null
  await run({width:241,height:100,scale:3})
  assert.deepEqual([root.width,root.height],['200px','100px'])
  assert.equal(parses,0)
  // A switch without a div can finish synchronously and invoke the completion twice.
  context.Editor.foreignObjectImages = true
  ui.replaceAlternateContent = (svg,theme,done)=>{done(svg);done(svg)}
  await run({embed:true,uncompressed:true})
  assert.deepEqual(calls,[true,false,true,true])
  assert.equal(serializations,5)
  graph.getSvg=()=>{throw Error('controlled SVG failure')}
  await assert.rejects(run({}),/controlled SVG failure/)
})

test('library save blocks dirty target conflicts before close and never clobbers edits made during close', async () => {
  const {runInNewContext} = await import('node:vm')
  const {readFileSync} = await import('node:fs')
  const source = readFileSync(new URL('../bridge/library.js',import.meta.url),'utf8')
  for (const when of ['before-write','during-write','during-close']) {
    let modified = when === 'before-write', content = 'previous', aborted = false, closed = false
    let writes = 0, loads = 0, released = false, done = false, hidden = false
    const errors = []
    const target = {
      path:'/test/shapes.xml', id:4,
      async createWritable() {
        let value
        return {
          async write(xml) { writes++; value = xml; if (when === 'during-write') modified = true },
          async abort() { aborted = true },
          async close() { closed = true; if (when === 'during-close') modified = true; content = value }
        }
      },
      async release() { released = true }
    }
    class LocalLibrary {}
    const other = Object.assign(new LocalLibrary(),{
      desktopSource:{path:target.path}, getHash:()=>'existing', isModified:()=>modified
    })
    const ui = {
      pickLibrary(){}, saveLibrary(){}, closeLibrary(){ assert.fail('must not close other library') },
      openLibraries:[{file:other}], libraryLoaded(){ loads++ }, hideDialog(){ hidden = true },
      createLibraryDataFromImages:()=>'new XML', getModeForNewFile:()=>1,
      handleError(error,title) { errors.push({message:error.message,title}) }
    }
    const window = {showSaveFilePicker:async()=>target}
    runInNewContext(source,{window,LocalLibrary,App:{MODE_DEVICE:1},mxResources:{get:id=>id}})
    await window.installLibraries(ui,null,async command => command === 'restore_libraries' ? [] : 'existing')
    await ui.saveLibrary('shapes.xml',[],null,1,false,false,()=>{ done = true })
    assert.equal(done,true)
    assert.equal(released,true)
    assert.equal(loads,0)
    if (when === 'during-close') {
      assert.equal(content,'new XML')
      assert.equal(hidden,true)
      assert.deepEqual(errors,[{message:'unsavedChanges',title:undefined}])
    } else {
      assert.equal(content,'previous')
      assert.equal(closed,false)
      assert.equal(writes,when === 'before-write' ? 0 : 1)
      assert.equal(aborted,when === 'during-write')
      assert.deepEqual(errors,[{message:'unsavedChanges',title:'errorSavingFile'}])
    }
  }
})
