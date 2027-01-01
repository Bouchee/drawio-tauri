import {existsSync, cpSync, readFileSync, writeFileSync, rmSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {copyDesktop} from './extract.mjs'
import {cliRules} from './patches/cli.mjs'
import {prepareNative} from './patches/native.mjs'
import {fileCode, fileDialogs} from './patches/files.mjs'
import {exportCode} from './patches/export.mjs'
import {menuCode} from './patches/menu.mjs'
import {patchEditor} from './patches/editor.mjs'
import {patchBootstrap} from './patches/bootstrap.mjs'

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
const upstream = copyDesktop(app,out,version)
writeFileSync('src-tauri/gen/cli-rules.rs',cliRules(upstream))

// Generate the Rust fast path's markup from the verified, standalone viewer generator.
// Only the escaped title and the streamed data-mxgraph JSON vary within each layout.
const {buildHtmlExport} = await import(pathToFileURL(resolve(out,'html-export.js')))
const layouts = []
for (const htmlFit of [false,true]) {
  for (const htmlZoom of [false,true]) {
    const options = {htmlFit,htmlZoom,htmlTags:false,htmlLayers:false}
    const html = [...buildHtmlExport('xml','DRAWIO_TITLE',options)].join('')
    const parts = html.split(/DRAWIO_TITLE|(?<=data-mxgraph=")[^"]+/)
    assert.equal(parts.length,3,'Review the HTML viewer template')
    layouts.push(parts)
  }
}
writeFileSync('src-tauri/gen/html-layouts.rs',
  'const HTML_LAYOUTS: [[&str; 3]; 4] = '+JSON.stringify(layouts)+';\n')
assert.equal(upstream.desktop,readFileSync(source+'/js/diagramly/ElectronApp.js','utf8').replaceAll('\r\n','\n'),'Editor and desktop menu revisions differ')

const formats = ['pdf-text.js','export.js','import.js']
const entries = {
  'index.html':['company.js','preferences.js','mac.js','menu.js',...formats,'drafts.js','document-save.js','sync.js','library.js','live.js','desktop.js'],
  'cli.html':['preferences.js',...formats,'cli.js','desktop.js']
}
for (const name of new Set(Object.values(entries).flat())) {
  if (['company.js','menu.js','export.js','cli.js','live.js'].includes(name)) continue
  const file = name === 'mac.js' ? 'environment.js' : name
  cpSync('bridge/'+file, out+'/'+name)
}
const edits = JSON.parse(readFileSync('src-tauri/src/live/edits.json','utf8'))
writeFileSync(out+'/live.js',readFileSync('bridge/live.js','utf8')
  .replace('/* live edits */ {}',()=>JSON.stringify(edits)))
const pdf = 'node_modules/@cantoo/pdf-lib'
cpSync(pdf+'/dist/pdf-lib.min.js',out+'/pdf-lib.min.js')
cpSync(pdf+'/LICENSE.md',out+'/pdf-lib.LICENSE.md')

const newWindowCall = prepareNative(out,upstream)
// Preserve the order and boundaries of the desktop hooks in the shipped bundle.
writeFileSync(out+'/menu.js', [
  menuCode(out,upstream,source,newWindowCall),
  fileDialogs(upstream),
  fileCode(upstream),
  readFileSync('bridge/menu.js','utf8')
].join('\n'))
writeFileSync(out+'/export.js',exportCode(upstream,source)+'\n'+readFileSync('bridge/export.js','utf8'))
assert.match(upstream.exportTitle,/^export function getExportTitle\(filename\)/m)
assert.doesNotMatch(upstream.exportTitle,/^import /m)
writeFileSync(out+'/cli.js',upstream.exportTitle.replace(/^export function getExportTitle/m,'window.getExportTitle = function') +
  '\n'+readFileSync('bridge/cli.js','utf8'))
patchEditor(out)
cpSync(source+'/js/viewer-static.min.js',out+'/js/viewer-static.min.js')
patchBootstrap(out,entries,source)
