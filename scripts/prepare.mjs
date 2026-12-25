import {existsSync, cpSync, readFileSync, writeFileSync, rmSync} from 'node:fs'
import {resolve} from 'node:path'
import assert from 'node:assert/strict'
import {copyDesktop} from './fusion.mjs'
const source = 'drawio/src/main/webapp'
const version = readFileSync('drawio/VERSION','utf8').trim()
assert.equal(version,'33.0.9')
const app = process.env.DRAWIO_FUSION_APP || (process.platform === 'win32' ? [
  resolve(process.env.ProgramFiles,'draw.io'), resolve(process.env.LOCALAPPDATA,'Programs/draw.io')
] : [
  resolve('../Applications/draw.io.app'), '/Applications/draw.io.app'
]).find(existsSync)
assert(app && existsSync(app), `Fusion requires official draw.io ${version}. Set DRAWIO_FUSION_APP to the official installation directory`)
const out = process.argv[2] === '--smoke' ? 'src-tauri/target/smoke-web' : 'dist'
rmSync(out,{recursive:true,force:true})
const {mainProcess,windowBounds,desktop,renderer,menuLabels,contextMenu,appMenu,companyStorage,exportTitle,printOptions} = copyDesktop(app,out,version)
assert.match(menuLabels,/export function getMenuLabels\(locale\)/)
const scripts = ['company.js','preferences.js','mac.js','menu.js','pdf-text.js','export.js','import.js','drafts.js','document-save.js','cli.js','sync.js','library.js','live.js','desktop.js']
for (const name of scripts) if (name !== 'menu.js' && name !== 'company.js') cpSync('src/'+name, out+'/'+name)
// Reuse the pinned editor's menu definitions and event handlers. Bind only menu messages.
assert.equal(desktop,readFileSync(source+'/js/diagramly/ElectronApp.js','utf8').replaceAll('\r\n','\n'),'Editor and desktop menu revisions differ')
const menus = readFileSync(source+'/js/diagramly/Menus.js','utf8').replaceAll('\r\n','\n')
function section(text, first, next) {
  const start = text.indexOf(first)
  const end = text.indexOf(next,start)
  assert(start >= 0 && end > start, 'Missing upstream section: '+first)
  const code = text.slice(start,end).trimEnd()
  assert.doesNotMatch(code,/\b(?:electron|require|eval)\b|\bApp\.prototype/)
  return code
}
// The native close alert belongs to the signed main process, not to the
// renderer's localized File > Close action. Extract data only, never run IPC.
const close = section(mainProcess,'let saveBtn = 0, cancelBtn, discardBtn, buttons;', 'if (response === saveBtn)')
assert.match(close,/defaultId: saveBtn,\s*cancelId: cancelBtn/)
// Rust selects the target at compile time, including Windows builds made on a Mac.
for (const [target,platform] of [
  ['mac', section(close,'if (isMac)','else')],
  ['windows', section(close,'else','let response =')]
]) {
  const [,save,second,third] = platform.match(/buttons = \['([^']+)', '([^']+)', '([^']+)'\]/)
  const discard = Number(platform.match(/discardBtn = (\d);/)[1])
  const cancel = Number(platform.match(/cancelBtn = (\d);/)[1])
  assert.deepEqual([discard,cancel].sort(),[1,2])
  assert.equal(new Set([save,second,third]).size,3)
  writeFileSync(out+'/close-'+target+'.json', JSON.stringify({
    title:close.match(/title: '([^']+)'/)[1], message:close.match(/message: '([^']+)'/)[1],
    buttons:[save,second,third], discard
  }))
}
const history = section(desktop,'LocalFile.prototype.maxOwnStateHashes =','// Asks the user before merging')
const staleCheck = section(desktop,'var stale = false;', 'if (stale)')
assert.match(staleCheck,/this\.isOwnPastState\(latestHash\)/)
const appMethods = desktop.replaceAll('App.prototype.', 'app.')
const externalComms = section(appMethods,'app.isExternalDataComms =','// No model of the configuration')
const aiModels = section(appMethods,'app.getAiModels =','// About draw.io')
const appVersion = section(desktop,'EditorUi.prototype.getAppVersion =','// Disables preview option')
const recovery = section(desktop.replace(
  "electron.request({action: 'getBkpFile', fileObject: {path: this.fileObject.path}},", 'readBackup(this.fileHandle.id,'),
  'LocalFile.prototype.getRecoveryVersion =','LocalFile.prototype.getDescriptor =')
  .replaceAll('this.fileObject','this.fileHandle').replace('this.fileHandle.path','this.fileHandle.id')
assert.match(recovery,/readBackup\(this\.fileHandle\.id,/)
const printGrid = section(desktop,'if (args.grid)','// Passes hidden tags')
const download = section(readFileSync(source+'/js/diagramly/EditorUi.js','utf8').replaceAll('\r\n','\n'),
  'EditorUi.prototype.downloadRequestBuilder =','// Passes hidden tags')
const pdfGrid = section(download,'if (grid)','if (Graph.translateDiagram)')
assert.match(printGrid,/color: graph\.view\.gridColor/)
assert.match(pdfGrid,/mxGraphView\.prototype\.defaultGridColor : graph\.view\.gridColor/)
const viewState = section(desktop,'editorUi.addExportViewState(extras, !args.selection);',"new mxElectronRequest('export', {")
const cellView = section(renderer,'function applyCellViewState(graph, state, pageId)','function render(data)')
const pageView = section(renderer,'// Handle layers shown or hidden only in the window of the export',
  '// Keeps the bounds of all layers of the page')
assert.match(viewState,/editorUi\.getLayerVisibilityMap\(\)/)
assert.match(cellView,/applyCellViewState\.maxStyleKeys = 256;/)
assert.match(pageView,/graph\.hiddenTags = pageTags;/)
assert.match(pageView,/applyCellViewState\(graph, .*extras\.cellViewState .*currentPageId\);/)
const pdfReader = section(desktop,'var origExtractGraphModelFromPdf =','// Disables all external transmission')
const documentDialogs = section(desktop,'EmbedDialog.showPreviewOption =','PrintDialog.electronPrint =')
const isUnsaved = section(desktop,'const isUnsaved =', "electron.registerMsgListener('isModified'")
assert.match(pdfReader,/Editor\.extractGraphModelFromPdf = function/)
assert.match(documentDialogs,/extension: 'pdf'/)
const filenames = section(desktop,'EditorUi.prototype.normalizeFilename =','//In order not to repeat')
const openFilters = section(desktop,'filters: [',"properties: ['openFile']").replace(/^filters: /,'').replace(/,$/,'')
const exportFilters = section(desktop,'var filters = null;', "dlgConfig['filters'] = filters;")
const saveFilters = section(desktop.replaceAll('App.prototype.', 'ui.'),
  'ui.createFileSystemFilters =','ui.saveFile = function(forceDialog')
assert.match(openFilters,/^\[[\s\S]+\]$/)
assert.match(exportFilters,/case 'xmlpng'/)
assert.match(saveFilters,/ui\.createLibraryFileSystemFilters =/)
const storage = section(companyStorage,'export const RECORD_KEY =','// The answer to the preload')
assert.match(storage,/export function applyCompanyConfiguration\(/)
const company = readFileSync('src/company.js','utf8')
assert(company.includes('/* company-storage.js */'))
writeFileSync(out+'/company.js',company.replace('/* company-storage.js */',() => storage.replace(/^export /gm,'')).trimEnd())
assert.match(exportTitle,/export function getExportTitle\(filename\)/)
assert.doesNotMatch(exportTitle,/^import /m)
assert.match(printOptions,/export function getPrintOptions\(pageWidth, pageHeight\)/)
assert.doesNotMatch(printOptions,/^import |\b(?:require|eval)\(/m)
const libraries = section(desktop,"this.actions.addAction('newLibrary...",'// Replaces import action')
// File > Import preserves an SVG's viewport. Generic drag/drop crops it to the artwork.
const svgImport = section(desktop,'if (/\\.svg$/i.test(path))','catch(e)')
  .replace(/\s*\}\s*\}$/, '')
  .replace('var pt = graph.getInsertPoint();',
    "if (editorUi.getCurrentFile() !== current) return editorUi.handleError({message:mxResources.get('fileChanged')}); var pt = graph.getInsertPoint();")
assert.match(svgImport,/editorUi\.getCurrentFile\(\) !== current/)
assert.match(svgImport,/graph\.setSelectionCells\(editorUi\.importXml\(data\)\)/)
const plugins = section(desktop,"editorUi.actions.addAction('plugins...", "editorUi.actions.addAction('exit'")
  .replace('pluginsMap[plugins[i]]', "pluginsMap[plugins[i].replace(/^\\//,'')]")
// Extract numeric window defaults from the signed app without executing its main process.
const dimensions = {}
for (const key of ['DEFAULT_WIDTH','DEFAULT_HEIGHT','MIN_SIZE','TITLE_BAR_HEIGHT','VISIBLE_WIDTH','VISIBLE_HEIGHT']) {
  const values = [...windowBounds.matchAll(new RegExp('^const '+key+' = (\\d+);$','gm'))]
  assert.equal(values.length,1,'Review window-bounds.js '+key)
  dimensions[key] = Number(values[0][1])
}
const fallbackMatches = [...mainProcess.matchAll(/store\.get\('lastWinSize'\)\) \|\| '(\d+),(\d+),(-?\d+),(-?\d+),false,false';/g)]
assert.equal(fallbackMatches.length,1,'Review the desktop window defaults')
const [fallback] = fallbackMatches
assert.deepEqual(fallback.slice(1,3).map(Number),[dimensions.DEFAULT_WIDTH,dimensions.DEFAULT_HEIGHT])
const newWindows = [...desktop.matchAll(/electron\.sendMessage\('newfile', \{width: (\d+)\}\)/g)]
assert.equal(newWindows.length,1,'Review the new diagram window width')
const [newWindow] = newWindows
dimensions.NEW_WIDTH = Number(newWindow[1])
const defaults = Object.entries({...dimensions,DEFAULT_X:Number(fallback[3]),DEFAULT_Y:Number(fallback[4])}).map(([key,value]) => {
  const position = key === 'DEFAULT_X' || key === 'DEFAULT_Y'
  assert(Number.isInteger(value) && Math.abs(value) <= 0x7fffffff && (position || value > 0),key)
  return 'const '+key+': '+(position ? 'i32' : 'u32')+' = '+value+';\n'
})
writeFileSync('src-tauri/gen/window-bounds.rs',defaults.join(''))
const newFile = section(desktop.replace(newWindow[0],"newWindow()"),
  "var oldNew = this.actions.get('new').funct;",'// Adds shortcut keys for file operations')
const fileKeys = section(desktop,"editorUi.keyHandler.bindAction(78,", "var isFullScreen =")
const preferences = section(menus,"var enableSpellCheck = urlParams['enableSpellCheck']", "var langMenu = this.get('language');")
  .replace(/var autoUpdate = [\s\S]*?(?=\/\/ A setting that the company)/,'')
  .replace(/lockCompanySetting\(autoUpdateAction,.*;/,'')
  .replaceAll('EditorUi.isCompanyEnforced(key)','Object.hasOwn(enforcedSettings,key)')
  .replaceAll('EditorUi.getCompanyEnforced()[key]','enforcedSettings[key]')
  .replace('var val = parseInt(newValue);','var val = validateDelay(newValue);')
  .replace('mxSettings.save();','mxSettings.save(); editorUi.scheduleDrafts();')
  .replace(/\s*\}$/, '')
assert.match(preferences,/validateDelay\(newValue\)/)
assert.match(preferences,/editorUi\.scheduleDrafts\(\)/)
assert.doesNotMatch(preferences,/autoUpdateAction|toggleAutoUpdate/)
const helpers = section(desktop.replaceAll('App.prototype.', 'ui.').replaceAll('electron.', 'bridge.'),
  'ui.appMenuDelay =', 'ui.loadArgs = function(argsObj)')
// Desktop storage uses WebView file handles and keeps the existing Tauri preference key.
const autosave = section(desktop,'LocalFile.prototype.isPdfFile =','LocalFile.prototype.getTitle =')
  .replaceAll('.fileObject','.fileHandle')
  .replaceAll("'.pdfAutosave'","'desktop.pdfAutosave'")
const rename = section(desktop,'LocalFile.prototype.isRenamable =','var autoSaveEnabled =')
const recentTitle = section(desktop,'var title = this.fileObject.path;', 'this.ui.addRecent({id: this.fileObject.path')
  .replace('this.fileObject.path','path')
const recentMenu = section(desktop,"this.put('openRecent', new Menu",'// Replaces file menu')
  .replace(/function doOpenRecent\(\)[\s\S]*?(?=\}, parent\);)/, 'editorUi.openRecent(entry.id);')
assert.doesNotMatch(recentMenu,/loadArgs|doOpenRecent/)
assert.match(autosave,/DiagramFormatPanel\.prototype\.addOptions/)
const fileMenu = section(desktop,"this.put('file', new Menu", '\n\t};')
const contextTemplate = section(contextMenu,'const separator =','// Shows the menu in every window')
const imageSection = section(contextTemplate,'if (isImage)','if (showInspect)')
assert.deepEqual(imageSection.match(/contents\.\w+\([^)]*\)/g),
  ['contents.downloadURL(params.srcURL)','contents.copyImageAt(params.x, params.y)'])
// Only extract the upstream editable image commands. WebView2 names the two image actions differently.
const editableImage = section(contextTemplate,'if (params.isEditable)','if (showInspect)')
const imageActions = [...editableImage.matchAll(/contents\.(\w+)\(|\bseparator\b/g)].map(([,name]) =>
  ({downloadURL:'saveImageAs', copyImageAt:'copyImage'})[name] ?? name ?? '')
assert(imageActions.includes('saveImageAs') && imageActions.includes('copyImage'))
writeFileSync(out+'/image-menu.json',JSON.stringify(imageActions))
const rules = section(appMenu, 'const editCommands =', '// Describes everything that needs a new menu')
assert.deepEqual([...helpers.matchAll(/bridge\.\w+\('([^']+)'/g)].map(match=>match[1]),
  ['appMenuItem','appMenu','appMenuEdit'])
assert.match(helpers,/Menus\.prototype\.getAppMenuLabel = function\(cell\)/)
assert.match(rules,/export function readMenus\(data\)/)
writeFileSync(out+'/menu.js', `${desktop.slice(0,desktop.indexOf('*/')+2)}
window.desktopMenus = (() => {
  ${menuLabels.replace(/^export /gm,'')}
  ${rules.replace(/^export /gm,'')}
  ${contextTemplate.replace(/^export /gm,'')}
  ${exportTitle.replace(/^export /gm,'')}
  ${printOptions.replace(/^export /gm,'')}
  return {getContextMenuTemplate,getMenuLabels,readMenus,getZoomFactor,getEditCommand,getExportTitle,getPrintOptions}
})()
window.installDesktopPreferences = function(editorUi,urlParams,enforcedSettings,validateDelay) {
  ${preferences}
  return desktopItems
}
window.importDesktopSvg = function(editorUi,current,path,data) {
  const graph = editorUi.editor.graph
  let asImage = false
  ${svgImport}
}
window.installDesktopActions = function(editorUi,windows,newWindow) {
  ${newFile}
  ${libraries}
  ${plugins}
  if (windows) {
    ${fileKeys}
  }
}
window.installAppMenuHelpers = (ui,bridge) => {
  const urlParams = {appMenuLayout:'mac'}
  ${helpers}
}
window.desktopOpenFilters = ${openFilters}
window.desktopExportFilters = function(format) {
  ${exportFilters}
  return filters || []
}
window.installRecovery = function(readBackup) {
  ${recovery}
}
window.installSaveFilters = function(ui) {
  ${saveFilters}
}
window.desktopExportViewState = function(editorUi,args,pdf) {
  const extras = {}
  const graph = editorUi.editor.graph
  if (pdf) {
    const grid = args.grid, format = 'pdf'
    ${pdfGrid}
  } else {
    ${printGrid}
  }
  ${viewState}
  return Object.keys(extras).length ? JSON.parse(JSON.stringify(extras)) : null
}
window.applyDesktopExportViewState = function(graph,extras,currentPageId) {
  const model = graph.getModel()
  ${cellView}
  ${pageView}
  // createPageGraph has already validated its view before the tag filter is applied.
  if (extras.hiddenTags) graph.refreshHiddenTags()
}
window.installDesktopPdfReader = function() {
  ${pdfReader}
}
window.installDesktopFiles = function() {
  const app = App.prototype
  ${externalComms}
  ${aiModels}
  ${appVersion}
  ${history}
  LocalFile.prototype.isOlderDesktopVersion = function(latestFile) {
    ${staleCheck}
    return stale
  }
  ${filenames}
  ${documentDialogs}
  ${isUnsaved}
  window.desktopIsUnsaved = isUnsaved
  ${autosave}
  ${rename}
  const canSave = LocalFile.prototype.isAutosave
  LocalFile.prototype.isAutosave = function() {
    return !this.invalidFileHandle && canSave.call(this)
  }
}
window.installRecentMenu = function(editorUi) {
  ${recentMenu}
}
window.recentEntry = function(path) {
  ${recentTitle}
  return {id:path,title}
}
window.installDesktopFileMenu = function(editorUi) {
  ${fileMenu}
}
${readFileSync('src/menu.js','utf8')}`)
const pdf = 'node_modules/@cantoo/pdf-lib'
cpSync(pdf+'/dist/pdf-lib.min.js',out+'/pdf-lib.min.js')
cpSync(pdf+'/LICENSE.md',out+'/pdf-lib.LICENSE.md')
function replace(path, before, after) {
  const text = readFileSync(path,'utf8')
  assert.match(text,before,path)
  writeFileSync(path,text.replace(before,after))
}
replace(out+'/index.html',/<script src="js\/bootstrap\.js">/,`<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: blob:; font-src 'self' data: https://fonts.gstatic.com; connect-src https://fonts.googleapis.com https://fonts.gstatic.com 'self' ipc: http://ipc.localhost data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'">
${scripts.map(name => `<script src="${name}"></script>`).join('\n')}
<script src="js/bootstrap.js">`)
const bootstrap = out+'/js/bootstrap.js'
// Keep browser document storage off. Enable local configuration, preferences and the
// local scratchpad. Assert the upstream guards still exist after upgrades.
const editor = out+'/js/app.min.js'
const allowDesktop = '(isLocalStorage||!window.desktopCli)'
replace(editor,/isLocalStorage(?=\)try\{var \w+=localStorage\.getItem\("\.drawio-config"\);[^;]*\.language)/,allowDesktop)
replace(editor,/(null==urlParams\.lang&&)isLocalStorage(?=&&[^;]{0,55}mxSettings\.settings\.language)/g,'$1'+allowDesktop)
// Let Init.js resolve the system locale and saved language just as in Electron.
replace(editor,/window\.mxIsElectron(?=&&\(\w+=urlParams\.appLang,)/,'!window.desktopCli')
// Use Editor.featureDefaults for desktop, including theme, config and URL overrides.
replace(editor,/(Editor\.getFeaturePlatform=function\(\)\{return )window\.mxIsElectron(?=\?"desktop")/,'$1!window.desktopCli')
// Keep the built-in Help input and Fusion's search hook. Register the desktop actions when Help opens.
replace(editor,/(this\.put\("help",new Menu\(mxUtils\.bind\(this,function\(\w+,\w+\)\{if\(mxClient\.IS_CHROMEAPP\|\|!)\w+\.isOffline\(\)/,'$1window.desktopCli')
replace(editor,/EditorUi\.isElectronApp(?=\?\(\w+\.actions\.addAction\("website\.\.\.")/,'!window.desktopCli')
replace(editor,/\w+\.actions\.addAction\("check4Updates",function\(\)\{\w+\.checkForUpdates\(\)\}\),\w+\.actions\.addAction\("restartToUpdate",function\(\)\{\w+\.installUpdate\(\)\}\),/,'')
replace(editor,/"1"!=urlParams\.disableUpdate&&this\.addMenuItems\(\w+,\[[^\]]+"restartToUpdate":"check4Updates","-"\],\w+\),/,'')
// Offline mode disables cloud services. It is not a network fault for local desktop files.
replace(editor,/(prototype\.getNetworkStatus=function\(\)\{var \w+=null;if\()this\.isOffline\(!0\)/,
  '$1this.isOffline(!0)&&!this.isStandaloneApp()')
replace(editor,/EditorUi\.isElectronApp(?=\?\w+\.openLink\("[^"]+drawio-desktop\/wiki\/Getting-Support")/,'!window.desktopCli')
// Editor.js and Menus.js both expose the same math help link on desktop.
replace(editor,/EditorUi\.isElectronApp(?=\)&&[^;]{0,80}\/faq\/math-typesetting")/g,'!window.desktopCli')
// Match desktop defaults without resetting an explicit autosave preference.
replace(editor,/(autosave[:=])!EditorUi\.isElectronApp/g,'$1false')
replace(editor,/mxClient\.IS_CHROMEAPP\|\|\s*EditorUi\.isElectronApp(?=\)this\.editor\.addListener\("autosaveChanged")/,'!window.desktopCli')
// Dialog help still goes through the native external-link confirmation.
replace(editor,/\b\w+\.isOffline\(\)(?=\|\|\s*(?:null==\w+\|\|)?\w+\.appendChild\(\w+\.createHelpIcon\()/g,'window.desktopCli')
// Named export presets use the same desktop preferences as the last export.
replace(editor,/isLocalStorage(?=&&0<=mxUtils\.indexOf\(EditorUi\.exportPresetFormats,)/,allowDesktop)
// Enable both the configuration dialog and its startup reader.
replace(editor,/isLocalStorage(?=&&\s*null!=localStorage&&"1"!=urlParams\.embed\?\w+\.actions\.addAction\("configuration\.\.\.")/,allowDesktop)
replace(editor,/isLocalStorage(?=&&\s*null!=localStorage&&"1"!=urlParams\.embed\)\{var \w+=localStorage\.getItem\(Editor\.configurationKey\))/,allowDesktop)
replace(editor,/isLocalStorage(?=\)\{\w+\.updateOfflineLanguages\(\))/,allowDesktop)
replace(editor,/isLocalStorage(?=&&\s*"undefined"!==typeof JSON\)try\{delete mxSettings\.settings\.isNew)/,allowDesktop)
replace(editor,/isLocalStorage(?=&&\s*"undefined"!==typeof JSON&&mxSettings\.parse)/,allowDesktop)
replace(editor,/isLocalStorage(?=&&localStorage\.removeItem\(mxSettings\.key\))/,allowDesktop)
replace(editor,/isLocalStorage(?=\|\|mxClient\.IS_CHROMEAPP\)[^;]{0,65}"scratchpad")/g,allowDesktop)
replace(editor,/isLocalStorage(?=\|\|mxClient\.IS_CHROMEAPP\)&&window\.setTimeout\(mxUtils\.bind\(this,\s*function\(\)\{try\{var \w+=decodeURIComponent)/,allowDesktop)
// Register the upstream embedding dialogs without enabling browser cloud storage.
replace(editor,/d\.isOffline\(\)\|\|(?="1"==urlParams.embed\|\|\s*\(d.actions.addAction\("microsoftOffice)/,'window.desktopCli||')
replace(editor,/c\.isOffline\(\)\|\|(?=\("1"!=urlParams.embed&&c.actions.put\("embedNotion)/,'window.desktopCli||')
replace(editor,/c\.isOffline\(\)\|\|(?=this.addMenuItems\(\w+,\s*\["embedIframe"\])/,'window.desktopCli||')
// Menus.js includes Embed under Export As in desktop Fusion.
replace(editor,/\w+\.isOffline\(\)(?=\|\|\s*\(\w+\.addSeparator\(\w+\),\w+\.menus\.addSubmenu\("embed")/,'window.desktopCli')
// Select the desktop menu branches without installing Electron IPC handlers.
// Menus.js places desktop preferences before Configuration in Simple and before Math in Classic.
replace(editor,/EditorUi\.isElectronApp&&((?:\w+\.menus|this)\.addMenuItems\(\w+,)x(,\w+\))/g,
  'this.desktopItems&&$1this.desktopItems$2')
replace(editor,/!\w+\.isOfflineApp\(\)&&isLocalStorage(?=&&this\.addMenuItem\(\w+,"plugins",)/,'!window.desktopCli')
replace(editor,/EditorUi\.isElectronApp(?=\|\|"draw.io"!=\w+\.getServiceName\(\)\|\|\w+\.addItem\(mxResources\.get\("openInNewWindow"\))/g,'!window.desktopCli')
replace(editor,/window\.mxIsElectron(?=\|\|\(\w+\.actions\.addAction\("dataSources\.\.\.")/,'!window.desktopCli')
// Keep the three original FilenameDialogs. Only the native bridge may fetch their URLs.
const urlMenus = []
replace(editor,/this\.put\("(importFrom|openFrom|openLibraryFrom)",new Menu[\s\S]*?mxResources\.get\("url"\)\);/g,
  (menu,mode) => {
    urlMenus.push(mode)
    const gate = /(\w+)\.isOffline\(\)\|\|(?=\(\w+\.addSeparator\(\w+\),\w+\.addItem\(mxResources\.get\("url"\))/
    const callback = /(new FilenameDialog\((\w+),"",mxResources\.get\("(?:import|open)"\),)function\(\w+\)\{[\s\S]*\}(?=,mxResources\.get\("url"\)\);$)/
    assert.match(menu,gate)
    assert.match(menu,callback)
    return menu.replace(gate,'$1.desktopUrlImport&&').replace(callback,'$1url=>$2.desktopUrlImport("'+mode+'",url)')
  })
assert.deepEqual(urlMenus,['importFrom','openFrom','openLibraryFrom'])
replace(editor,/EditorUi\.isElectronApp(?=\?\(c.menus.addMenuItems\(\w+,\["new","open"\])/,'!window.desktopCli')
replace(editor,/EditorUi\.isElectronApp(?=\|\|"atlassian"==c.getServiceName\(\)\?c.menus.addMenuItems\(\w+,\["import"\])/,'!window.desktopCli')
replace(editor,/c\.isOfflineApp\(\)(?=\?"upload":"makeCopy")/,'window.desktopCli')
replace(editor,/!c\.isOffline\(\)(?=\)\);if\(\(isLocalStorage\|\|!window.desktopCli\))/,'!window.desktopCli')
replace(editor,/c\.insertTemplateEnabled&&\s*!c\.isOffline\(\)/g,'c.insertTemplateEnabled')
replace(editor,/if\(null!=h&&null!=h\.fileObject&&null!=h\.fileObject\.path\)\{[^}]+pathFilename[^}]+\}/,
  fields => fields.replaceAll('h.fileObject','h.fileHandle'))
replace(editor,/EditorUi\.isElectronApp(?=\)\{var \w+=a\.getPdfFileProperties\(a\.fileNode\)\.notes)/,'!window.desktopCli')
// Print help opens in the system browser, like the desktop math help link.
replace(editor,/\w+\.isOffline\(\)(?=&&!mxClient\.IS_CHROMEAPP[^;]{0,130}\/print-diagram)/g,'window.desktopCli')
// Expose the desktop Notes control and pass its value to the local PDF bridge.
replace(editor,/(\.lastPrintIcons:!1;null!=\w+&&)EditorUi\.isElectronApp/,'$1!window.desktopCli')
replace(editor,/(\.icons=\w+\.checked&&)EditorUi\.isElectronApp/,'$1!window.desktopCli')
const fusion = out+'/js/fusion.min.js'
replace(fusion,/!\w+\.isOfflineApp\(\)&&isLocalStorage(?=&&this\.addMenuItems\(\w+,\["plugins"\],)/,'!window.desktopCli')
replace(fusion,/(\.isSimpleOmnibox\(\)&&\(mxClient\.IS_CHROMEAPP\|\|!)this\.isOffline\(\)/,'$1window.desktopCli')
replace(fusion,/(\w+)\.insertTemplateEnabled&&!\1\.isOffline\(\)/g,'$1.insertTemplateEnabled')
replace(fusion,/h\.isOffline\(\)(?=\|\|\(this.simpleEmbedItem)/,'window.desktopCli')
replace(bootstrap,/App\.main\(\);/,'if(window.cliProfile) window.cliProfile.app=Date.now(); window.installDesktopPdfReader(); if(!window.desktopCli) window.installDesktopFiles(); App.main(window.desktopReady);')
replace(bootstrap,/var mxIsElectron = [^;]+;/,`var mxIsElectron = false;
if (!window.desktopCli) {
    urlParams['appLang'] = window.desktopLocale || navigator.language;
    let theme;
    try { theme = JSON.parse(localStorage.getItem('.drawio-config'))?.ui; }
    catch { /* Keep the default if settings are unreadable. */ }
    urlParams['ui'] = ['kennedy','simple','min','sketch','atlas'].includes(theme) ? theme : 'fusion';
}
urlParams['contrast'] = '0';
if (window.cliSvg) urlParams['chrome'] = '0';
urlParams['dev'] = '0';
urlParams['pwa'] = '0';
urlParams['isGoogleFontsEnabled'] = window.desktopGoogleFonts ? '1' : '0';`)
// Keep the localhost startup order without references to the omitted Electron and dev scripts.
replace(bootstrap,/\/\/ Changes paths for local development environment[\s\S]*?(?=\/\/ Adds basic error handling)/,`
if(window.cliProfile) window.cliProfile.bootstrap=Date.now();
mxscript('js/PreConfig.js', function() {
    mxscript('js/app.min.js', function() {
        if (!window.desktopCli) {
            // Only WKWebView receives native precision flags from mac.rs.
            if (mxClient.IS_MAC) {
                Graph.zoomWheel = true;
                Graph.prototype.isTrackpadWheelEvent = () => window.desktopPrecise === true;
            }
            Editor.fusionThemeOffered = true;
            Editor.isSettingsEnabled = () => true;
            App.initPluginCallback();
            EditorUi.prototype.isScratchpadEnabled = () => true;
        }
        mxScriptsLoaded = true;
        checkAllLoaded();
        mxscript('js/PostConfig.js');
    });
});
`)
