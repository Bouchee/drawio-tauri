import assert from 'node:assert/strict'
import {readFileSync, writeFileSync} from 'node:fs'
import {section} from './helpers.mjs'

export function menuCode(out, upstream, source, newWindowCall) {
  const {desktop,menuLabels,appMenu,contextMenu,printOptions} = upstream
  assert.match(menuLabels,/export function getMenuLabels\(locale\)/)
  const menus = readFileSync(source+'/js/diagramly/Menus.js','utf8').replaceAll('\r\n','\n')
  const editorUi = readFileSync(source+'/js/diagramly/EditorUi.js','utf8').replaceAll('\r\n','\n')
  const copyXml = section(editorUi,'EditorUi.prototype.copyXml = function(cut)','EditorUi.prototype.pasteXml =')
  const selection = section(copyXml,'cells = graph.getSelectionCells();','// Some browsers return no promise')
  assert.match(selection,/var xml = mxUtils\.getXml\(graph\.encodeCells\(cells\)\);$/)
  assert.doesNotMatch(selection,/navigator\.clipboard|graph\.removeCells/)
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
    .replace('pluginsMap[plugins[i]]', 'pluginsMap[window.desktopPluginPath(plugins[i])]')
    .replace('delete pluginsMap[plugin]', 'delete pluginsMap[window.desktopPluginPath(plugin)]')
  const newFile = section(desktop.replace(newWindowCall,"newWindow()"),
    "var oldNew = this.actions.get('new').funct;",'// Adds shortcut keys for file operations')
  const fileKeys = section(desktop,"editorUi.keyHandler.bindAction(78,", "var isFullScreen =")
  const preferences = section(menus,"var enableSpellCheck = urlParams['enableSpellCheck']", "var langMenu = this.get('language');")
    .replace(/var autoUpdate = [\s\S]*?(?=\/\/ A setting that the company)/,'')
    .replace(/lockCompanySetting\(autoUpdateAction,.*;/,'')
    .replaceAll('EditorUi.isCompanyEnforced(key)','Object.hasOwn(enforcedSettings,key)')
    .replaceAll('EditorUi.getCompanyEnforced()[key]','enforcedSettings[key]')
    .replace('var val = parseInt(newValue);','var val = validateDelay(newValue);')
    .replace(/EditorUi\.draftSaveDelay = val \* 1000;[\s\S]*?(?=mxSettings\.setDraftSaveDelay)/,'')
    .replace('mxSettings.save();','mxSettings.save(); editorUi.scheduleDrafts();')
    .replace(/\s*\}$/, '')
  assert.match(preferences,/validateDelay\(newValue\)/)
  assert.match(preferences,/editorUi\.scheduleDrafts\(\)/)
  assert.doesNotMatch(preferences,/EditorUi\.enableDrafts|autoUpdateAction|toggleAutoUpdate/)
  const helpers = section(desktop.replaceAll('App.prototype.', 'ui.').replaceAll('electron.', 'bridge.'),
    'ui.appMenuDelay =', 'ui.loadArgs = function(argsObj)')
  const contextTemplate = section(contextMenu,'const separator =','// Shows the menu in every window')
  const imageSection = section(contextTemplate,'if (isImage)','if (showInspect)')
  assert.deepEqual(imageSection.match(/contents\.\w+\([^)]*\)/g),
    ['contents.downloadURL(params.srcURL)','contents.copyImageAt(params.x, params.y)'])
  // Only extract the upstream editable image commands. WebView2 names the two image actions differently.
  const editableImage = section(contextTemplate,"if (params.isEditable)\n\t{\n\t\titems.push({label: 'Cu&t'",'if (showInspect)')
  const imageActions = [...editableImage.matchAll(/contents\.(\w+)\(|\bseparator\b/g)].map(([,name]) =>
    ({downloadURL:'saveImageAs', copyImageAt:'copyImage'})[name] ?? name ?? '')
  assert(imageActions.includes('saveImageAs') && imageActions.includes('copyImage'))
  writeFileSync(out+'/image-menu.json',JSON.stringify(imageActions))
  const rules = section(appMenu, 'const editCommands =', '// Describes everything that needs a new menu')
  assert.deepEqual([...helpers.matchAll(/bridge\.\w+\('([^']+)'/g)].map(match=>match[1]),
    ['appMenuItem','appMenu','appMenuEdit'])
  assert.match(helpers,/Menus\.prototype\.getAppMenuLabel = function\(cell\)/)
  assert.match(rules,/export function readMenus\(data\)/)

  return `${desktop.slice(0,desktop.indexOf('*/')+2)}
window.desktopMenus = (() => {
  ${menuLabels.replace(/^export /gm,'')}
  ${rules.replace(/^export /gm,'')}
  ${section(appMenu,'function findSettings(entry)','// Does not collide')}
  ${section(appMenu,'function getMenuKey(item, menuKey)','export default class AppMenu')}
  ${contextTemplate.replace(/^export /gm,'')}
  ${printOptions.replace(/^export /gm,'')}
  function encodeSelection(graph,cut) {
    let cells
    ${selection}
    return {cells,xml}
  }
  return {encodeSelection,getContextMenuTemplate,getMenuLabels,readMenus,findSettings,getZoomFactor,getEditCommand,getPrintOptions}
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
}`
}
