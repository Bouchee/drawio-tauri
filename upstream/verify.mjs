import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'

// Only use a local, signed, matching release. Never unpack the Electron runtime.
export function verifiedArchive(app, version) {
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
  return {main,web,read}
}
