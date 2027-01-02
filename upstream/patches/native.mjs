import assert from 'node:assert/strict'
import {readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {section} from './helpers.mjs'
import {runInNewContext} from 'node:vm'

export function prepareNative(out, {mainProcess,windowBounds,desktop,companyStorage}, genDir = 'src-tauri/gen') {
  // The native close alert belongs to the signed main process, not to the
  // renderer's localized File > Close action. Extract data only, never run IPC.
  const close = section(mainProcess,'let saveBtn = 0, cancelBtn, discardBtn, buttons;', 'if (response === saveBtn)')
  assert.match(close,/defaultId: saveBtn,\s*cancelId: cancelBtn/)
  // Rust selects the target at compile time, including Windows builds made on a Mac.
  for (const [target,platform] of [
    ['mac', section(close,'if (isMac)','else')],
    ['windows', section(close,'else','let response =')]
  ]) {
    const [,save,second,third] = platform.match(/buttons = \['([^']+)', '([^']+)', '([^']+)'\]/)
    const discard = Number(platform.match(/discardBtn = (\d);/)[1])
    const cancel = Number(platform.match(/cancelBtn = (\d);/)[1])
    assert.deepEqual([discard,cancel].sort(),[1,2])
    assert.equal(new Set([save,second,third]).size,3)
    writeFileSync(out+'/close-'+target+'.json', JSON.stringify({
      title:close.match(/title: '([^']+)'/)[1], message:close.match(/message: '([^']+)'/)[1],
      buttons:[save,second,third], discard
    }))
  }

  const storage = section(companyStorage,'export const RECORD_KEY =','// The answer to the preload')
  assert.match(storage,/export function applyCompanyConfiguration\(/)
  const company = readFileSync('bridge/company.js','utf8')
  assert(company.includes('/* company-storage.js */'))
  writeFileSync(out+'/company.js',company.replace('/* company-storage.js */',() => storage.replace(/^export /gm,'')).trimEnd())

  // Extract numeric window defaults from the signed app without executing its main process.
  const dimensions = {}
  for (const key of ['DEFAULT_WIDTH','DEFAULT_HEIGHT','MIN_SIZE','TITLE_BAR_HEIGHT','VISIBLE_WIDTH','VISIBLE_HEIGHT']) {
    const values = [...windowBounds.matchAll(new RegExp('^const '+key+' = (\\d+);$','gm'))]
    assert.equal(values.length,1,'Review window-bounds.js '+key)
    dimensions[key] = Number(values[0][1])
  }
  const fallbackMatches = [...mainProcess.matchAll(/store\.get\('lastWinSize'\)\) \|\| '(\d+),(\d+),(-?\d+),(-?\d+),false,false';/g)]
  assert.equal(fallbackMatches.length,1,'Review the desktop window defaults')
  const [fallback] = fallbackMatches
  assert.deepEqual(fallback.slice(1,3).map(Number),[dimensions.DEFAULT_WIDTH,dimensions.DEFAULT_HEIGHT])
  const newWindows = [...desktop.matchAll(/electron\.sendMessage\('newfile', \{width: (\d+)\}\)/g)]
  assert.equal(newWindows.length,1,'Review the new diagram window width')
  const [newWindow] = newWindows
  dimensions.NEW_WIDTH = Number(newWindow[1])
  const defaults = Object.entries({...dimensions,DEFAULT_X:Number(fallback[3]),DEFAULT_Y:Number(fallback[4])}).map(([key,value]) => {
    const position = key === 'DEFAULT_X' || key === 'DEFAULT_Y'
    assert(Number.isInteger(value) && Math.abs(value) <= 0x7fffffff && (position || value > 0),key)
    return 'const '+key+': '+(position ? 'i32' : 'u32')+' = '+value+';\n'
  })
  writeFileSync(join(genDir,'window-bounds.rs'),defaults.join(''))

  // Compare native placement with the signed, standalone geometry functions in logical pixels.
  const {parseLastWinSize,placeWindowOnDisplays} = runInNewContext(
    windowBounds.replace(/^export /gm,'')+'\n;({parseLastWinSize,placeWindowOnDisplays})')
  const primary = {x:0,y:30,width:1920,height:1180}
  const left = {x:-1280,y:30,width:1280,height:700}
  const rect = ({x,y,width,height}) => [x,y,width,height]
  const cases = [[primary,left],[primary]].flatMap(areas =>
    [[-2100,10,920,644],[-2101,10,920,644],[-1100,9,920,644],[-800,50,240,300],
      [20,50,480,720],[2500,0,3000,1800]].map(([x,y,w,h]) => {
      const saved = parseLastWinSize([w,h,x,y,false,false].join(','))
      return [areas.map(rect),[x,y,w,h],rect(placeWindowOnDisplays(saved,areas,primary))]
    }))
  writeFileSync(join(genDir,'window-placement.json'),JSON.stringify(cases))
  return newWindow[0]
}
