import {spawnSync} from 'node:child_process'

// Check both hosts and the paired MCP clients even when one fails. No NSIS staging files are required.
for (const [host,...features] of [['src-native'],['src-tauri'],['mcp/native'],['mcp/native','--features','native-editor']]) {
  const env = {...process.env}
  if (host === 'src-tauri') env.TAURI_CONFIG = JSON.stringify({bundle:{resources:[]}})
  console.log('Checking Windows x64 binaries and tests for',host,...features)
  const result = spawnSync('cargo', ['check','--locked','--all-targets','--target','x86_64-pc-windows-gnu',
    '--manifest-path',host+'/Cargo.toml',...features], {env,stdio:'inherit'})
  if (result.status !== 0) {
    console.error('Windows check failed for',host,result.error?.message || result.signal || result.status)
    process.exitCode = 1
  }
}
