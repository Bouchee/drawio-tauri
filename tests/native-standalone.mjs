// Build from explicit inputs so a reference back to the Tauri host fails here.
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {cpSync, existsSync, lstatSync, mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename, join} from 'node:path'

const cwd = mkdtempSync(join(tmpdir(),'drawio-standalone-'))
const env = {...process.env, CARGO_TARGET_DIR:join(cwd,'target')}
const options = {cwd, env, stdio:'inherit'}
function isolated() {
  for (const old of ['src-tauri','src-native','src-core','mcp/native']) {
    assert(!existsSync(join(cwd,old)), 'Unexpected '+old+' directory')
  }
}
try {
  for (const path of ['Cargo.toml','Cargo.lock','src','examples','mcp','bridge','upstream','drawio','tests/assets.mjs',
    'node_modules/@cantoo/pdf-lib/dist/pdf-lib.min.js','node_modules/@cantoo/pdf-lib/LICENSE.md']) {
    cpSync(path,join(cwd,path),{recursive:true,
      filter:entry=>!['.git','target'].includes(basename(entry)) && !lstatSync(entry).isSymbolicLink()})
  }
  isolated()
  // Cargo silently drops auto-discovered targets when their entry files move.
  const {packages} = JSON.parse(execFileSync('cargo',['metadata','--locked','--no-deps','--format-version','1'],{cwd,env}))
  assert.equal(packages.length,1)
  const {targets,default_run} = packages[0]
  assert.equal(default_run,'drawio-native')
  const names = kind => targets.filter(t=>t.kind.includes(kind)).map(t=>t.name).sort()
  assert.deepEqual(names('bin'),['drawio-mcp','drawio-native'])
  assert.deepEqual(names('lib'),['drawio_native'])
  assert.deepEqual(names('example'),['bundle','check'])
  execFileSync(process.execPath,['upstream/prepare.mjs'],options)
  isolated()
  const smoke = spawnSync(process.execPath,['upstream/prepare.mjs','--smoke'],{cwd,env,encoding:'utf8'})
  assert.equal(smoke.status,1)
  assert.match(smoke.stderr,/requires src-tauri\/Cargo.toml/)
  isolated()
  execFileSync(process.execPath,['tests/assets.mjs','dist'],options)
  execFileSync('cargo',['check','--locked','--all-targets'],options)
  isolated()
  console.log('PASS independent assets, native editor and paired MCP client')
} finally {
  rmSync(cwd,{recursive:true,force:true,maxRetries:5})
}
