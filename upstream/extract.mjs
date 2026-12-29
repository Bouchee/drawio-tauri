import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {verifiedArchive} from './verify.mjs'

export function copyDesktop(app, out, version, gen) {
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
  if (gen) {
    mkdirSync(gen,{recursive:true})
    writeFileSync(join(gen,'editor-keys.txt'),keys)
  }
  return {
    mainProcess:script(main,'electron.js'),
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
