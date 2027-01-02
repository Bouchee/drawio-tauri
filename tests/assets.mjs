import {runInNewContext} from 'node:vm'
import assert from 'node:assert/strict'
import {existsSync, readFileSync, readdirSync, statSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {webSourceDigest} from '../upstream/extract.mjs'

const [, , dir = 'dist', app] = process.argv
const root = resolve(import.meta.dirname,'..')
const target = resolve(dir)
const readSource = rel => readFileSync(join(root,rel),'utf8')
for (const [name,file] of [
  ['preferences.js','preferences.js'],['environment.js','environment.js'],['pdf-text.js','pdf-text.js'],
  ['import.js','import.js'],['drafts.js','drafts.js'],['document-save.js','document-save.js'],
  ['sync.js','sync.js'],['library.js','library.js'],['desktop.js','desktop.js']
]) {
  assert.equal(readFileSync(join(dir,name),'utf8'),readSource('bridge/'+file),
    'Stale web asset '+name+'; run npm run prepare:web')
}
const liveExpected = readSource('bridge/live.js').replace('/* live edits */ {}',
  ()=>JSON.stringify(JSON.parse(readSource('src-tauri/src/live/edits.json'))))
assert.equal(readFileSync(join(dir,'live.js'),'utf8'),liveExpected,
  'Stale web asset live.js; run npm run prepare:web')
for (const name of ['menu.js','export.js','cli.js']) {
  assert(readFileSync(join(dir,name),'utf8').endsWith('\n'+readSource('bridge/'+name)),
    'Stale web asset '+name+'; run npm run prepare:web')
}
const [companyPrefix,companySuffix] = readSource('bridge/company.js').split('/* company-storage.js */')
const companyOut = readFileSync(join(dir,'company.js'),'utf8')
assert(companyOut.startsWith(companyPrefix) && companyOut.endsWith(companySuffix.trimEnd()),
  'Stale web asset company.js; run npm run prepare:web')
const stampKey = target === join(root,'dist') ? 'dist'
  : target === join(root,'src-tauri/target/smoke-web') ? 'smoke-web' : null
if (stampKey) {
  const stampPath = join(root,'src-tauri/gen/web-stamp.json')
  assert(existsSync(stampPath),'Missing build stamp; run npm run prepare:web')
  const stamps = JSON.parse(readFileSync(stampPath,'utf8'))
  assert.equal(stamps[stampKey],webSourceDigest(root),'Stale web assets in '+dir+'; run npm run prepare:web')
}
const index = readFileSync(join(dir, 'index.html'),'utf8')
const bootstrap = readFileSync(join(dir, 'js/bootstrap.js'),'utf8')
assert.match(bootstrap, /App\.main\(window\.desktopReady\)/)
assert.match(bootstrap, /if \(window\.desktopCli\) \{\s+App\.main\(window\.desktopReady, \(\) => new HeadlessEditorUi\(\)\)/)
assert.match(bootstrap, /if \(window\.desktopCli\) urlParams\['chrome'\] = '0'/)
assert.doesNotMatch(bootstrap, /ElectronApp\.js|DesktopLibrary\.js/)
const preferences = readFileSync(join(dir,'preferences.js'),'utf8')
for (const hostname of ['localhost','tauri.localhost']) {
  const nodes = []
  runInNewContext(preferences,{window:{desktopCli:true},location:{hostname},document:{
    createElement:tag => ({tag}), head:{appendChild:node=>nodes.push(node)}
  }})
  assert.equal(nodes.shift().httpEquiv,'Content-Security-Policy')
  assert.deepEqual(nodes.map(n=>[n.tag,n.rel,n.as,n.href]),hostname === 'localhost' ? [] :
    ['app','extensions'].map(name=>['link','preload','script','js/'+name+'.min.js']))
}
const editor = readFileSync(join(dir,'js/app.min.js'),'utf8')
assert.equal(editor.match(/!window\.desktopCli\)&&[^;]{0,80}\/faq\/math-typesetting"/g)?.length,2)
const printStart = editor.lastIndexOf('PrintDialog.prototype.create=')
const printDialog = editor.slice(printStart,editor.indexOf('this.container=',printStart))
assert.equal(printDialog.match(/!window\.desktopCli/g)?.length,2,'Notes control and export value')
assert.equal(printDialog.match(/window\.desktopCli&&!mxClient\.IS_CHROMEAPP/g)?.length,2,'print help')
assert.equal(printDialog.match(/\/print-diagram/g)?.length,2)
const initLanguage = editor.match(/window\.mxLanguage=[^;]*\|\|function\(\)\{.*?return \w+\}\(\);/s)?.[0]
assert(initLanguage?.includes('urlParams.appLang'))
for (const [saved,expected] of [['','pt'],['zh-tw','zh-tw']]) {
  const host = {}
  runInNewContext(initLanguage,{window:host,urlParams:{appLang:'pt-BR'},isLocalStorage:false,
    localStorage:{getItem:key => key === '.drawio-config' ? JSON.stringify({language:saved}) : 'fr'}})
  assert.equal(host.mxLanguage,expected)
}
const filesScript = readFileSync(join(dir,'files.js'),'utf8')
const menu = readFileSync(join(dir,'menu.js'),'utf8')
const window = {}
class Menus {
  addMenuItem() { return {} }
  addSubmenu() { return {} }
}
runInNewContext(filesScript+'\n'+menu,{window, Menus, mxClient:{IS_MAC:true}})
assert.deepEqual(Array.from(window.desktopOpenFilters,f=>f.name),['draw.io Diagrams','VSDX Documents','Mermaid','All Files'])
assert.deepEqual(Array.from(window.desktopExportFilters('jpeg')[0].extensions),['jpg','jpeg'])
assert.equal(window.desktopExportFilters('pdf')[0].name,'PDF Documents')
assert.equal(window.desktopExportFilters('unknown').length,0)
const editorUi = {}
window.installAppMenuHelpers(editorUi)
assert.equal(typeof editorUi.runAppMenuItem,'function')
assert.equal(window.desktopMenus.getMenuLabels('zh').actualSize,'实际大小')
assert.equal(window.desktopMenus.getMenuLabels('en').interfaceSize,'Interface Size')
const entry = window.desktopMenus.readMenus({menus:[{id:'file',key:'file',label:'File',items:[
  {id:'file/simpleSettings',key:'simpleSettings',label:'Settings'},
  {id:'file/save',key:'save',label:'Save',shortcut:'⌘+⇧+S'},
  {id:'file/exit',key:'exit',label:'Exit'}
]}]})
assert.equal(entry.menus[0].items.length,1)
assert.equal(entry.menus[0].items[0].accelerator,'Command+Shift+S')
assert.equal(entry.settings.id,'file/simpleSettings')
assert.equal(window.desktopMenus.getZoomFactor(1,1),1.1)
assert.equal(window.desktopMenus.getZoomFactor(0.25,-1),0.25)
assert.equal(window.desktopMenus.getZoomFactor(5,1),5)
const commands = []
const native = new Proxy({isDestroyed:()=>false},{get:(obj,name) => obj[name] ?? (() => commands.push(name))})
for (const entry of window.desktopMenus.getContextMenuTemplate({
  isEditable:true,mediaType:'image',selectionText:'',editFlags:{canPaste:true}
},native,false)) {
  if (entry.type === 'separator') commands.push('')
  else entry.click()
}
assert.deepEqual(JSON.parse(readFileSync(join(dir,'image-menu.json'),'utf8')),
  commands.map(name=>({downloadURL:'saveImageAs',copyImageAt:'copyImage'})[name] ?? name))
const imageCalls = []
const contextItems = mediaType => window.desktopMenus.getContextMenuTemplate(
  {mediaType,selectionText:'',srcURL:'data:image/png;base64,AA==',x:7,y:9},
  {isDestroyed:()=>false,downloadURL:url=>imageCalls.push(url),copyImageAt:(x,y)=>imageCalls.push([x,y])},false)
const itemLabels = items => Array.from(items.filter(item=>item.label),item=>item.label.replaceAll('&',''))
const imageItems = contextItems('image')
assert.deepEqual(itemLabels(imageItems.slice(-2)),['Save Image As…','Copy Image'])
assert.deepEqual(itemLabels(imageItems),['Select All','Save Image As…','Copy Image'])
assert.deepEqual(itemLabels(contextItems('none')),['Select All'])
for (const item of imageItems.slice(-2)) item.click()
assert.deepEqual(imageCalls,['data:image/png;base64,AA==',[7,9]])
const longName = '图'.repeat(120)+'.drawio'
assert.equal(window.recentEntry(longName).id,longName)
assert.equal(window.recentEntry(longName).title,'...'+longName.slice(-97))
const menus = new Menus()
menus.editorUi = {actions:{get:() => ({toggleAction:true})}}
menus.defaultMenuItems = ['file','help']
menus.get = name => name === 'file' ? {} : null
assert.equal(menus.getAppMenuLayout(),'mac')
assert.deepEqual([...menus.getAppMenuNames()],['file'])
assert.equal(typeof menus.createAppMenus,'function')
assert.equal(menus.addSubmenu('export').appMenuKey,'export')
const toggle = menus.addMenuItem(null,'grid')
assert.equal(toggle.appMenuKey,'grid')
assert.equal(toggle.appMenuToggle,true)
for (const [target,buttons] of [
  ['mac',['Save','Cancel','Discard Changes']],
  ['windows',['&Save','&Discard Changes','Cancel']]
]) {
  const close = JSON.parse(readFileSync(join(dir,'close-'+target+'.json'),'utf8'))
  assert.equal(close.title,'Confirm')
  assert.equal(close.message,'The document has unsaved changes. Do you want to save them?')
  assert.deepEqual(close.buttons,buttons)
  assert.equal(close.buttons[close.discard].replace('&',''),'Discard Changes')
}
const required = ['close-mac.json','close-windows.json','html-export.js','js/app.min.js', 'js/extensions.min.js', 'js/stencils.min.js',
  'math4/es5/drawio-mathjax.min.js', 'resources/dia_zh.txt', 'desktop.js',
  'js/fusion.min.js','styles/fusion.min.css']
const themeInit = bootstrap.match(/if \(!window.desktopCli\) \{\s+urlParams.*appLang[\s\S]*?\n\}/)[0]
for (const theme of ['kennedy','simple','min','sketch','atlas','fusion','','invalid',null]) {
  const urlParams = {}
  const localStorage = {getItem: key => key === '.drawio-config' ? JSON.stringify({ui:theme}) : null}
  runInNewContext(themeInit,{window:{},navigator:{language:'pt-BR'},urlParams,localStorage})
  assert.equal(urlParams.appLang,'pt-BR')
  assert.equal(urlParams.ui, !theme || theme === 'invalid' ? 'fusion' : theme)
}
const cli = {}
runInNewContext(themeInit,{window:{desktopCli:true},urlParams:cli})
assert.equal(cli.ui,undefined)
const excluded = ['js/diagramly/ElectronApp.js', 'js/diagramly/DesktopLibrary.js',
  'js/integrate.min.js', 'js/grapheditor/Editor.js', 'mxgraph/src/mxClient.js']
const headless = readFileSync(join(dir,'cli.html'),'utf8')
const formats = ['pdf-text.js','export.js','import.js']
const csp = index.match(/<meta http-equiv="Content-Security-Policy"[^>]+>/)?.[0]
assert(csp?.includes("script-src 'self'"))
required.push('cli.html','pdf-lib.min.js','pdf-lib.LICENSE.md')
for (const [html,desktopCli,scripts] of [
  [index,false,['company.js','preferences.js','environment.js','files.js','menu.js',...formats,'drafts.js','document-save.js','sync.js','library.js','live.js','desktop.js']],
  [headless,true,['preferences.js',...formats,'cli.js','desktop.js']]
]) {
  assert(html.includes(csp) && html.indexOf(csp) < html.indexOf('<script'))
  const sources = Array.from(html.matchAll(/<script\b([^>]*)>/g),m=>m[1].match(/src="([^"]+)"/)?.[1])
  assert.deepEqual(sources,[...scripts,'js/bootstrap.js','js/main.js'])
  const host = {desktopCli,__TAURI__:{core:{}},addEventListener(){}}
  const context = {window:host,Editor:{},location:{hostname:'localhost'},localStorage:{getItem(){}},
    mxEvent:{CHANGE:'change'},document:{head:{appendChild(){}},createElement(){return {}}}}
  for (const name of scripts) {
    if (!required.includes(name)) required.push(name)
    runInNewContext(readFileSync(join(dir,name),'utf8'),context)
  }
  if (!desktopCli) {
    host.installLive({editor:{graph:{model:{addListener(){}}},undoManager:{history:[],indexOfNextAdd:0}}},()=>false,()=>false)
    assert.equal(typeof host.desktopLive,'function')
  }
  host.installDesktopPdfReader()
  assert.equal(typeof context.Editor.extractGraphModelFromPdf,'function')
  assert.equal(typeof host.renderCli,desktopCli ? 'function' : 'undefined')
  assert.equal(typeof host.installMenu,desktopCli ? 'undefined' : 'function')
  if (desktopCli) assert.equal(host.getExportTitle('100% plan.drawio.PDF'),'100% plan')
  const transforms = []
  await host.transformDiagram({editor:{graph:{normalizeModel:()=>transforms.push('normalize')}},
    executeLayoutSpec(spec,done){transforms.push(spec);done()}},{normalize:true,layout:'tree'})
  assert.deepEqual(transforms,['normalize','tree'])
}
for (const name of required) assert(statSync(join(dir,name)).size > 0, name)
for (const name of excluded) assert(!existsSync(join(dir,name)), name)
for (const name of (app ? [dir, app] : [dir])) {
  const files = readdirSync(name, {recursive:true})
  assert(!files.some(file => /electron|\.asar$/i.test(file)), name)
  console.log(name, files.length, 'entries')
}
if (app) {
  const binary = readFileSync(join(app,'Contents/MacOS/drawio-tauri'))
  for (const name of required) assert(binary.includes('/'+name), name)
  for (const name of excluded) assert(!binary.includes(name), name)
  assert(!binary.includes('Electron Framework'))
}

// Read and write through the packaged methods. Document storage must stay disabled.
const layout = editor.match(/EditorUi\.getStoredLayoutSettings=[\s\S]*?(?=EditorUi\.getOrgChartSettings=)/)[0]
for (const desktopCli of [false,true]) {
  const values = new Map()
  const EditorUi = {}
  const host = {desktopCli,mxSettings:{}}
  const context = {window:host,EditorUi,Editor:{},isLocalStorage:false,mxClient:{IS_CHROMEAPP:false},
    localStorage:{getItem:key=>values.get(key),setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)}}
  runInNewContext(editor.match(/Editor\.isSettingsEnabled=\s*function\(\)\{[^}]+\}/)[0]+';'+layout,context)
  EditorUi.setStoredLayoutSettings('test-layout',{spacing:15})
  assert.equal(EditorUi.getStoredLayoutSettings('test-layout')?.spacing,desktopCli ? undefined : 15)
  assert.equal(values.size,desktopCli ? 0 : 1)
  EditorUi.setStoredLayoutSettings('test-layout',null)
  assert.equal(values.size,0)
  assert.equal(context.Editor.isSettingsEnabled(),!desktopCli)
}

const appMethods = {}
runInNewContext(editor.match(/App\.prototype\.isTemplateSearchSupported=function\(\)\{[^}]+\}/)[0],{App:{prototype:appMethods}})
assert.equal(appMethods.isTemplateSearchSupported.call({
  insertTemplateEnabled:true,isOffline:()=>true,editor:{graph:{isEnabled:()=>true}}
}),false,'showing the template menu must not enable online search')
assert.match(bootstrap,/var mxIsElectron = false;/)
assert.equal(editor.match(/isLocalStorage&&\s*"0"!=urlParams\.browser/g)?.length,8)
console.log('PASS desktop assets')
