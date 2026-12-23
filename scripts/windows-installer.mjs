import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {existsSync, readFileSync, writeFileSync, readdirSync, statSync} from 'node:fs'

// Keep the Tauri wizard, upgrade logic and uninstaller. Only patch the extension points we need.
const version = JSON.parse(readFileSync('node_modules/@tauri-apps/cli/package.json')).version
assert.equal(version, '2.13.1', 'Review NSIS template changes before updating the CLI')
const cache = 'src-tauri/target/nsis-' + version + '.nsi'
const bytes = existsSync(cache) ? readFileSync(cache) : execFileSync('curl', [
  '-fsSL', '--retry', '2', 'https://raw.githubusercontent.com/tauri-apps/tauri/tauri-cli-v' +
    version + '/crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi'
])
assert.equal(createHash('sha256').update(bytes).digest('hex'), 'e313b8af98f5359f0008aeff78138e3b29e905537d79a30f4c709eaccecf4c10')
if (!existsSync(cache)) writeFileSync(cache, bytes)
let template = bytes.toString()
function replace(before, after) {
  assert.equal(template.split(before).length, 2, before)
  template = template.replace(before, () => after)
}
replace('!define MULTIUSER_MUI','!define MULTIUSER_INSTALLMODE_DEFAULT_CURRENTUSER\n  !define MULTIUSER_MUI')
const assets = 'src-tauri/target/win-assets'
const bytesMcp = readdirSync(assets,{recursive:true}).reduce((total,name) => {
  const file = statSync(assets+'/'+name)
  return total + (file.isFile() ? file.size : 0)
},0)
assert(bytesMcp > 0, 'Package the MCP resources before generating the installer')
replace('  !define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive\n  !insertmacro MULTIUSER_PAGE_INSTALLMODE',
  '  Page custom ScopePage ScopeLeave')
replace('Page custom PageReinstall PageLeaveReinstall',
  '!define MCP_MB '+Math.ceil(bytesMcp/1048576)+'\n!include "${TAURIDIR}/windows/options.nsh"\nPage custom MaintenancePage PageLeaveReinstall\nPage custom OptionsPage OptionsLeave')
replace('!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive\n!insertmacro MUI_PAGE_DIRECTORY',
  'Page custom LocationPage LocationLeave')
replace('File /a "/oname={{this.[1]}}" "{{no-escape @key}}"',
  '!insertmacro InstallResource "{{this.[1]}}" "{{no-escape @key}}"')
replace('Section Install\n', 'Section Install\n  Call GetPreviousInstallLocation\n  Call LoadOptions\n')
replace('Function .onInstSuccess\n','Function .onInstSuccess\n  Call OpenDefaults\n')
replace('Function SetMultiUserInstallLocation\n', 'Function SetMultiUserInstallLocation\n  ${If} $MultiUser.InstallMode == "CurrentUser"\n    StrCpy $INSTDIR "$LOCALAPPDATA\\${PRODUCTNAME}"\n  ${EndIf}\n')
replace('  ; Delete the app directory and its content from disk', '  !insertmacro UnregisterOptions\n  ; Delete the app directory and its content from disk')
replace('  !insertmacro MULTIUSER_UNINIT', '  !insertmacro MULTIUSER_UNINIT\n    ReadRegStr $0 HKLM "${UNINSTKEY}" "InstallLocation"\n    ${If} $0 == \'$\\"$INSTDIR$\\"\'\n      Call un.MultiUser.InstallMode.AllUsers\n    ${Else}\n      Call un.MultiUser.InstallMode.CurrentUser\n    ${EndIf}')
if (process.platform === 'win32') {
  const options = readFileSync('src-tauri/windows/options.nsh','utf8')
  template = template.replace('!include "${TAURIDIR}/windows/options.nsh"', () =>
    options.replace(/\$\{TAURIDIR\}\/(windows|target)\//g, (_, dir) => '${TAURIDIR}\\' + dir + '\\'))
}
writeFileSync('src-tauri/target/windows-installer.nsi',template)
