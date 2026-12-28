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

test('Fusion keeps the same diagram position when a larger window clamps scrolling', () => {
  const window = {}
  runInNewContext(script('environment'),{window})
  let scroll
  const container = {addEventListener(name,fn){if (name==='scroll') scroll = fn}}
  const view = {scale:1, translate:{x:702,y:578}}
  const ui = {editor:{graph:{container,view}}}
  window.installDesktopViewport(ui)
  const move = (width,extent,left,x) => {
    Object.assign(container,{clientWidth:width,scrollWidth:extent,scrollLeft:left})
    view.translate.x = x
    scroll()
    return container.scrollLeft
  }
  move(726,2254,592,702)
  move(2286,2286,0,702)
  assert.equal(move(2238,5278,1512,2214),2104)
  assert.equal(move(726,2254,592,702),592)
  move(2286,2286,0,702)
  ui.currentPage = {}
  assert.equal(move(2238,5278,1512,2214),1512)
  assert.equal(move(2238,5278,0,2214),0)
})
