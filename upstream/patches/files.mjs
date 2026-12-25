import assert from 'node:assert/strict'
import {section} from './helpers.mjs'

export function fileDialogs({desktop}) {
  const recovery = section(desktop.replace(
    "electron.request({action: 'getBkpFile', fileObject: {path: this.fileObject.path}},", 'readBackup(this.fileHandle.id,'),
    'LocalFile.prototype.getRecoveryVersion =','LocalFile.prototype.getDescriptor =')
    .replaceAll('this.fileObject','this.fileHandle').replace('this.fileHandle.path','this.fileHandle.id')
  assert.match(recovery,/readBackup\(this\.fileHandle\.id,/)
  const openFilters = section(desktop,'filters: [',"properties: ['openFile']").replace(/^filters: /,'').replace(/,$/,'')
  const exportFilters = section(desktop,'var filters = null;', "dlgConfig['filters'] = filters;")
  const saveFilters = section(desktop.replaceAll('App.prototype.', 'ui.'),
    'ui.createFileSystemFilters =','ui.saveFile = function(forceDialog')
  assert.match(openFilters,/^\[[\s\S]+\]$/)
  assert.match(exportFilters,/case 'xmlpng'/)
  assert.match(saveFilters,/ui\.createLibraryFileSystemFilters =/)
  return `window.desktopOpenFilters = ${openFilters}
window.desktopExportFilters = function(format) {
  ${exportFilters}
  return filters || []
}
window.installRecovery = function(readBackup) {
  ${recovery}
}
window.installSaveFilters = function(ui) {
  ${saveFilters}
}`
}

export function fileCode({desktop}) {
  const history = section(desktop,'LocalFile.prototype.maxOwnStateHashes =','// Asks the user before merging')
  const staleCheck = section(desktop,'var stale = false;', 'if (stale)')
  assert.match(staleCheck,/this\.isOwnPastState\(latestHash\)/)
  const appMethods = desktop.replaceAll('App.prototype.', 'app.')
  const externalComms = section(appMethods,'app.isExternalDataComms =','// No model of the configuration')
  const aiModels = section(appMethods,'app.getAiModels =','// About draw.io')
  const appVersion = section(desktop,'EditorUi.prototype.getAppVersion =','// Disables preview option')
  const documentDialogs = section(desktop,'EmbedDialog.showPreviewOption =','PrintDialog.electronPrint =')
  const isUnsaved = section(desktop,'const isUnsaved =', "electron.registerMsgListener('isModified'")
  assert.match(documentDialogs,/extension: 'pdf'/)
  const filenames = section(desktop,'EditorUi.prototype.normalizeFilename =','//In order not to repeat')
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
  return `window.installDesktopFiles = function() {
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
}`
}
