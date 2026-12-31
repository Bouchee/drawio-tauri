import {test} from 'node:test'
import assert from 'node:assert/strict'

test('startup restore respects explicit library opens and closes', async () => {
  const {runInNewContext} = await import('node:vm')
  const {readFileSync} = await import('node:fs')
  const script = readFileSync(new URL('../bridge/library.js',import.meta.url),'utf8')
  const xml = '<mxlibrary>[]</mxlibrary>'
  for (const order of ['restore-first','open-first','closed','closing']) {
    const loaded = [], released = []
    const source = id => ({id,release:()=>released.push(id)})
    const reading = Promise.withResolvers(), resume = Promise.withResolvers()
    const restored = {...source(1),getFile:async () => ({
      text() { reading.resolve(); return resume.promise }
    })}
    const forget = Promise.withResolvers()
    const invoke = async command => {
      if (command === 'restore_libraries') return [[restored,'Fa']]
      if (command === 'forget_library' && order === 'closing') return forget.promise
      return 'Fa'
    }
    const window = {__TAURI__:{core:{invoke}}}
    runInNewContext(script,{
      window, mxResources:{get:key=>key}, LocalLibrary:class { isModified(){return this.modified} },
      mxUtils:{parseXml:()=>({documentElement:{nodeName:'mxlibrary',getAttribute:()=>null}}),getTextContent:()=>'[]'}
    })
    const ui = {
      pickLibrary(){}, saveLibrary(){}, closeLibrary(){ this.openLibraries = [] }, showSidebar(){},
      loadLibrary(file) { this.libraryLoaded(file) },
      libraryLoaded(file) { loaded.push(file.desktopSource.id); this.openLibraries = [{file}] }
    }
    const pending = window.installLibraries(ui,entry=>entry)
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

test('only an untouched startup document accepts a system open', async () => {
  const {runInNewContext} = await import('node:vm')
  const {readFileSync} = await import('node:fs')
  const script = readFileSync(new URL('../bridge/desktop.js',import.meta.url),'utf8')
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
    const ui = {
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
      if (command==='file_drafts') return []
      if (command==='release_document') released++
      if (command==='finish_initial') retry=args.retry
    }
    const window = {
      __TAURI__:{core:{invoke}},addEventListener:noop,installMac:noop,installSaveFilters:noop,
      createDrafts:()=>({clear:noop}),installDocumentSave:()=>noop,installSync:()=>noop,
      installExports:noop,installMenu:noop,installUrlImport:noop,installLive:noop,installLibraries:noop,
      desktopIsUnsaved:()=>false,diagramImport:{foreign:()=>false}
    }
    runInNewContext(script,{window,queueMicrotask,clearInterval,EditorUi:{},mxClient:{},mxEvent:{CHANGE:'change'},
      mxSettings:{getDraftSaveDelay:()=>0},document:{addEventListener:noop,querySelector:noop},
      MutationObserver:class {observe(){}},mxUtils:{parseXml:()=>({documentElement:{}})},
      Editor:{extractParserError:noop}})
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
    assert.equal(errors,mode==='failure' ? 1 : 0)
  }
  for (const mode of ['explicit','blank','foreign','library','renamed','redo','edited','dialog','replaced','race','cancel','failure']) await trial(mode)
})
