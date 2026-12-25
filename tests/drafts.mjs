import {test} from 'node:test'
import assert from 'node:assert/strict'
globalThis.window = {}
await import('../bridge/drafts.js')

test('drafts track file identity, title and committed writes in order', async () => {
  const doc = name => ({name,getTitle() { return this.name },isModified:() => true})
  let current = doc('a')
  const ui = {getCurrentFile:()=>current,getFileData:()=>'<same/>'}
  const writes = []
  let fail = false
  const drafts = window.createDrafts(ui,async ({data}) => {
    if (fail) throw Error('disk full')
    await new Promise(resolve=>setTimeout(resolve,1))
    writes.push(data?.title ?? null)
  })
  await Promise.all([drafts.tick(),drafts.tick()])
  current = doc('a')
  await drafts.tick()
  current.name = 'b'
  await drafts.tick()
  assert.deepEqual(writes,['a','a','b'])
  fail = true
  await assert.rejects(drafts.clear(),/disk full/)
  current.name = 'c'
  await assert.rejects(drafts.checkpoint(current),/disk full/)
  fail = false
  await Promise.all([drafts.checkpoint(current),drafts.clear(),drafts.checkpoint(current)])
  assert.deepEqual(writes,['a','a','b','c',null,'c'])
})

test('a recovered draft keeps one recovery prefix after a second restart', async () => {
  globalThis.mxResources = {get:()=>'Recover file'}
  globalThis.LocalFile = class {
    constructor(ui,xml,title) { this.getTitle = () => title }
    setModified() {}
  }
  let file, draft = {title:'Empty.drawio',xml:'<mxfile/>'}
  const ui = {fileLoaded:f=>{file=f},getCurrentFile:()=>file,getFileData:()=>'<mxfile changed="1"/>'}
  for (let i=0;i<2;i++) {
    const drafts = window.createDrafts(ui,async ({data})=>{draft=data})
    drafts.restore(draft)
    await drafts.checkpoint(file)
    assert.equal(file.getTitle(),'Recover file - Empty.drawio')
  }
})
