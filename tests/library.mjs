import {join} from 'node:path'
import {visio} from './visio.mjs'
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'

export function checkLibraries(dir,run) {
  const library = join(dir,'测试库.xml')
  const initial = '<mxlibrary title="aPI 测试" tags="工艺 装配">[]</mxlibrary>'
  const index = dir+'/libraries.json'
  writeFileSync(library,initial)
  run([library],/PASS A8 open library/)
  assert.deepEqual(JSON.parse(readFileSync(index)),[library])
  for (const ext of ['mmd','mermaid']) {
    const input = dir+'/A8-'+ext+'.'+ext
    const text = 'graph TD\nA[StartA8] --> B[EndA8]\n'
    writeFileSync(input,text)
    run([input],new RegExp('PASS A8 '+ext))
    assert.equal(readFileSync(input,'utf8'),text)
    assert.match(readFileSync(library,'utf8'),/A8Shape/)
    assert.match(readFileSync(library,'utf8'),/LaterEdit/)
    const backup = readFileSync(dir+'/.$测试库.xml.bkp','utf8')
    assert.match(backup,/A8Shape/)
    assert.doesNotMatch(backup,/LaterEdit/)
  }
  assert.deepEqual(JSON.parse(readFileSync(index)),[])
  visio(dir)
  const sheet = dir+'/sheet.vsdx'
  const before = readFileSync(sheet)
  run([sheet],/PASS A8 vsdx/)
  assert.deepEqual(readFileSync(sheet),before)
}

export async function testLibrary(ui,invoke) {
  const f = ui.getCurrentFile()
  if (f?.getTitle() === 'sheet.drawio') {
    if (f.fileHandle || !mxUtils.getXml(ui.editor.getGraphXml()).includes('VisioText')) throw Error('Visio import')
    if (ui.openLibraries?.some(item => item.file.getTitle() === '测试库.xml')) throw Error('closed palette restored')
    await invoke('report',{message:'PASS A8 vsdx'})
    window.testChoice = 'discard'
    await window.desktopClose()
    return true
  }
  const ext = /^A8-(mmd|mermaid)\.drawio$/.exec(f?.getTitle())?.[1]
  const item = ui.openLibraries?.find(item => item.file.getTitle() === '测试库.xml')
  if (!ext && !item) return false
  if (!item?.file.desktopSource || !ui.sidebar.palettes[item.file.getHash()]) throw Error('palette missing')
  if (!/^F[0-9a-f]+$/.test(item.file.getHash())) throw Error('library hash exposes filename')
  if (ext !== 'mermaid' && (item.title !== 'aPI 测试' || item.tags !== '工艺 装配')) throw Error('library metadata')
  if (!ext) {
    const result = window.desktopLive('get_active_document',{})
    if (result.error || !result.revision) throw Error('live library startup: '+JSON.stringify(result))
    await invoke('report',{message:'PASS A8 open library and live readiness'})
    await invoke('close_editor')
    return true
  }
  if (f.fileHandle || !mxUtils.getXml(ui.editor.getGraphXml()).includes('StartA8')) throw Error('Mermaid import')
  if (ext === 'mmd') {
    const data = 'data:image/svg+xml;base64,'+btoa('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><circle cx="4" cy="4" r="4"/></svg>')
    const images = [{data,w:8,h:8,title:'A8Shape'}]
    const save = () => ui.saveLibrary('测试库.xml',images,item.file,App.MODE_DEVICE,true,true)
    const source = item.file.desktopSource
    const {createWritable,release} = source
    const onError = ui.handleError
    let errors = 0, released = 0
    item.file.setModified(true)
    try {
      ui.handleError = (error,title) => {
        if (error.message === 'write failed' && title === mxResources.get('errorSavingFile')) errors++
      }
      source.createWritable = async () => { throw Error('write failed') }
      source.release = async () => { released++ }
      await save()
      if (errors !== 1 || released || !item.file.isModified()) throw Error('library write failure lost edits')
    } finally {
      source.createWritable = createWritable
      source.release = release
      ui.handleError = onError
    }
    const pending = save()
    images.push({data,w:8,h:8,title:'LaterEdit'})
    item.file.setModified(true)
    await pending
    if (!item.file.isModified()) throw Error('library edit lost during save')
    await save()
    if (item.file.isModified()) throw Error('library retry stayed dirty')
  } else {
    if (item.images[0]?.title !== 'A8Shape') throw Error('saved palette not restored')
    const source = item.file.desktopSource
    const release = source.release
    let releases = 0
    source.release = () => { releases++; return release() }
    await ui.closeLibrary(item.file)
    if (releases !== 1) throw Error('library release count')
    if (ui.sidebar.palettes[item.file.getHash()]) throw Error('palette still open')
  }
  await invoke('report',{message:'PASS A8 '+ext})
  window.testChoice = 'discard'
  await window.desktopClose()
  return true
}
