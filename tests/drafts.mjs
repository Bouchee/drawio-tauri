import {test} from 'node:test'
import assert from 'node:assert/strict'
globalThis.window = {}
await import('../bridge/drafts.js')

test('drafts track file identity, title and committed writes in order', async () => {
  const doc = name => ({name,getTitle() { return this.name },getDraftData:()=>'<draft/>',isModified:() => true})
  let current = doc('a')
  const ui = {getCurrentFile:()=>current,getFileData:()=>'<save/>'}
  const writes = []
  let fail = false
  const drafts = window.createDrafts(ui,async ({data,source}) => {
    if (fail) throw Error('disk full')
    await new Promise(resolve=>setTimeout(resolve,1))
    writes.push(data ? [data.title,data.xml,source] : null)
  })
  await Promise.all([drafts.tick(),drafts.tick()])
  current = doc('a')
  await drafts.tick()
  current.fileHandle = {id:0}
  current.name = 'b'
  await drafts.tick()
  assert.deepEqual(writes,[['a','<draft/>',null],['a','<draft/>',null],['b','<draft/>',0]])
  fail = true
  await assert.rejects(drafts.clear(),/disk full/)
  current.name = 'c'
  await assert.rejects(drafts.checkpoint(current),/disk full/)
  fail = false
  await Promise.all([drafts.checkpoint(current),drafts.clear(),drafts.checkpoint(current)])
  assert.deepEqual(writes.slice(3),[['c','<draft/>',0],null,['c','<draft/>',0]])
})

test('a recovered draft keeps one recovery prefix after a second restart', async () => {
  globalThis.mxResources = {get:()=>'Recover file'}
  globalThis.LocalFile = class {
    constructor(ui,xml,title) { this.getTitle = () => title; this.getDraftData = () => xml }
    setModified() {}
  }
  let file, writes = 0, draft = {title:'Empty.drawio',xml:'<mxfile/>'}
  const ui = {fileLoaded:f=>{file=f},getCurrentFile:()=>file}
  for (let i=0;i<2;i++) {
    const drafts = window.createDrafts(ui,async ({data})=>{draft=data; writes++})
    drafts.restore(draft)
    await drafts.checkpoint(file)
    assert.equal(writes,i)
    file.getDraftData = () => '<mxfile changed="'+i+'"/>'
    await drafts.checkpoint(file)
    assert.equal(writes,i+1)
    assert.equal(draft.xml,file.getDraftData())
    assert.equal(file.getTitle(),'Recover file - Empty.drawio')
  }
})
