import {test} from 'node:test'
import assert from 'node:assert/strict'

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
