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

test('same-name Save As binds each queued draft to its original handle', async () => {
  const file = {fileHandle:{id:0},getTitle:()=>'same.drawio',getDraftData:()=>'<mxfile/>'}
  const writes = []
  const drafts = window.createDrafts({},async ({source})=>writes.push(source))
  const first = drafts.checkpoint(file)
  file.fileHandle = {id:1}
  await first
  await drafts.checkpoint(file)
  await drafts.checkpoint(file)
  assert.deepEqual(writes,[0,1])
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

test('skip untouched blank documents but preserve deletions and metadata-only edits', async () => {
  const empty = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>'
  const edited = empty.replace('</root>', '<mxCell id="2" parent="1" vertex="1"/></root>')
  const metadata = '<mxfile vars=\'{"project":"A"}\'><diagram name="Plan">'+empty+'</diagram></mxfile>'
  const writes = []
  for (const fileHandle of [null,{id:0}]) {
    let modified = false, xml = empty
    const file = {
      fileHandle, getTitle:()=>fileHandle ? 'Plan.drawio' : null, isModified:()=>modified,
      getDraftData(){assert(modified);return xml}
    }
    const drafts = window.createDrafts({getCurrentFile:()=>file},async ({data,source})=>writes.push([data.xml,source]))
    await drafts.tick()
    assert.equal(writes.length,0)
    modified = true
    for (xml of [metadata,edited,empty]) await drafts.tick()
    assert.deepEqual(writes.splice(0),[metadata,edited,empty].map(value=>[value,fileHandle?.id ?? null]))
  }
})
