import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'

// Only use a local, signed, matching release. Never unpack the Electron runtime.
export function copyDesktop(app, out, version) {
  const windows = process.platform === 'win32'
  const exe = join(app,'draw.io.exe')
  if (windows) {
    const installed = execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
      "$sig = Get-AuthenticodeSignature -LiteralPath $env:DRAWIO_EXE; " +
      "if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch '^CN=draw[.]io Ltd,') { exit 1 }; " +
      "(Get-Item -LiteralPath $env:DRAWIO_EXE).VersionInfo.ProductVersion"],
      {encoding:'utf8',env:{...process.env,PSModulePath:undefined,DRAWIO_EXE:exe}}).trim()
    assert.equal(installed,version+'.0','Fusion requires the matching draw.io desktop release')
  } else {
    execFileSync('/usr/bin/codesign',['--verify','--strict',
      '-R=identifier "com.jgraph.drawio.desktop" and anchor apple generic and certificate leaf[subject.OU] = "UZEUFB4N53"',app])
    const installed = execFileSync('/usr/libexec/PlistBuddy',['-c','Print CFBundleShortVersionString',
      join(app,'Contents/Info.plist')],{encoding:'utf8'}).trim()
    assert.equal(installed,version,'Fusion requires the matching draw.io desktop release')
  }
  const archive = readFileSync(join(app,windows ? 'resources' : 'Contents/Resources','app.asar'))
  // ASAR contains a length-prefixed JSON index. Offsets start after its padded header.
  const base = 8 + archive.readUInt32LE(4)
  const header = archive.subarray(16,16 + archive.readUInt32LE(12))
  if (windows) {
    const value = createHash('sha256').update(header).digest('hex')
    const integrity = JSON.stringify([{file:'resources\\app.asar',alg:'SHA256',value}])
    assert(readFileSync(exe).includes(integrity),'Fusion archive integrity mismatch')
  }
  const index = JSON.parse(header.toString('utf8'))
  function read(entry,name) {
    assert(entry?.size >= 0 && !entry.unpacked && entry.integrity?.algorithm === 'SHA256',name)
    const start = base + Number(entry.offset)
    const bytes = archive.subarray(start,start + entry.size)
    assert.equal(bytes.length,entry.size,name)
    assert.equal(createHash('sha256').update(bytes).digest('hex'),entry.integrity.hash,name)
    return bytes
  }
  const main = index.files.src.files.main.files
  const web = index.files.drawio.files.src.files.main.files.webapp.files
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
  mkdirSync('src-tauri/gen',{recursive:true})
  writeFileSync('src-tauri/gen/editor-keys.txt',keys)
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
