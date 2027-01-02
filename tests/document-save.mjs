import {test} from 'node:test'
import assert from 'node:assert/strict'

globalThis.window = {}
globalThis.document = {}
globalThis.LocalFile = class {isEditable(){return this.editable !== false}}
globalThis.Editor = {addRetryToError() {}}
globalThis.App = {MODE_DEVICE:'device'}
globalThis.mxResources = {get:key=>key}
await import('../bridge/environment.js')
await import('../bridge/document-save.js')

test('Save As commits ownership only after writing, even with late callbacks',async () => {
  for (const outcome of ['failed','saved','post-write error','timeout']) {
    const released = []
    const old = {release:()=>released.push('old')}
    const target = {getFile:async()=>({name:'new.drawio'}),release:()=>released.push('new')}
    window.showSaveFilePicker = async()=>target
    let finish, timeout, clears=0
    const file = Object.assign(new LocalFile(),{
      fileHandle:old,inConflictState:true,title:'old.drawio',getTitle(){ return this.title },
      save(revision,ok,fail){ finish=()=>outcome==='saved'?ok():fail(Error('injected')) },
      isModified:()=>false,handleFileSuccess(){},handleFileError(){}
    })
    const ui = {
      saveFile(){},getCurrentFile:()=>file,clearStatus(){},setMode(){},normalizeFilename:name=>name,
      editor:{graph:{stopEditing(){},isEditing:()=>false}},
      spinner:{spin(el,label,onTimeout){timeout=onTimeout;return true}}
    }
    const pending=window.installDocumentSave(ui,{clear(){clears++}})
    const result=ui.saveFile(true)
    await new Promise(resolve=>setImmediate(resolve))
    assert(pending())
    assert.equal(await ui.saveFile(true),false)
    if(outcome==='timeout'){
      timeout(Error('timeout'))
      assert.equal(await result,false)
      assert.deepEqual(released,[])
    }
    target.committed=outcome==='post-write error'
    finish()
    const committed=outcome==='saved'||target.committed
    assert.equal(await result,outcome==='saved')
    assert.equal(pending(),false)
    assert.equal(file.fileHandle,committed?target:old)
    assert.equal(file.inConflictState,!committed)
    assert.equal(file.title,committed?'new.drawio':'old.drawio')
    assert.deepEqual(released,[committed?'old':'new'])
    assert.equal(clears,outcome==='saved'?1:0)
  }
})

test('save commits an active label once without firing editingStopped when idle',async () => {
  for (const active of [false,true]) {
    let editing=active, label='old', saved
    const stops=[]
    const graph={
      isEditing:()=>editing,
      stopEditing(cancel){
        stops.push(cancel)
        if (editing && !cancel) label='new'
        editing=false
      }
    }
    const file=Object.assign(new LocalFile(),{
      fileHandle:{},isModified:()=>false,handleFileSuccess(){},
      save(revision,ok){saved=label;ok()}
    })
    const ui={getCurrentFile:()=>file,saveFile(){},clearStatus(){},editor:{graph},spinner:{spin:()=>true}}
    window.installDocumentSave(ui,{clear(){}})
    assert.equal(await ui.saveFile(false),true)
    assert.deepEqual(stops,active?[false]:[])
    assert.equal(saved,active?'new':'old')
  }
})

test('manual save waits for autosave and checks the active document',async () => {
  for (const scenario of ['switch','clean','changed']) {
    const switched=scenario==='switch'
    let clears=0
    let resume,writes=0
    const file = Object.assign(new LocalFile(),{
      savingFile:true,fileHandle:{},afterSave(fn){resume=fn},
      save(revision,ok){writes++;ok()},isModified:()=>scenario!=='clean' && writes===0,handleFileSuccess(){}
    })
    let current=file
    const ui={getCurrentFile:()=>current,saveFile(){},timeout:1000,clearStatus(){},
      editor:{graph:{stopEditing(){},isEditing:()=>false}},spinner:{spin:()=>true}}
    window.installDocumentSave(ui,{clear(){clears++}})
    const saved=ui.saveFile(false)
    assert.equal(writes,0)
    if(switched)current={}
    file.savingFile=false
    resume()
    assert.equal(await saved,!switched)
    assert.equal(writes,scenario==='changed'?1:0)
    assert.equal(clears,switched?0:1)
  }
})

test('Read-only Save offers Save As without changing the original on cancellation',async () => {
  for (const [editable,permission] of [[true,'denied'],[false,'granted']]) for (const accept of [false,true,null]) {
    const original = {queryPermission:async ({mode}) => {
      assert.equal(mode,'readwrite')
      return permission
    }}
    const file = Object.assign(new LocalFile(),{editable,fileHandle:original,getTitle:()=>'original.drawio',isModified:()=>true})
    let picked = false
    window.showSaveFilePicker = async () => { picked = true; throw new DOMException('Cancelled','AbortError') }
    const ui = {
      saveFile(){},getCurrentFile:()=>file,editor:{graph:{stopEditing(){},isEditing:()=>false}},
      confirm(message,yes,no,okLabel,cancelLabel,closable,close){
        assert.equal(message,'errorSavingFileReadOnlyMode')
        assert.equal(okLabel,'saveAs')
        assert.equal(cancelLabel,'cancel')
        close()
        if (accept !== null) accept ? yes() : no()
      },
      normalizeFilename:name=>name
    }
    window.installDocumentSave(ui,{})
    assert.equal(await ui.saveFile(false),false)
    assert.equal(picked,Boolean(accept))
    assert.equal(file.fileHandle,original)
    assert(file.isModified())
  }
})

test('save keeps the unsaved indicator but clears old errors on retry',async () => {
  for (const status of ['notSaved','write failed']) {
    let modified=true, cleared=false
    const file=Object.assign(new LocalFile(),{
      fileHandle:{},isModified:()=>modified,handleFileSuccess(){},
      save(revision,ok){
        assert.equal(cleared,status!=='notSaved')
        modified=false
        ok()
      }
    })
    const ui={getCurrentFile:()=>file,saveFile(){},getSimpleFileStateText:()=>status,
      clearStatus(){cleared=true},editor:{graph:{stopEditing(){},isEditing:()=>false}},spinner:{spin:()=>true}}
    window.installDocumentSave(ui,{clear(){}})
    assert.equal(await ui.saveFile(false),true)
  }
})

test('manual and automatic save errors checkpoint only the active dirty file', () => {
  const calls = []
  globalThis.EditorUi = {draftSaveDelay:7000}
  globalThis.LocalFile = class {
    isModified(){return this.dirty}
    handleFileError(error,manual){calls.push([error,manual])}
  }
  const file = new LocalFile()
  const other = new LocalFile()
  file.dirty = other.dirty = true
  window.installDocumentSave({getCurrentFile:()=>file,saveFile(){}},{tick:()=>calls.push('snapshot')})
  file.handleFileError('auto')
  file.handleFileError('manual',true)
  other.handleFileError('inactive')
  file.dirty = false
  file.handleFileError('clean')
  file.dirty = true
  EditorUi.draftSaveDelay = 0
  file.handleFileError('disabled')
  assert.deepEqual(calls,['snapshot',['auto',undefined],'snapshot',['manual',true],
    ['inactive',undefined],['clean',undefined],['disabled',undefined]])
})
