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

const gen = existsSync('src-tauri/Cargo.toml') ? 'src-tauri/gen' : null
const smoke = process.argv[2] === '--smoke'
assert(!smoke || gen, '--smoke requires src-tauri/Cargo.toml')
const source = 'drawio/src/main/webapp'
const version = readFileSync('drawio/VERSION','utf8').trim()
assert.equal(version,'33.0.9')
const app = process.env.DRAWIO_FUSION_APP || (process.platform === 'win32' ? [
  resolve(process.env.ProgramFiles,'draw.io'), resolve(process.env.LOCALAPPDATA,'Programs/draw.io')
] : [
  resolve('../Applications/draw.io.app'), '/Applications/draw.io.app'
]).find(existsSync)
assert(app && existsSync(app), `Fusion requires official draw.io ${version}. Set DRAWIO_FUSION_APP to the official installation directory`)
const out = smoke ? 'src-tauri/target/smoke-web' : 'dist'
rmSync(out,{recursive:true,force:true})
const upstream = copyDesktop(app,out,version,gen)
assert.equal(upstream.desktop,readFileSync(source+'/js/diagramly/ElectronApp.js','utf8').replaceAll('\r\n','\n'),'Editor and desktop menu revisions differ')

// Preserve the runtime script order and the legacy mac.js asset name on both platforms.
const scripts = ['host.js','company.js','preferences.js','mac.js','menu.js','pdf-text.js','export.js','import.js','drafts.js','document-save.js','cli.js','sync.js','library.js','live.js','desktop.js']
for (const name of scripts) {
  if (name === 'menu.js' || name === 'company.js') continue
  const file = name === 'mac.js' ? 'environment.js' : name
  cpSync('bridge/'+file, out+'/'+name)
}
const pdf = 'node_modules/@cantoo/pdf-lib'
cpSync(pdf+'/dist/pdf-lib.min.js',out+'/pdf-lib.min.js')
cpSync(pdf+'/LICENSE.md',out+'/pdf-lib.LICENSE.md')

const newWindowCall = prepareNative(out,upstream,gen)
// Preserve the order and boundaries of the desktop hooks in the shipped bundle.
writeFileSync(out+'/menu.js', [
  menuCode(out,upstream,source,newWindowCall),
  fileDialogs(upstream),
  exportCode(upstream,source),
  fileCode(upstream),
  readFileSync('bridge/menu.js','utf8')
].join('\n'))
patchEditor(out)
patchBootstrap(out,scripts)
