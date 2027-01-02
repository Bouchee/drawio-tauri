import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdirSync,readdirSync,readFileSync,statSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {verifiedArchive} from './verify.mjs'

export function webSourceDigest(root = '.') {
  const hash = createHash('sha256')
  const files = ['drawio/VERSION','src-tauri/src/live/edits.json']
  for (const dir of ['bridge','upstream']) {
    for (const entry of readdirSync(join(root,dir),{recursive:true})) {
      const rel = join(dir,entry).replaceAll('\\','/')
      if (statSync(join(root,rel)).isFile()) files.push(rel)
    }
  }
  for (const rel of files.sort()) {
    hash.update(rel+'\0')
    hash.update(readFileSync(join(root,rel)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

export function copyDesktop(app, out, version, genDir = 'src-tauri/gen') {
  const {main,web,read} = verifiedArchive(app, version)
  // WKWebView and WebView2 use the same release tree. Leave Electron startup and export to the host.
  const excluded = new Set(['META-INF','js/diagramly','export3.html','js/export-init.js','js/export.js','export-fonts.css'])
  function copy(files,path='') {
    mkdirSync(join(out,path),{recursive:true})
    for (const [name,item] of Object.entries(files)) {
      assert(name && name !== '.' && name !== '..' && !/[/\\:\0]/.test(name),name)
      const key = path + name
      if (excluded.has(key)) continue
      if (item.files) copy(item.files,key+'/')
      else writeFileSync(join(out,key),read(item,key))
    }
  }
  copy(web)
  writeFileSync(join(out,'html-export.js'),read(main['html-export.js'],'html-export.js'))
  const script = (files,name) => read(files[name],name).toString('utf8').replaceAll('\r\n','\n')
  // Keep policy filtering in Rust. Review any change to the set of allowed keys.
  const config = script(main,'company-config.js')
  const list = config.match(/export const EDITOR_KEYS = new Set\((\[[\s\S]*?\])\);/)?.[1]
  assert(list && /^\[\s*'[a-zA-Z0-9_]+'(?:,\s*'[a-zA-Z0-9_]+')*\s*\]$/.test(list))
  const keys = JSON.parse(list.replaceAll("'",'"')).sort().join('\n')+'\n'
  assert.equal(createHash('sha256').update(keys).digest('hex'),
    'cad967fa39492d8e96665321c0568c487b8c319bc163d26274da7e3484c30457',
    'Review changes to the upstream company configuration allowlist')
  mkdirSync(genDir,{recursive:true})
  writeFileSync(join(genDir,'editor-keys.txt'),keys)
  // Read the official directory allowlist as data. Explicit files follow the editor's import rules.
  const mainProcess = script(main,'electron.js')
  const scan = mainProcess.match(/var exportableExts = (\[[^\]]+\]);/)?.[1]
  assert(scan && /^\[\s*'\.[a-z0-9]+'(?:,\s*'\.[a-z0-9]+')*\s*\]$/.test(scan),'Review directory export formats')
  const extensions = JSON.parse(scan.replaceAll("'",'"')).map(ext=>ext.slice(1))
  writeFileSync(join(genDir,'scan-extensions.rs'),'const SCAN_EXTENSIONS: &[&str] = &'+JSON.stringify(extensions)+';\n')
  return {
    args:script(main,'args.js'),
    mainProcess,
    windowBounds:script(main,'window-bounds.js'),
    desktop:script(web.js.files.diagramly.files,'ElectronApp.js'),
    renderer:script(web.js.files,'export.js'),
    companyStorage:script(main,'company-storage.js'),
    exportTitle:script(main,'export-title.js'),
    printOptions:script(main,'print-options.js'),
    menuLabels:script(main,'menu-labels.js'),
    contextMenu:script(main,'context-menu.js'),
    appMenu:script(main,'app-menu.js')
  }
}
