import {copyFileSync, existsSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync, rmSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {copyDesktop, webSourceDigest} from './extract.mjs'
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
const smoke = process.argv[2] === '--smoke'
const out = smoke ? 'src-tauri/target/smoke-web' : 'dist'
const outParent = dirname(resolve(out))
mkdirSync(outParent,{recursive:true})
const stage = mkdtempSync(join(outParent,'.prepare-'))
const genDir = 'src-tauri/gen'
const genStage = mkdtempSync(join(tmpdir(),'drawio-gen-'))
let backup
try {
  const upstream = copyDesktop(app,stage,version,genStage)
  writeFileSync(join(genStage,'cli-rules.rs'),cliRules(upstream))

  // Generate the Rust fast path's markup from the verified, standalone viewer generator.
  // Only the escaped title and the streamed data-mxgraph JSON vary within each layout.
  const {buildHtmlExport} = await import(pathToFileURL(resolve(stage,'html-export.js')))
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
  writeFileSync(join(genStage,'html-layouts.rs'),
    'const HTML_LAYOUTS: [[&str; 3]; 4] = '+JSON.stringify(layouts)+';\n')
  assert.equal(upstream.desktop,readFileSync(source+'/js/diagramly/ElectronApp.js','utf8').replaceAll('\r\n','\n'),'Editor and desktop menu revisions differ')

  const formats = ['pdf-text.js','export.js','import.js']
  const entries = {
    'index.html':['company.js','preferences.js','environment.js','files.js','menu.js',...formats,'drafts.js','document-save.js','sync.js','library.js','live.js','desktop.js'],
    'cli.html':['preferences.js',...formats,'cli.js','desktop.js']
  }
  for (const name of new Set(Object.values(entries).flat())) {
    if (['company.js','files.js','menu.js','export.js','cli.js','live.js'].includes(name)) continue
    cpSync('bridge/'+name, stage+'/'+name)
  }
  const edits = JSON.parse(readFileSync('src-tauri/src/live/edits.json','utf8'))
  const live = readFileSync('bridge/live.js','utf8')
  const liveMarker = '/* live edits */ {}'
  assert.equal(live.split(liveMarker).length,2,'Missing live edits marker in bridge/live.js')
  writeFileSync(stage+'/live.js',live.replace(liveMarker,()=>JSON.stringify(edits)))
  const pdf = 'node_modules/@cantoo/pdf-lib'
  cpSync(pdf+'/dist/pdf-lib.min.js',stage+'/pdf-lib.min.js')
  cpSync(pdf+'/LICENSE.md',stage+'/pdf-lib.LICENSE.md')

  const newWindowCall = prepareNative(stage,upstream,genStage)
  // Keep upstream file helpers separate from menu wiring while loading files before menu.
  writeFileSync(stage+'/files.js', [
    fileDialogs(upstream),
    fileCode(upstream)
  ].join('\n'))
  writeFileSync(stage+'/menu.js', [
    menuCode(stage,upstream,source,newWindowCall),
    readFileSync('bridge/menu.js','utf8')
  ].join('\n'))
  writeFileSync(stage+'/export.js',exportCode(upstream,source)+'\n'+readFileSync('bridge/export.js','utf8'))
  assert.match(upstream.exportTitle,/^export function getExportTitle\(filename\)/m)
  assert.doesNotMatch(upstream.exportTitle,/^import /m)
  writeFileSync(stage+'/cli.js',upstream.exportTitle.replace(/^export function getExportTitle/m,'window.getExportTitle = function') +
    '\n'+readFileSync('bridge/cli.js','utf8'))
  patchEditor(stage)
  cpSync(source+'/js/viewer-static.min.js',stage+'/js/viewer-static.min.js')
  patchBootstrap(stage,entries,source)

  const digest = webSourceDigest()
  const stampPath = join(genDir,'web-stamp.json')
  if (existsSync(out)) {
    backup = join(outParent,'.prepare-old-'+process.pid+'-'+Date.now())
    renameSync(out,backup)
  }
  try { renameSync(stage,out) }
  catch (error) {
    if (backup && existsSync(backup)) renameSync(backup,out)
    backup = undefined
    throw error
  }
  mkdirSync(genDir,{recursive:true})
  for (const name of readdirSync(genStage)) copyFileSync(join(genStage,name),join(genDir,name))
  const stamps = existsSync(stampPath) ? JSON.parse(readFileSync(stampPath,'utf8')) : {}
  stamps[smoke ? 'smoke-web' : 'dist'] = digest
  writeFileSync(stampPath,JSON.stringify(stamps,null,2)+'\n')
} finally {
  if (existsSync(stage)) rmSync(stage,{recursive:true,force:true})
  if (existsSync(genStage)) rmSync(genStage,{recursive:true,force:true})
  if (backup && existsSync(backup)) rmSync(backup,{recursive:true,force:true})
}
