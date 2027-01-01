import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {section} from './helpers.mjs'

export function exportCode({desktop,renderer},source) {
  const paper = section(renderer,'graph.getPageSize = function()', '\n\t\t}\n')
  assert.match(paper,/graph\.view\.getBackgroundPageBounds = function\(\)/)
  assert.match(paper,/this\.graph\.getPageLayout\(\)/)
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
  assert.match(pdfReader,/Editor\.extractGraphModelFromPdf = function/)
  return `window.installExportPaper = function(graph) {
  ${paper}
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
}`
}
