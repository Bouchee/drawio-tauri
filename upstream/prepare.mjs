import {existsSync, cpSync, readFileSync, writeFileSync, rmSync} from 'node:fs'
import {resolve} from 'node:path'
import assert from 'node:assert/strict'
import {copyDesktop} from './extract.mjs'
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
assert.equal(upstream.desktop,readFileSync(source+'/js/diagramly/ElectronApp.js','utf8').replaceAll('\r\n','\n'),'Editor and desktop menu revisions differ')

const policy = ['company.js','preferences.js']
const formats = ['pdf-text.js','export.js','import.js']
const entries = {
  'index.html':[...policy,'mac.js','menu.js',...formats,'drafts.js','document-save.js','sync.js','library.js','live.js','desktop.js'],
  'cli.html':[...policy,...formats,'cli.js','desktop.js']
}
for (const name of new Set(Object.values(entries).flat())) {
  if (['company.js','menu.js','export.js','cli.js'].includes(name)) continue
  const file = name === 'mac.js' ? 'environment.js' : name
  cpSync('bridge/'+file, out+'/'+name)
}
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
