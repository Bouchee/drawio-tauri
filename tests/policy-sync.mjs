import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

const script = name => readFileSync(new URL('../bridge/'+name+'.js', import.meta.url),'utf8')

test('defaults respect the user and enforced editor values survive failure then revert', () => {
  const values = new Map([['.configuration','{"defaultGridSize":11}']])
  const localStorage = {
    getItem:key => values.get(key) ?? null,
    setItem:(key,value) => values.set(key,value),
    removeItem:key => values.delete(key)
  }
  const apply = (defaults={}, enforced={}, incomplete=false) => {
    const editorPolicy = {defaults,enforced,incomplete,decided:[]}
    runInNewContext(readFileSync(new URL('../dist/company.js',import.meta.url),'utf8'),{window:{editorPolicy},localStorage})
    return JSON.parse(values.get('.configuration'))
  }
  assert.deepEqual(apply({defaultGridSize:21,zoomWheel:true}),{defaultGridSize:11,zoomWheel:true})
  assert.deepEqual(apply({},{defaultGridSize:17}),{defaultGridSize:17})
  assert.deepEqual(apply({}, {}, true),{defaultGridSize:17})
  assert.deepEqual(apply(),{defaultGridSize:11})
  assert(!values.has('.configuration-company'))
})

test('window polling follows Save As, releases on hide and does not affect a second editor', async () => {
  function editor() {
    const calls = [], timers = new Set(), events = {}
    const file = {fileHandle:{id:1}}
    const window = {
      installRecentMenu(){}, installRecovery(){},
      __TAURI__:{core:{invoke:async (name,args) => {
        if (name === 'recent_files') return []
        if (name === 'changed') calls.push(args.id)
        return false
      }}},
      addEventListener:(name,fn) => { events[name] = fn }
    }
    runInNewContext(script('sync'),{
      window, mxResources:{get:key=>key}, Menu:class {},
      setInterval(fn,ms){assert.equal(ms,1500); timers.add(fn); return fn},
      clearInterval:fn => timers.delete(fn)
    })
    window.installSync({
      getCurrentFile:()=>file, editor:{addListener(){},graph:{isEditing:()=>false}},
      menus:{put(){}}, actions:{get:()=>({}),addAction(){return {}}}
    },null,window.__TAURI__.core.invoke)
    return {events,calls,file,timers,tick:()=>Promise.all([...timers].map(fn=>fn()))}
  }
  const a=editor(), b=editor()
  await a.tick()
  a.file.fileHandle={id:2}
  await a.tick()
  a.events.pagehide()
  assert.equal(a.timers.size,0)
  await b.tick()
  assert.deepEqual(b.calls,[1])
  a.events.pageshow()
  a.events.pageshow()
  assert.equal(a.timers.size,1)
  await a.tick()
  assert.deepEqual(a.calls,[1,2,2])
})

// Exercise the bundled listener and sizeDidChange together, including the second Fusion layout.
const app = readFileSync(new URL('../dist/js/app.min.js',import.meta.url),'utf8')
const [,canvas,graphName] = app.match(/this\.editor\.extendCanvas\)\{(var [\w$]+=([\w$]+)\.view\.validate,[\s\S]*?"undefined"!==typeof ResizeObserver\)\))/)
const [,uiName] = canvas.match(/null!=([\w$]+)\.currentPage/)

function viewport(horizontal,vertical) {
  const ui = {currentPage:{}}
  const c = {clientWidth:726,scrollWidth:2254,scrollLeft:592,clientHeight:602,scrollHeight:1980,scrollTop:381}
  const view = {scale:1,translate:{x:702,y:578},setTranslate(x,y){this.translate={x,y}}}
  const graph = {container:c,view,isViewer:()=>false,getContainerMetrics:()=>({scrollbars:true}),
    updateMinimumSize(){},getPageLayout:()=>({}),getDefaultTranslate:()=>graph.next || view.translate,sizeDidChange(){}}
  runInNewContext(canvas+'{}',{[graphName]:graph,[uiName]:ui,
    mxPoint:class {constructor(x,y){this.x=x;this.y=y}},
    mxEvent:{addListener(target,event,fn){target[event]=fn}}})
  c.scroll()
  graph.sizeDidChange()
  if (horizontal) Object.assign(c,{clientWidth:2286,scrollWidth:2286,scrollLeft:0})
  if (vertical) Object.assign(c,{clientHeight:2010,scrollHeight:2010,scrollTop:0})
  c.scroll()
  if (horizontal) Object.assign(c,{clientWidth:2238,scrollWidth:2254})
  if (vertical) Object.assign(c,{clientHeight:1960,scrollHeight:1980})
  function resize(x,y) {
    graph.next = {x,y}
    graph.sizeDidChange()
    return [c.scrollLeft,c.scrollTop]
  }
  return {ui,c,view,resize}
}

test('Fusion keeps the same diagram position when a larger window clamps scrolling', () => {
  const {resize,c} = viewport(true,false)
  assert.deepEqual(resize(2214,578),[2104,381])
  Object.assign(c,{scrollWidth:5278,clientWidth:726})
  c.scroll()
  assert.deepEqual(resize(702,578),[592,381])
})

test('vertical and horizontal restoration do not wait for each other', () => {
  assert.deepEqual(viewport(false,true).resize(702,1350),[592,1153])
  assert.deepEqual(viewport(true,true).resize(2214,1350),[2104,1153])
  for (const verticalFirst of [true,false]) {
    const {resize,c} = viewport(true,true)
    if (verticalFirst) {
      assert.equal(resize(702,1350)[1],1153)
      c.scrollLeft = 0
    } else {
      assert.equal(resize(2214,578)[0],2104)
      c.scrollTop = 0
    }
    c.scroll()
    assert.deepEqual(resize(2214,1350),[2104,1153])
  }
})

test('a second clamp preserves the original position, but a pan cancels it', () => {
  function replay(width,height,offset) {
    const {c,resize} = viewport(false,false)
    Object.assign(c,{clientWidth:2129,clientHeight:1855,scrollLeft:125,scrollTop:125})
    c.scroll()
    Object.assign(c,{clientWidth:width,clientHeight:height,scrollLeft:offset,scrollTop:offset})
    c.scroll()
    return resize(2214,1350)
  }
  assert.deepEqual(replay(2174,1900,80),[2104,1153])
  assert.deepEqual(replay(2129,1855,80),[1592,852])
  assert.deepEqual(replay(2094,1820,160),[1672,932])
})

test('Fusion drops old scroll positions on page change, zoom or intentional pan', () => {
  const page = viewport(true,false)
  page.ui.currentPage = {}
  assert.equal(page.resize(2214,578)[0],1512)
  const zoom = viewport(true,false)
  zoom.view.scale = 2
  assert.equal(zoom.resize(2214,578)[0],3024)
  const pan = viewport(true,false)
  pan.c.scrollLeft = 8
  pan.c.scroll()
  assert.equal(pan.resize(2214,578)[0],1520)
  const steady = viewport(false,false)
  steady.c.scrollLeft = 0
  steady.c.scroll()
  assert.equal(steady.resize(2214,578)[0],1512)
})

test('keep local links inside WebView2 and ignore late font results', async () => {
  const events = {}, reads = [], links = [], Editor = {}
  const listen = (name,fn) => { events[name] = fn }
  const window = {addEventListener:listen,installPreferences(){},loadDesktopPlugins(){}}
  const document = {addEventListener:listen,fonts:{addEventListener:listen},querySelector(){}}
  const location = new URL('http://tauri.localhost/index.html')
  const graph = {addListener(){},openLink:href=>href}
  const Graph = {}
  runInNewContext(app.match(/Graph\.getUrlScheme=function[^}]+}/)[0],{Graph})
  runInNewContext(script('environment'),{window,document,location,URL,Editor,Graph,mxClient:{language:'en'},mxEvent:{}})
  window.installEnvironment({editor:{graph,addListener(){}}},(command,args) => {
    if (command === 'local_fonts') return new Promise(resolve=>reads.push(resolve))
    links.push(args.url)
  })
  const anchor = {href:new URL('#section',location).href,getAttribute:()=>'#section'}
  events.click({target:{closest:()=>anchor},preventDefault:()=>assert.fail('local anchor')})
  const local = new URL('other.drawio',location).href
  assert.equal(graph.openLink(local),local)
  graph.openLink('https://example.invalid/')
  assert.deepEqual(links,['https://example.invalid/'])
  for (const base of ['http://tauri.localhost/', 'tauri://localhost/']) {
    await new Promise(setImmediate)
    location.href = base
    const internal = '//' + location.host + '/index.html'
    assert.equal(graph.openLink(internal),internal)
    const link = {getAttribute:()=>'//example.invalid/report'}
    let prevented = false
    events.click({target:{closest:()=>link},preventDefault:()=>{ prevented = true }})
    assert.ok(prevented)
  }
  assert.deepEqual(links.slice(1),['https://example.invalid/report','https://example.invalid/report'])
  events.focus()
  reads[1](['New'])
  await new Promise(setImmediate)
  reads[0](['Old'])
  await new Promise(setImmediate)
  assert.deepEqual(Editor.localFonts,['New'])
})

test('only ordinary edits with unchanged rendered formulas skip the bundled MathJax call', () => {
  const listeners = {}
  const addListener = (name,fn) => { listeners[name] = fn }
  const window = {DrawioMathJax:{typeset(){}}}
  const cell = {style:'fontSize=14',value:'$$x$$ $$y$$'}
  const svg = [{isConnected:true},{isConnected:true}]
  const text = {node:{querySelectorAll:()=>svg},boundingBox:{x:1,y:2,width:50,height:18}}
  const graph = {
    container:{style:{}}, mathEnabled:true, model:{getRoot:()=>cell}, isEditing:()=>false,
    view:{scale:1,states:{visit:fn=>fn(null,{cell,text})}},cellRenderer:{getLabelValue:()=>cell.value},
    addListener,fireEvent:event=>listeners[event.name]()
  }
  const ui = {editor:{graph,addListener},currentPage:{}}
  let renders = 0
  const Editor = {containsMath:()=>true,mathOutputSize:true,MathJaxRender:()=>renders++}
  class Value {}
  runInNewContext(script('environment'),{
    window, Editor, document:{fonts:{addEventListener:addListener}}, mxEvent:{ROOT:'root'},
    mxEventObject:class {constructor(name){this.name=name}}, mxValueChange:Value
  })
  const gate = app.indexOf('this.graph.desktopMathCurrent?.(')
  assert(gate>0)
  const body = app.slice(app.lastIndexOf('function(',gate),app.indexOf(';else if',gate))
  const render = runInNewContext('('+body+'})',{Editor})
  function edit(expected,source=graph.model) {
    graph.container.style.visibility=''
    const before = renders
    render.call(ui.editor,source,{getProperty:()=>({changes:[new Value()]})})
    assert.equal(renders-before,Number(expected))
    assert.equal(graph.container.style.visibility,expected ? 'hidden' : '')
  }
  edit(true)
  window.installDesktopMath(ui)
  edit(true)
  listeners.mathRefreshed()
  edit(false)
  edit(true,graph)
  for (const change of [
    ()=>{cell.value='$$x$$ $$z$$'}, ()=>{cell.style='fontSize=18'}, ()=>{text.boundingBox.width++},
    ()=>{svg[1]={isConnected:true}}, ()=>{ui.currentPage={}}, listeners.root, listeners.loading,
    listeners.loadingdone, listeners.loadingerror, ()=>{svg[1].isConnected=false}
  ]) {
    listeners.mathRefreshed()
    edit(false)
    change()
    edit(true)
  }
  listeners.mathRefreshed()
  edit(true)
})

test('Fusion keeps the format panel only for a pure drag of the selected top-level shape', () => {
  class GeometryChange {}
  const noop = () => {}
  const window = {addEventListener:noop,installPreferences:noop,loadDesktopPlugins:noop}
  const document = {addEventListener:noop,fonts:{addEventListener:noop},querySelector:noop}
  const mxEvent = {CHANGE:'change'}
  const Editor = {isSimpleModern:()=>true}
  runInNewContext(script('environment'),{window,document,Editor,mxEvent,mxGeometryChange:GeometryChange})
  const parent = {}, cell = {parent,vertex:true}
  let count = 1, refreshes = 0, update
  const model = {addListener:(name,fn)=>{ update = fn }}
  const graph = {
    model, graphHandler:{cell}, addListener:noop, getModel:()=>model, getSelectionModel:()=>graph,
    getView:()=>graph,getDefaultParent:()=>parent,getSelectionCount:()=>count,getSelectionCell:()=>cell,
    isEditing:()=>false,isContainer:()=>false
  }
  const ui = {editor:{graph,addListener:noop},addListener:noop}
  window.installEnvironment(ui,async()=>[])
  const Format = {prototype:{}}
  runInNewContext(app.match(/Format\.prototype\.init=function\(\)\{[\s\S]*?this\.refresh\(\)\};/)[0],
    {Format,mxUtils:{bind:(self,fn)=>fn.bind(self)},mxEvent})
  const panel = {editorUi:ui,refresh(){refreshes++}}
  Format.prototype.init.call(panel)
  assert.equal(update,panel.update)
  const previous = {x:1,y:2,width:40,clone(){return {...this}},
    equals(b){return this.x===b.x && this.y===b.y && this.width===b.width}}
  const move = Object.assign(new GeometryChange(),{cell,previous,geometry:{...previous,x:10}})
  const send = (changes=[move],sender=model) => {
    const before = refreshes
    update(sender,{getProperty:()=>changes})
    assert.equal(refreshes,before+1)
  }
  update(model,{getProperty:()=>[move]})
  assert.equal(refreshes,1)
  assert.equal(previous.x,1)
  send([move],graph)
  send([move,move])
  send([{cell}])
  count=2; send(); count=1
  cell.parent={}; send(); cell.parent=parent
  cell.children=[{}]; send(); cell.children=[]
  move.geometry.relative=true; send(); move.geometry.relative=false
  move.geometry.width++; send(); move.geometry.width--
  graph.graphHandler.cell=null; send()
})

const fusion = readFileSync(new URL('../dist/js/fusion.min.js',import.meta.url),'utf8')

function fusionFormat(names,context) {
  const Format = class {}
  for (const name of names) {
    const start = fusion.indexOf('Format.prototype.'+name+'=')
    assert.notEqual(start,-1,name)
    runInNewContext(fusion.slice(start).match(/^[\s\S]*?}(?=;\s*Format\.)/)[0],{...context,Format})
  }
  return new Format()
}

test('Fusion reads steppers across tabs before wrapping and updates the scrollbar last', () => {
  const events = [], noop = () => {}
  let coarse = false
  const tabs = [1,2].map(id => {
    const step = {parentNode:{},previousElementSibling:{id,nodeName:'INPUT',type:'text',isConnected:true}}
    const elt = {classList:{add:noop},setAttribute:noop,querySelectorAll:q=>q.startsWith('.geBtnStepper')?[step]:[]}
    return {step,elt}
  })
  const format = fusionFormat(['applySimpleModern','applyControls','applySimpleSteppers'],{
    ArrangePanel:class {}, StyleFormatPanel:class {}, TextFormatPanel:class {},
    DiagramFormatPanel:class {}, DiagramStylePanel:class {},
    EditorUi:{prototype:{isCoarsePointer:()=>coarse}}, mxResources:{get:noop},
    SimpleUi:{
      getHitAreaLayout:input=>events.push('read'+input.id),
      wrapHitArea:(input,layout)=>{
        events.push('wrap'+input.id)
        return {classList:{remove:noop,add:noop},appendChild:noop}
      },
      updateScrollThumb:()=>events.push('scroll')
    }
  })
  Object.assign(format,{
    container:{querySelector:noop,setAttribute:noop,insertBefore:noop,classList:{toggle:noop},
      querySelectorAll:()=>tabs.map(tab=>tab.step)},
    getSelectionTitle:()=>({}),createHeader:noop,getSimplePanelBack:noop,getTabPanels:()=>tabs,
    addSimpleActionMenus:noop,nameControls:noop,isSimpleMoreExpanded:noop,
    initSimpleStepper:(step,input)=>events.push('init'+input.id)
  })
  format.applySimpleModern()
  assert.deepEqual(events.splice(0),['read1','read2','wrap1','init1','wrap2','init2','scroll'])
  coarse=true
  format.applySimpleModern()
  assert.deepEqual(events,['read1','wrap1','init1','read2','wrap2','init2','scroll'])
})

test('Fusion batches effect widths without losing the checkbox state or grid measurements', () => {
  const events=[]
  const labels=[true,false].map((checked,id)=>{
    const box={checked}
    return {textContent:'Line type',box,
      parentNode:{querySelector:q=>q.includes('checkbox')?box:null},
      style:{setProperty:(key,value)=>events.push([id,key,value])}}
  })
  const ctx={measureText:text=>({width:text===' '?3:ctx.font.includes('bold')?21.6:18.7})}
  const format=fusionFormat(['fitSimpleEffectLabels'],{
    mxUtils:{trim:s=>s.trim()},document:{createElement:()=>({getContext:()=>ctx})},
    window:{getComputedStyle:(label,pseudo)=>({
      fontStyle:'normal',fontSize:'12px',fontFamily:'Arial',
      get fontWeight(){events.push(label.box.checked);return pseudo?'bold':'normal'}
    })}
  })
  format.container={querySelectorAll:()=>labels}
  format.layoutSimpleEffectGrids=()=>events.push('grid')
  format.fitSimpleEffectLabels()
  assert.deepEqual(events,[false,true,false,false,
    [0,'--sm-effect-text','18px'],[0,'--sm-effect-bold','23px'],
    [1,'--sm-effect-text','18px'],[1,'--sm-effect-bold','23px'],'grid'])
  assert.deepEqual(labels.map(label=>label.box.checked),[true,false])
  assert.deepEqual(labels.map(label=>label.parentNode.smEffectNeed.space),[3,3])
})

test('desktop migrates retired plugins before configuration and only loads public paths', () => {
  const bootstrap = readFileSync(new URL('../dist/js/bootstrap.js',import.meta.url),'utf8')
  for (const old of ['tips','plugins/tooltips.js','/plugins/tooltips.js','./plugins/tooltips.js','constructor']) {
    const plugins = Object.freeze([old,'./plugins/anonymize.js','/plugins/explore.js','plugins/text.js','plugins/../plugins/update.js',
      'https://example.invalid/plugins/tags.js','plugins/connect.js','//plugins/number.js','../plugins/props.js'])
    const window = {installDesktopPdfReader(){},installDesktopFiles(){},installDeferredPalettes(){}}
    const Editor = {showTooltipIcons:false}
    const App = {
      main(){
        assert.equal(Editor.showTooltipIcons,old !== 'constructor')
        Editor.showTooltipIcons = false // Explicit configuration takes precedence.
      },
      loadPlugins(ids){assert.deepEqual([...ids],['ex','text','anon'])}
    }
    const context = {App,Editor,window,mxScriptsLoaded:true,mxWinLoaded:true,
      mxSettings:{settings:{plugins},getPlugins:()=>plugins}, location:{},localStorage:{getItem:()=>null},
      document:{createElement:()=>({}),head:{appendChild(){}}}}
    runInNewContext(app.match(/App\.pluginRegistry=[\s\S]*?(?=App\.firstScriptLoads=)/)[0]+
      app.match(/App\.retiredPlugins=[\s\S]*?(?=App\.isSimpleThemePreferred=)/)[0]+script('preferences'),context)
    runInNewContext(bootstrap.match(/function checkAllLoaded\(\)[\s\S]*?(?=var t0 =)/)[0]+'checkAllLoaded()',context)
    window.loadDesktopPlugins()
    assert.equal(Editor.showTooltipIcons,false)
  }
})

test('URL libraries parse once, preserve icon titles and tags, and reject non-arrays', async () => {
  const window = {}, loaded = [], errors = []
  let parsed = 0, decoded = 0, data = '[]'
  class UrlLibrary {
    constructor(ui,xml,url){this.title=url;this.getData=()=>xml}
  }
  const ui = {getCurrentFile(){},showSidebar(){},handleError:e=>errors.push(e.message),
    libraryLoaded:(_file,images,title,expand,tags)=>loaded.push([images,title,expand,tags])}
  const context = {window,URL,File,UrlLibrary,mxClient:{},EditorUi:{prototype:ui},mxResources:{get:k=>k},
    Editor:{fixTitleCase:(text,minor)=>minor?text.toUpperCase():text},
    JSON:{parse(text){decoded++;return JSON.parse(text)}},
    mxUtils:{getTextContent:()=>data,parseXml(){
      parsed++
      return {documentElement:{nodeName:'mxlibrary',getAttribute:key=>key==='title'?'Ai':'cloud'}}
    }}}
  runInNewContext(app.match(/EditorUi\.prototype\.loadLibrary=function[\s\S]*?(?=EditorUi\.prototype\.getLibraryStorageHint=)/)[0]+script('import'),context)
  window.installUrlImport(ui,null,async()=>'<mxlibrary>'+data+'</mxlibrary>')
  const open = url=>ui.desktopUrlImport('openLibraryFrom',url)
  await open('https://icons.diagrams.net/libs/tech/1/library.xml')
  await open('https://example.invalid/library.xml')
  data = '{}'
  await open('https://example.invalid/bad.xml')
  assert.deepEqual(loaded,[[[],'AI',undefined,'cloud'],[[],'Ai',undefined,'cloud']])
  assert.deepEqual(errors,['notALibraryFile'])
  assert.deepEqual({parsed,decoded},{parsed:3,decoded:3})
})

test('URL open validates direct XML, extracts wrappers and rejects stale GraphML conversions', async () => {
  const window = {}, opened = [], errors = []
  let current = {}, serialized = 0, parsed = 0, input, switched = false
  const ui = {
    getCurrentFile:()=>current, handleError:e=>errors.push(e.message), openLocalFile:(...args)=>opened.push(args),
    importGraphML(xml,done) {
      if (switched) current = {}
      done('<mxfile><diagram/></mxfile>')
    }
  }
  const model = {nodeName:'mxfile',getElementsByTagName:()=>[{}]}
  const roots = new Map([
    ['<?xml version="1.0"?><mxfile/>',model],['<svg/>',{nodeName:'svg'}],
    ['<graphml/>',{nodeName:'graphml',children:[{nodeName:'graph'}]}],
    ['<mxfile><diagram/></mxfile>',model],['damaged',{...model,error:true}]
  ])
  runInNewContext(script('import'),{
    window, URL, File, Blob, mxClient:{},EditorUi:{isVisioFilename:()=>false},mxResources:{get:key=>key},
    Editor:{extractGraphModel:root=>root?.nodeName==='svg'?model:root?.nodeName==='mxfile'?root:null,
      extractParserError:root=>root?.error?'damaged':null},
    mxUtils:{parseXml(xml){parsed++;return {documentElement:roots.get(xml)}},getXml(){serialized++;return '<mxfile/>'}}
  })
  window.installUrlImport(ui,null,async()=>input)
  const open = xml=>{input=xml; return ui.desktopUrlImport('openFrom','https://example.invalid/sample.xml')}
  await open('<?xml version="1.0"?><mxfile/>')
  assert.deepEqual({parsed,serialized},{parsed:1,serialized:0})
  assert.deepEqual(opened[0],[input,'sample.xml',true])
  await open('<svg/>')
  assert.equal(serialized,1)
  assert.deepEqual(opened[1],['<mxfile/>','sample.xml',true])
  await open('<graphml/>')
  assert.deepEqual(opened[2],['<mxfile><diagram/></mxfile>','sample.drawio',true])
  switched = true
  await open('<graphml/>')
  assert.equal(errors[0],'fileChanged')
  await open('damaged')
  await open('invalid')
  assert.equal(errors.length,3)
  assert.equal(opened.length,3)
})

test('desktop menus and consumers agree on defaults, overrides and locks', () => {
  for (const hostname of ['localhost','tauri.localhost']) {
    const values = new Map(), selected = {}, policy = {}
    const window = {desktopPolicy:policy,addEventListener(){},installDesktopPreferences(){}}
    const ui = {menus:{},actions:{get:id=>({setSelectedCallback:fn=>{selected[id]=fn}})}}
    runInNewContext(script('preferences'),{window,location:{hostname},document:{createElement:()=>({}),head:{appendChild(){}}},
      localStorage:{getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v)}})
    window.installPreferences(ui,()=>{})
    for (const [key,action,initial] of [['desktop.backup','autoBkp',true],['desktop.googleFonts','googleFonts',false],
      ['desktop.spellCheck','spellCheck',hostname==='localhost']]) {
      const check = expected => {
        assert.equal(window.desktopSetting(key),expected)
        assert.equal(selected[action](),expected)
      }
      check(initial)
      policy[key]={value:!initial,locked:false}
      check(!initial)
      values.set(key,initial?'1':'0')
      check(initial)
      policy[key].locked=true
      check(!initial)
    }
  }
})

test('desktop settings merge per-key changes across windows without clobbering concurrent edits', async () => {
  const key = '.drawio-config'
  const desktop = script('desktop')
  const noop = () => {}
  let stored = JSON.stringify({language:'en',draftSaveDelay:5})
  const localStorage = {
    getItem:k => k === key ? stored : null,
    setItem:(k,value) => { assert.equal(k,key); stored = value }
  }
  function openWindow() {
    let scheduled = 0, listener
    const mxSettings = {
      key, currentVersion:1,
      settings:JSON.parse(stored),
      getDraftSaveDelay() { return this.settings.draftSaveDelay },
      setDraftSaveDelay(v) { this.settings.draftSaveDelay = v },
      setLanguage(v) { this.settings.language = v },
      load() { this.settings = JSON.parse(stored) },
      save() { stored = JSON.stringify(this.settings) }
    }
    const ui = {
      editor:{graph:{model:{addListener:noop}}},
      getCurrentFile:()=>null,
      openFileHandle:noop
    }
    const EditorUi = {draftSaveDelay:5000}
    const window = {
      __TAURI__:{core:{invoke:async cmd => cmd === 'ready' ? {} : undefined}},
      addEventListener:(name,fn) => { if (name === 'storage') listener = fn },
      installEnvironment:noop,installSaveFilters:noop,createDrafts:()=>({clear:noop}),
      installDocumentSave:()=>noop,installExports:noop,installMenu:noop,
      installUrlImport:noop,installSync:()=>{ui.refreshRecent=noop;return noop},
      installLive:noop,installLibraries:noop,diagramImport:{foreign:()=>false}
    }
    runInNewContext(desktop,{window,queueMicrotask,clearInterval,setInterval:()=>{scheduled++;return scheduled},EditorUi,mxSettings,
      mxClient:{},mxResources:{get:k=>k},mxEvent:{CHANGE:'change'},Editor:{isSettingsEnabled:()=>true},
      document:{addEventListener:noop,querySelector:noop},MutationObserver:class {observe(){}},localStorage})
    window.desktopReady(ui)
    return {mxSettings,ui,EditorUi,scheduled:()=>scheduled,notify:newValue => listener({key,newValue})}
  }
  const a = openWindow(), b = openWindow()
  a.mxSettings.setLanguage('fr')
  a.mxSettings.save()
  b.notify(stored)
  assert.equal(b.mxSettings.settings.language,'fr')
  b.mxSettings.setDraftSaveDelay(9)
  b.mxSettings.save()
  assert.deepEqual(JSON.parse(stored),{language:'fr',draftSaveDelay:9,version:1})
  // Even without a storage event, A's next save keeps B's draftSaveDelay.
  a.mxSettings.setLanguage('de')
  a.mxSettings.save()
  assert.deepEqual(JSON.parse(stored),{language:'de',draftSaveDelay:9,version:1})
  // Reloading via mxSettings.load refreshes the diff baseline.
  a.mxSettings.load()
  b.notify(stored)
  assert.equal(b.EditorUi.draftSaveDelay,9000)
  b.mxSettings.setDraftSaveDelay(12)
  b.mxSettings.save()
  a.mxSettings.setLanguage('ja')
  a.mxSettings.save()
  assert.deepEqual(JSON.parse(stored),{language:'ja',draftSaveDelay:12,version:1})
  // Remote draftSaveDelay updates reschedule drafts on the receiver.
  const before = a.scheduled()
  a.notify(stored)
  assert.equal(a.EditorUi.draftSaveDelay,12000)
  assert.equal(a.scheduled(),before+1)
})

test('recent_files ignores stale out-of-order replies and stale failures', async () => {
  const queued = [], errors = []
  let recent, updates = 0
  const window = {
    installRecentMenu(ui) { recent = ui.getRecent },
    installRecovery(){}, recentEntry:value=>value, addEventListener(){}
  }
  const ui = {
    editor:{graph:{},addListener(){}}, menus:{}, actions:{get:()=>({})},
    scheduleAppMenuUpdate() { updates++ },
    handleError:error => errors.push(error.message)
  }
  runInNewContext(script('sync'),{window,setInterval:()=>0})
  window.installSync(ui,null,name => {
    assert.equal(name,'recent_files')
    return new Promise((resolve,reject) => queued.push({resolve,reject}))
  })
  const first = ui.refreshRecent(), second = ui.refreshRecent()
  queued[1].resolve(['new.drawio'])
  await second
  assert.deepEqual(recent(),['new.drawio'])
  queued[0].resolve(['old.drawio'])
  await first
  assert.deepEqual(recent(),['new.drawio'])
  assert.equal(updates,1)
  const third = ui.refreshRecent(), fourth = ui.refreshRecent()
  queued[3].resolve(['latest.drawio'])
  await fourth
  queued[2].reject(Error('stale failure'))
  await third
  assert.deepEqual(recent(),['latest.drawio'])
  assert.deepEqual(errors,[])
})
