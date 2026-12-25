import {test} from 'node:test'
import assert from 'node:assert/strict'
import {convertSource} from '../mcp/shared/convert/index.js'

test('Mermaid keeps icon-only labels and removes rendered prefixes from text', async () => {
  const {xml} = await convertSource('mermaid','flowchart LR\nA[fa:fa-car Car] --> B[fa:fa-bus]')
  assert.match(xml,/value="Car"/)
  assert.match(xml,/value="fa:fa-bus"/)
})

test('PlantUML keeps different markers on the two ends', async () => {
  const {xml} = await convertSource('plantuml','@startuml\nAlice x->o Bob: Hi\n@enduml')
  assert.match(xml,/startArrow=cross;/)
  assert.match(xml,/endArrow=oval;/)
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
