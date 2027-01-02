import {checkPalettes,exercise} from './palettes.mjs'
import {checkLibraries,testLibrary} from './library.mjs'
import {testSync} from './sync.mjs'
import {testExports} from './export.mjs'
import {testMenu} from './menu.mjs'
import {readdirSync,mkdtempSync,writeFileSync,readFileSync,appendFileSync,rmSync} from 'node:fs'
import {spawn,spawnSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
const dir = mkdtempSync(resolve('src-tauri/target/tauri-test-'))
delete process.env.DRAWIO_CONFIG
delete process.env.DRAWIO_CONFIG_FILE
process.env.DRAWIO_TEST_DIR = dir
process.env.DRAWIO_SMOKE_TEST = '1'
try {
  const file = dir+'/回读.drawio'
  writeFileSync(file,'<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>')
  const web = resolve('src-tauri/target/smoke-web')
  // Explicit smoke stub boundary: replace only print preview, file/close dialogs, and IPC hooks.
  const replaceOnce = (text, target, replacement, label) => {
    const index = text.indexOf(target)
    assert(index >= 0, 'Missing smoke hook target: '+label)
    assert.equal(text.indexOf(target, index + 1), -1, 'Ambiguous smoke hook target: '+label)
    return text.slice(0, index) + replacement + text.slice(index + target.length)
  }
  const exports = web+'/export.js'
  let exportSource = readFileSync(exports,'utf8')
  const printCall = "await invoke('print_preview')"
  const macPrint = "return invoke('print_preview', bytes, {headers:{paper:JSON.stringify([pageSize, landscape])}})"
  exportSource = replaceOnce(exportSource, macPrint,
    'window.printPages = (await PDFLib.PDFDocument.load(bytes)).getPageCount()', 'mac print_preview')
  exportSource = replaceOnce(exportSource, printCall,
    'window.printRequested = {pageSize, landscape}', 'windows print_preview')
  writeFileSync(exports, exportSource + '\nwindow.smokeHooks = {...window.smokeHooks, print:true}\n')
  const bridge = web+'/desktop.js'
  let bridgeSource = readFileSync(bridge,'utf8')
  bridgeSource = replaceOnce(bridgeSource, 'dlg.init()',
    "dlg.init(); dlg.container.querySelector('.gePrimaryBtn').click()", 'draft confirm button')
  bridgeSource = replaceOnce(bridgeSource, 'const rawInvoke = window.__TAURI__.core.invoke',
    `window.smokeHooks = {...window.smokeHooks, invoke:true, draftConfirm:true}
    const rawInvoke = (cmd,data,options) => {
      if (cmd === 'write_document' && window.testBeforeWrite)
        return window.testBeforeWrite().then(()=>window.__TAURI__.core.invoke(cmd,data,options))
      if (cmd === 'recent_files') window.recentReads = (window.recentReads || 0) + 1
      if (cmd === 'pick' && window.testSave && data.purpose === 'save') return window.testSave()
      if (cmd === 'pick' && window.testOpen && data.purpose === 'open') return window.testOpen()
      if (cmd === 'close_choice') return window.testChoice
      if (cmd === 'snapshot' && data.data === null && window.failClear) return Promise.reject(Error('clear failed'))
      const pending = window.__TAURI__.core.invoke(cmd,data,options)
      if (cmd === 'snapshot' && data.data === null) window.testDuringClear?.()
      return pending
    }`, 'rawInvoke')
  writeFileSync(bridge, bridgeSource)
  appendFileSync(web+'/desktop.js', '\n;('+test.toString()+')('+testExports.toString()+','+testMenu.toString()+','+testSync.toString()+','+testLibrary.toString()+','+exercise.toString()+')')
  const env = {...process.env, TAURI_CONFIG:JSON.stringify({identifier:'io.github.bouchee.drawio.smoke',build:{frontendDist:'target/smoke-web'}})}
  const build = spawnSync('cargo',['build','--profile','smoke','--manifest-path','src-tauri/Cargo.toml'],{env,stdio:'inherit'})
  assert.equal(build.status,0)
  // Keep both WebViews and desktop preferences isolated from the installed app.
  process.env.CFFIXED_USER_HOME = dir
  process.env.HOME = dir
  process.env.WEBVIEW2_USER_DATA_FOLDER = resolve(dir,'webview')
  const binary='src-tauri/target/smoke/drawio-tauri'+(process.platform==='win32'?'.exe':'')
  function checkRun(args,pattern,home=dir,timeout=45000) {
    const result=spawnSync(binary,args,{encoding:'utf8',timeout,env:{...process.env,HOME:home,CFFIXED_USER_HOME:home,
      WEBVIEW2_USER_DATA_FOLDER:resolve(home,'webview')}})
    console.log(result.stderr)
    assert.equal(result.status,0)
    if (pattern) assert.match(result.stderr,pattern)
    return result.stderr
  }
  const recent=dir+'/recent-save.drawio'
  writeFileSync(recent,readFileSync(file))
  checkRun([recent],/PASS recent save/)
  assert.match(readFileSync(recent,'utf8'),/recent edit/)
  const saveClose=dir+'/save-close.drawio'
  writeFileSync(saveClose,readFileSync(file))
  assert.match(checkRun([saveClose],/PASS close save lifecycle/),/PASS quit cancellation preserves edits/)
  assert.match(readFileSync(saveClose,'utf8'),/final edit/)
  const denied=dir+'/startup-denied.drawio'
  writeFileSync(denied,readFileSync(file))
  checkRun([denied],/PASS startup retry/)
  assert.deepEqual(readFileSync(denied),readFileSync(file))
  const duringClose=dir+'/during-close.drawio'
  writeFileSync(duringClose,readFileSync(file))
  checkRun([duringClose],/PASS edit during close/)
  assert.deepEqual(readFileSync(duringClose),readFileSync(file))
  const discard=dir+'/放弃.drawio'
  const original=readFileSync(file)
  writeFileSync(discard,original)
  const closed=spawnSync(binary,[discard],{encoding:'utf8',timeout:25000})
  console.log(closed.stderr)
  assert.equal(closed.status,0)
  assert.match(closed.stderr,/PASS close resumes autosave/)
  assert.match(closed.stderr,/PASS delayed discard/)
  assert.match(closed.stderr,/PASS live guard close choice/)
  assert.match(closed.stderr,/PASS discard without save/)
  assert.deepEqual(readFileSync(discard),original)
  const closeOnly = process.argv.includes('--close-only')
  if (!closeOnly) {
    checkPalettes(dir,original,checkRun)
    checkLibraries(dir,checkRun)
    const policy = dir+'/policy.drawio'
    writeFileSync(policy,readFileSync(file))
    process.env.DRAWIO_CONFIG_FILE = dir+'/policy.json'
    writeFileSync(process.env.DRAWIO_CONFIG_FILE,'\uFEFF'+JSON.stringify({enforced:{enableStoreBkp:true,enableSpellCheck:false,defaultGridSize:17}}))
    process.env.DRAWIO_CONFIG = '\uFEFF'+JSON.stringify({defaults:{enableSpellCheck:true}})
    checkRun([policy],/PASS desktop policy/,mkdtempSync(resolve(dir,'policy-')))
    delete process.env.DRAWIO_CONFIG
    delete process.env.DRAWIO_CONFIG_FILE
    // WebKit can exit before persisting the removal of zoomWheel:false.
    const configHome = mkdtempSync(resolve(dir,'config-'))
    for (const step of ['write','read','preferences','restart']) {
      const path = dir+'/config-'+step+'.drawio'
      writeFileSync(path,readFileSync(file))
      checkRun([path],new RegExp('PASS config '+step), ['write','read'].includes(step) ? configHome : dir)
    }
    const copySource = dir+'/copy-source.drawio'
    writeFileSync(copySource,readFileSync(file))
    checkRun([copySource],/PASS independent copy/)
    assert.deepEqual(readFileSync(copySource),readFileSync(file))
    const launch = dir+'/启动布局.drawio'
    const input = readFileSync(file,'utf8').replace('</root>',
      '<mxCell id="a" vertex="1" parent="1"><mxGeometry width="80" height="40" as="geometry"/></mxCell>'+
      '<mxCell id="b" vertex="1" parent="1"><mxGeometry width="80" height="40" as="geometry"/></mxCell>'+
      '<mxCell id="edge" edge="1" source="a" target="b" parent="1"/></root>')
    writeFileSync(launch,input)
    checkRun(['--normalize','--layout','verticalFlow',launch],/PASS launch transform/)
    const saved = readFileSync(launch,'utf8')
    // A launch layout is an ordinary edit and follows the editor's autosave preference.
    if (saved !== input) {
      assert.equal(readFileSync(dir+'/.$启动布局.drawio.bkp','utf8'),input)
      const rows = [...saved.matchAll(/<mxGeometry\b[^>]*\by="([^"]+)"/g)]
      assert.equal(rows.length,2)
      assert.notEqual(rows[0][1],rows[1][1])
      console.log('PASS launch autosave and original backup')
    }

    const sync=dir+'/同步.drawio'
    writeFileSync(sync,readFileSync(file))
    assert.match(checkRun([sync],/PASS sync/),/PASS recent reopen/)
    const pdf=dir+'/编辑.drawio.pdf'
    const xml=dir+'/编辑.drawio'
    writeFileSync(xml,readFileSync(file,'utf8').replace('</root>','<mxCell id="2" value="PDF test" vertex="1" parent="1"><mxGeometry x="50" y="50" width="90" height="40" as="geometry"/></mxCell></root>'))
    checkRun(['-xe','--crop','-s','1.75','-b','17','-o',pdf,xml])
    const beforePdf=readFileSync(pdf)
    checkRun([pdf],/PASS PDF save/)
    assert.deepEqual(readFileSync(dir+'/.$编辑.drawio.pdf.bkp'),beforePdf)
    assert.equal(readFileSync(pdf).subarray(0,5).toString(),'%PDF-')
    const savedXml=dir+'/saved.xml'
    checkRun(['-x','-u','-o',savedXml,pdf])
    const attributes=readFileSync(savedXml,'utf8')
    for(const attr of ['pdfCrop="true"','pdfPercent="175"','pdfBorder="17"','saved in place']) assert(attributes.includes(attr),attr)
    assert.match(checkRun([pdf],/PASS PDF reopened/),/PASS PDF autosave/)
    checkRun([pdf],/PASS automatic change reopened/)
    const exportFile=dir+'/导出.drawio'
    writeFileSync(exportFile,readFileSync(file))
    assert.match(checkRun([exportFile],/PASS two-page/,dir,100000),/PASS PNG/)

    for (const stage of ['blank','written','first-save','reopened']) {
      const run = spawnSync(binary,stage==='blank'?[]:[file],{encoding:'utf8',timeout:15000})
      console.log(run.stderr)
      assert.equal(run.status,0)
      if (stage==='written') {
        assert.match(run.stderr,/closing with save/)
        assert.match(readFileSync(file,'utf8'),/Tauri 中文/)
        console.log('PASS written')
      } else assert.match(run.stderr,new RegExp('PASS '+stage))
      assert.match(readFileSync(file,'utf8'),/mxfile|mxGraphModel/)
    }
    const before = readFileSync(dir+'/.$回读.drawio.bkp')
    assert.match(readFileSync(dir+'/.$回读.drawio.bkp','utf8'), /mxfile|mxGraphModel/)
    writeFileSync(file,'<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>'+[2,3,4].map(id=>'<mxCell id="'+id+'" vertex="1" parent="1" value="Tauri 中文"><mxGeometry width="80" height="20" as="geometry"/></mxCell>').join('')+'</root></mxGraphModel>')
    const child = spawn(binary,[file],{timeout:15000})
    let log = ''
    child.stderr.on('data', chunk => {
      log += chunk
      if (chunk.toString().includes('WATCH ready')) writeFileSync(file,'external')
    })
    assert.equal(await new Promise(resolve=>child.on('exit',resolve)),0,log)
    assert.match(log,/PASS external/)
    assert.equal(readFileSync(file,'utf8'),'external')
    assert.deepEqual(readFileSync(dir+'/.$回读.drawio.bkp'),before)
    console.log('PASS external')

    const source = dir+'/恢复测试.drawio'
    const initial = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>'
    writeFileSync(source,initial)
    const crash=spawn(binary,[source],{timeout:40000})
    let trace=''
    crash.stderr.on('data', chunk=>{trace+=chunk;process.stderr.write(chunk)})
    const exited=new Promise(resolve=>crash.on('exit',(_,signal)=>resolve(signal)))
    const drafts=dir+'/drafts'
    const named=()=>readdirSync(dir).filter(n=>n.startsWith('.$恢复测试.drawio') && n.endsWith('.dtmp'))
    for(let i=0;i<300;i++) {
      if (crash.exitCode!=null || crash.signalCode) break
      try { if(readdirSync(drafts).filter(n=>n.endsWith('.json')).length===1 && named().length===1) break }
      catch(error) { if(error.code!=='ENOENT') throw error }
      await new Promise(resolve=>setTimeout(resolve,100))
    }
    assert(crash.kill('SIGKILL'),trace)
    assert.equal(await exited,'SIGKILL',trace)
    assert.match(trace,/PASS menu copy/)
    assert.match(trace,/PASS menu paste/)
    assert.equal(readdirSync(drafts).length,1)
    assert.equal(named().length,1)
    const existing = readFileSync(dir+'/'+named()[0],'utf8')
    const untitled = JSON.parse(readFileSync(drafts+'/'+readdirSync(drafts)[0],'utf8')).xml
    assert.match(existing,/^\s*<mxfile\b/)
    assert.equal(existing.match(/<mxGraphModel\b/g)?.length,2)
    assert.doesNotMatch(untitled,/<mxGraphModel\b/)
    const recovered=spawnSync(binary,[source],{encoding:'utf8',timeout:40000})
    console.log(recovered.stderr)
    assert.equal(recovered.status,0)
    for(const name of ['existing','untitled']) assert.match(recovered.stderr,new RegExp('PASS recovery '+name+' two pages'))
    assert.match(recovered.stderr,/PASS close diagram keeps window/)
    assert.deepEqual(readdirSync(drafts),[])
    assert.deepEqual(named(),[])
    assert.equal(readFileSync(source,'utf8'),initial)
  }
} finally {rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200})}

function test(testExports,testMenu,testSync,testLibrary,exercise) {
  if (!window.smokeHooks?.print || !window.smokeHooks?.invoke || !window.smokeHooks?.draftConfirm) {
    throw Error('Missing smoke hooks: '+JSON.stringify(window.smokeHooks))
  }
  window.checkLiveBusy = stage => {
    const {revision} = window.desktopLive('get_active_document',{})
    const response = window.desktopLive('insert_cells',{
      revision,cells:[{x:0,y:0,label:'unexpected write'}]
    },Date.now()+3000)
    if (!revision || response.error !== 'Editor busy or read-only') throw Error('live write guard: '+stage+' '+JSON.stringify(response))
    return window.__TAURI__.core.invoke('report',{message:'PASS live guard '+stage})
  }
  const loads=[]
  const install=window.installDesktopFiles
  window.installDesktopFiles=()=>{
    install()
    const loaded=App.prototype.fileLoaded
    App.prototype.fileLoaded=function(file,...rest) {
      if (file) loads.push(file.fileHandle?.name || 'blank')
      return loaded.call(this,file,...rest)
    }
  }
  const ready=window.desktopReady
  window.desktopReady=ui=>{
    // A real focus after the initial read refreshes history independently of fileLoaded.
    let focuses = 0
    window.addEventListener('focus',()=>{ if (window.recentReads) focuses++ })
    const startupReads = () => (window.recentReads || 0) - focuses
    ready(ui)
    if(window.desktopCli) return
    const invoke=window.__TAURI__.core.invoke
    const load=ui.loadFileSystemEntry.bind(ui)
    let denied=false
    ui.loadFileSystemEntry=(source,...args)=>{
      if (source.name==='save-close.drawio') {
        // App.loadFileSystemEntry returns before its FileReader completes.
        setTimeout(()=>load(source,...args),75)
        return
      }
      if (source.name==='startup-denied.drawio') {
        source.getFile=async()=>{throw Error('read denied')}
        ui.handleError=e=>{denied=e.message==='read denied'}
      }
      return load(source,...args)
    }
    setTimeout(async()=>{
      const f=ui.getCurrentFile()
      if (f?.fileHandle?.name === 'recent-save.drawio') {
        const reads=startupReads()
        const initialFocuses=focuses
        const beforeFocus=window.recentReads
        window.dispatchEvent(new Event('focus'))
        if (window.recentReads!==beforeFocus+1) throw Error('focus must refresh history once')
        const backup=ui.actions.get('autoBkp')
        localStorage.setItem('desktop.backup','0')
        const disabled=!backup.isSelected()
        backup.funct()
        const enabled=backup.isSelected() && window.desktopSetting('desktop.backup')
        localStorage.removeItem('desktop.backup')
        const graph=ui.editor.graph
        graph.insertVertex(graph.getDefaultParent(),null,'recent edit',0,0,80,40)
        const target=await invoke('open_recent',{path:f.fileHandle.path})
        await invoke('clear_recent')
        window.testSave=()=>target
        window.testBeforeWrite=async()=>{ if ((await invoke('recent_files')).length) throw Error('registered before save') }
        let browserWrites=0
        const set=ui.setDatabaseItem.bind(ui)
        ui.setDatabaseItem=(key,...args)=>{
          if (key.startsWith('.draft_')) browserWrites++
          return set(key,...args)
        }
        const saved=await ui.saveFile(true)
        const paths=await invoke('recent_files')
        await invoke('report',{message:'recent test '+JSON.stringify({reads,initialFocuses,disabled,enabled,browserWrites,saved,paths})})
        if (reads===1 && disabled && enabled && !browserWrites && saved && paths[0]===target.path)
          await invoke('report',{message:'PASS recent save'})
        return invoke('close_editor')
      }
      if (denied) {
        if (startupReads()!==1) throw Error('startup history '+window.recentReads+' focus '+focuses)
        if (loads.join()!=='blank' || !f || f.fileHandle || !ui.editor.graph.isEnabled()) throw Error('startup fallback '+loads)
        ui.openLocalFile(ui.emptyDiagramXml,'retry.drawio',true)
        if (ui.getCurrentFile()?.getTitle()!=='retry.drawio') throw Error('retry after failed startup')
        await invoke('report',{message:'PASS startup retry'})
        return invoke('close_editor')
      }
      try {
        const stage = /^palette-([a-z]+)\.drawio$/.exec(f?.fileHandle?.name)?.[1]
        if (stage) {
          await exercise(ui,stage)
          await invoke('report',{message:'PASS palette '+stage})
          return window.desktopClose(false,async ()=>'discard')
        }
        if (await testLibrary(ui,invoke)) return
      }
      catch(e) {
        await invoke('report',{message:'FAIL '+String(e)+' '+e.stack})
        return invoke('close_editor')
      }

      await invoke('report',{message:'stage '+window.__TAURI__.webviewWindow.getCurrentWebviewWindow().label+' '+f?.getTitle()})
      const graph=ui.editor.graph
      const parent=graph.getDefaultParent()
      async function closeFile(choice, beforeClick) {
        window.testChoice=choice
        const pending = ui.actions.get('close').funct()
        if (mxClient.IS_WIN) {
          for (let i=0; i<100 && !ui.dialog; i++) await new Promise(r=>setTimeout(r,20))
          const key = choice === 'discard' ? 'discardChanges' : 'cancel'
          const button = [...document.querySelectorAll('.geDialog button')].find(b=>b.textContent===mxResources.get(key))
          if (!button) throw Error('missing close option '+key)
          await beforeClick?.()
          button.click()
        }
        await pending
      }
      if (f?.fileHandle?.name === 'copy-source.drawio') {
        ui.editor.autosave=false
        graph.insertVertex(parent,null,'copy fixture',20,20,100,40)
        await ui.actions.get('makeCopy').funct()
        if (ui.getCurrentFile() !== f || !f.isModified()) throw Error('copy changed source')
        window.testChoice='discard'
        return window.desktopClose()
      }
      if (!f?.fileHandle && f?.getTitle()?.includes('copy-source') && f.isModified() &&
          graph.getChildVertices(parent).some(cell=>cell.value==='copy fixture')) {
        await invoke('report',{message:'PASS independent copy'})
        window.testChoice='discard'
        return window.desktopClose()
      }
      if (f?.fileHandle?.name === 'policy.drawio') {
        if (JSON.parse(localStorage.getItem('.configuration'))?.defaultGridSize !== 17 || mxGraph.prototype.gridSize !== 17) throw Error('Missing editor policy')
        localStorage.setItem('desktop.backup','0')
        const backup = ui.actions.get('autoBkp')
        const spell = ui.actions.get('spellCheck')
        if (!backup.isEnabled() && backup.isSelected() && spell.isEnabled() && spell.isSelected()) {
          await invoke('report',{message:'PASS desktop policy'})
        }
        return invoke('close_editor')
      }
      if (f?.fileHandle?.name === 'config-preferences.drawio') {
        ui.alert = () => {}
        EditorUi.setStoredLayoutSettings('p1-layout',{spacing:137})
        ui.setSimpleLibraryOn('aws4',true)
        for (const format of ['png','jpeg','webp','svg']) {
          if (!ui.isExportPresetsEnabled(format)) throw Error('missing presets '+format)
          ui.setExportPresets(format,[{name:'test preset',values:{zoom:125,border:7}}])
        }
        if (ui.isExportPresetsEnabled('html')) throw Error('unexpected HTML presets')
        if (ui.editor.autosave !== false) throw Error('fresh desktop autosave')
        ui.actions.get('autosave').funct()
        ui.actions.get('autoBkp').funct()
        ui.actions.get('googleFonts').funct()
        ui.actions.get('drafts').funct()
        const dialog = document.querySelector('.geDialog')
        dialog.querySelector('input').value = '7'
        dialog.querySelector('.gePrimaryBtn').click()
        await new Promise(resolve=>setTimeout(resolve,350))
        ui.actions.get('plugins').funct()
        await new Promise(resolve=>setTimeout(resolve,350))
        const plugins = document.querySelector('.geDialog')
        await invoke('report',{message:'plugin buttons '+[...plugins.querySelectorAll('button')].map(b=>b.textContent)})
        const add = [...plugins.querySelectorAll('button')].find(b=>b.textContent.startsWith(mxResources.get('add')))
        add.click()
        await new Promise(resolve=>setTimeout(resolve,350))
        const select = [...document.querySelectorAll('.geDialog select')].find(el=>el.options.length===App.publicPlugin.length)
        select.value = 'anon'
        select.closest('.geDialog').querySelector('.gePrimaryBtn').click()
        await new Promise(resolve=>setTimeout(resolve,350))
        plugins.querySelector('.gePrimaryBtn').click()
        // Wait for the preference dialog to finish closing before terminating WebKit.
        for (let i=0; i<50 && document.querySelector('.geDialog'); i++) await new Promise(resolve=>setTimeout(resolve,50))
        await new Promise(resolve=>setTimeout(resolve,750))
        await invoke('report',{message:'settings '+JSON.stringify([mxSettings.getPlugins(),EditorUi.draftSaveDelay])})
        if (!EditorUi.enableDrafts && mxSettings.getPlugins().includes(App.pluginRegistry.anon) && EditorUi.draftSaveDelay === 7000)
          await invoke('report',{message:'PASS config preferences'})
        return invoke('close_editor')
      }
      if (f?.fileHandle?.name === 'config-restart.drawio') {
        if (EditorUi.getStoredLayoutSettings('p1-layout')?.spacing !== 137) throw Error('layout options lost on restart')
        EditorUi.setStoredLayoutSettings('p1-layout',null)
        if (EditorUi.getStoredLayoutSettings('p1-layout') != null) throw Error('layout options not cleared')
        await invoke('report',{message:'PASS desktop layout preference restart and clear'})
        if (!ui.isSimpleLibraryOn('aws4')) throw Error('Fusion library selection lost on restart')
        ui.setSimpleLibraryOn('aws4',false)
        for (const format of ['png','jpeg','webp','svg']) {
          const [preset] = ui.getExportPresets(format)
          if (preset?.name !== 'test preset' || preset.values.zoom !== 125 || preset.values.border !== 7) throw Error('lost preset '+format)
          ui.setExportPresets(format,[])
        }
        await invoke('report',{message:'PASS export presets restart'})
        await invoke('report',{message:'restored '+JSON.stringify([ui.editor.autosave,mxSettings.getPlugins(),Object.keys(App.pluginsLoaded)])})
        if (ui.editor.autosave !== true) throw Error('autosave preference lost')
        ui.actions.get('autosave').funct()
        // WebKit loads enabled plugin scripts asynchronously after desktopReady.
        const deadline = Date.now() + 8000
        while (!ui.actions.get('anonymizeCurrentPage') && Date.now() < deadline) await new Promise(resolve=>setTimeout(resolve,200))
        const values = [!!ui.actions.get('anonymizeCurrentPage'),EditorUi.draftSaveDelay,
          ui.actions.get('autoBkp').isSelected(),urlParams.isGoogleFontsEnabled]
        await invoke('report',{message:'restart '+JSON.stringify(values)})
        if (JSON.stringify(values) === JSON.stringify([true,7000,false,'1']))
          await invoke('report',{message:'PASS config restart'})
        mxSettings.setPlugins([])
        mxSettings.setDraftSaveDelay(5)
        mxSettings.save()
        localStorage.removeItem('desktop.googleFonts')
        localStorage.removeItem('desktop.backup')
        await new Promise(resolve=>setTimeout(resolve,750))
        return invoke('close_editor')
      }
      if (f?.fileHandle?.name === 'config-write.drawio') {
        ui.actions.get('properties').funct()
        await new Promise(resolve=>setTimeout(resolve,300))
        const path = f.fileHandle.path
        if (!/[\\/]config-write\.drawio$/.test(path) ||
            ![...document.querySelectorAll('.geDialog input')].some(el=>el.disabled && el.value===path)) {
          await invoke('report',{message:'FAIL document path'})
          return invoke('close_editor')
        }
        await invoke('report',{message:'PASS document path'})
        const closeDialog = async () => {
          ui.hideDialog()
          for (let i=0; i<100 && document.querySelector('.geDialog'); i++) await new Promise(resolve=>setTimeout(resolve,20))
          if (document.querySelector('.geDialog')) throw Error('dialog did not close')
        }
        await closeDialog()
        ui.actions.get('simpleSettings').funct()
        const visible = document.querySelector('.geDialog').innerText.includes(mxResources.get('configuration'))
        await closeDialog()
        ui.actions.get('configuration').funct()
        const controls = [...document.querySelectorAll('.geDialog div')].find(el=>el.configControls).configControls
        controls.jsonTab.click()
        controls.textarea.value = '{"defaultEdgeLength":137,"zoomWheel":false}'
        controls.textarea.dispatchEvent(new Event('input'))
        ui.alert = () => {}
        controls.apply.click()
        await new Promise(resolve=>setTimeout(resolve,800))
        if (visible && JSON.parse(localStorage.getItem(Editor.configurationKey))?.defaultEdgeLength === 137)
          await invoke('report',{message:'PASS config write'})
        return invoke('close_editor')
      }
      if (f?.fileHandle?.name === 'config-read.drawio') {
        await invoke("report",{message:JSON.stringify({stored:localStorage.getItem(Editor.configurationKey),edge:graph.defaultEdgeLength,prototype:Graph.prototype.defaultEdgeLength})})
        if (graph.defaultEdgeLength === 137 && Graph.zoomWheel === false) await invoke('report',{message:'PASS config read'})
        localStorage.removeItem(Editor.configurationKey)
        return invoke('close_editor')
      }
      if(f?.fileHandle?.name==='启动布局.drawio'){
        const cell = id => graph.model.getCell(id)
        if(cell('edge')?.geometry && cell('a').geometry.y !== cell('b').geometry.y) {
          await invoke('report',{message:'PASS launch transform'})
        }
        await invoke('snapshot',{data:null})
        await invoke('close_editor')
        return
      }
      if(f?.fileHandle?.name==='同步.drawio'){
        ui.editor.autosave=false
        try { await testSync(ui,invoke) }
        catch(e) { await invoke('report',{message:'FAIL '+String(e)+' '+e.stack}) }
        await invoke('snapshot',{data:null})
        await invoke('close_editor')
        return
      }
      if(f?.fileHandle?.name==='编辑.drawio.pdf'){
        const values = graph.getChildVertices(parent).map(c=>c.value)
        if(values.includes('autosaved edit')) {
          await invoke('report',{message:'PASS automatic change reopened'})
        } else if(values.includes('saved in place')) {
          await invoke('report',{message:'PASS PDF reopened'})
          // Keep the real preference untouched in this disposable test window.
          const storage = Storage.prototype
          const {getItem,setItem}=storage
          let pref=null
          storage.getItem=function(k){return k==='desktop.pdfAutosave'?pref:getItem.call(this,k)}
          storage.setItem=function(k,v){if(k==='desktop.pdfAutosave')pref=v;else setItem.call(this,k,v)}
          const action=ui.actions.get('autosave')
          const ordinary=ui.editor.autosave
          if(!action.isEnabled() || action.isSelected() || f.isAutosave()) throw Error('PDF autosave default')
          graph.insertVertex(parent,null,'autosaved edit',45,240,140,60)
          action.funct()
          if(!action.isSelected() || !f.isAutosave() || ui.editor.autosave!==ordinary) throw Error('PDF autosave enable')
          for(let i=0;i<150 && f.isModified();i++) await new Promise(resolve=>setTimeout(resolve,100))
          action.funct()
          if(action.isSelected() || f.isAutosave() || ui.editor.autosave!==ordinary) throw Error('PDF autosave disable')
          if(!f.isModified()) await invoke('report',{message:'PASS PDF autosave'})
          await invoke('snapshot',{data:null})
        } else {
          graph.insertVertex(parent,null,'saved in place',60,130,140,60)
          await new Promise(resolve=>ui.saveFile(false,resolve))
          if(!f.isModified() && ui.getCurrentFile()===f) await invoke('report',{message:'PASS PDF save'})
        }
        await invoke('close_editor')
        return
      }
      if (f?.fileHandle?.name === 'save-close.drawio') {
        if (loads.join()!==f.fileHandle.name) throw Error('unexpected startup loads '+loads)
        await invoke('report',{message:'PASS single startup load'})
        if (mxClient.IS_WIN) {
          for (const [code, expected] of [[48,'customZoom'],[188,'subscript']]) {
            const action=ui.actions.get(expected)
            const old=action.funct
            let calls=0
            action.funct=()=>calls++
            try {
              const event=new KeyboardEvent('keydown',{ctrlKey:true,keyCode:code,which:code})
              ui.keyHandler.resolveFunction(event)?.(event)
            } finally { action.funct=old }
            if (calls!==1) throw Error('Windows shortcut mismatch '+expected)
          }
          const probe = Object.create(graph)
          const wheel = (deltaY,timeStamp) => probe.isTrackpadWheelEvent({
            deltaMode:0, deltaX:0, deltaY, wheelDeltaX:0, wheelDeltaY:-120, timeStamp
          })
          probe.lastWheelTime = null
          if (!wheel(120,0) || !wheel(40,50) || wheel(40,500) || wheel(120,550))
            throw Error('Windows wheel gesture classification mismatch')
          await invoke('report',{message:'PASS Windows shortcuts and wheel gesture classification'})
        }
        ui.editor.autosave=false
        window.testChoice='save'
        const handle=f.fileHandle, write=handle.createWritable, fail=f.handleFileError, show=ui.showError
        let failures=0, clears=0
        graph.insertVertex(parent,null,'first edit',0,0,100,40)
        const close = window.desktopClose
        let requested
        window.testChoice='cancel'
        window.desktopClose = () => requested = close()
        try {
          await invoke('quit_editors')
          for (let i=0; i<100 && !requested; i++) await new Promise(resolve=>setTimeout(resolve,20))
          await requested
          if (!requested || !f.isModified() || ui.getCurrentFile()!==f) throw Error('quit bypassed save confirmation')
          await invoke('report',{message:'PASS quit cancellation preserves edits'})
        } finally {
          window.desktopClose = close
          window.testChoice='save'
        }
        handle.createWritable=async()=>{throw Error('write failed')}
        f.handleFileError=()=>{ui.spinner.stop(); failures++}
        await window.desktopClose(true)
        handle.createWritable=write
        f.handleFileError=fail
        if(failures!==1 || !f.isModified() || ui.getCurrentFile()!==f) throw Error('write failure lost file')
        const picker=window.showSaveFilePicker, title=f.getTitle(), descriptor=f.desc
        let released=0
        window.showSaveFilePicker=async()=>({
          getFile:async()=>({name:'failed-copy.drawio'}),
          createWritable:async()=>{throw Error('write failed')},
          release:()=>{released++}
        })
        f.handleFileError=()=>ui.spinner.stop()
        const saving=ui.saveFile(true)
        await window.checkLiveBusy('save as')
        const saved=await saving
        f.handleFileError=fail
        window.showSaveFilePicker=picker
        if(saved || released!==1 || f.fileHandle!==handle || f.desc!==descriptor || f.getTitle()!==title || !f.isModified())
          throw Error('failed Save As changed binding')
        await invoke('report',{message:'PASS save as rollback'})
        window.failClear=true
        ui.showError=()=>{clears++}
        await window.desktopClose(true)
        window.failClear=false
        ui.showError=show
        if(clears!==1 || f.isModified() || ui.getCurrentFile()!==f) throw Error('clear failure closed file')
        graph.insertVertex(parent,null,'final edit',0,60,100,40)
        await window.desktopClose(true)
        if(ui.getCurrentFile()===f || ui.getCurrentFile().fileHandle) throw Error('close returned early')
        await invoke('report',{message:'PASS close save lifecycle'})
        return invoke('close_editor')
      }
      if (f?.fileHandle?.name === 'during-close.drawio') {
        ui.editor.autosave=false
        window.testChoice='discard'
        for (const keepWindow of [true,false]) {
          const count=graph.getChildVertices(parent).length
          window.testDuringClear=()=>graph.insertVertex(parent,null,'late edit',40,40,140,70)
          await window.desktopClose(keepWindow)
          delete window.testDuringClear
          if (ui.getCurrentFile() !== f || !f.isModified() || graph.getChildVertices(parent).length !== count+1)
            throw Error('edit lost during close')
        }
        await invoke('report',{message:'PASS edit during close'})
        return window.desktopClose()
      }
      if(f?.fileHandle?.name==='放弃.drawio'){
        ui.editor.autosave=true
        graph.insertVertex(parent,null,'discard me',40,40,140,70)
        const error = ui.handleError, saveFile = ui.saveFile
        let failed = false
        ui.handleError = e => { failed = e.message.includes('clear failed') }
        window.testChoice='discard'
        window.failClear=true
        await window.desktopClose(true)
        window.failClear=false
        ui.handleError=error
        if (!failed || f.autosaveThread == null) throw Error('autosave stopped after failed discard')
        window.testChoice='save'
        ui.saveFile=async()=>false
        await window.desktopClose(true)
        ui.saveFile=saveFile
        if (f.autosaveThread == null || !f.isModified()) throw Error('autosave stopped after cancelled save')
        await invoke('report',{message:'PASS close resumes autosave'})
        const delayedChoice=()=>new Promise(resolve=>setTimeout(async()=>{
          await window.checkLiveBusy('close choice')
          await invoke('report',{message:f.isModified()?'PASS delayed discard':'FAIL saved during prompt'})
          resolve('discard')
        },f.autosaveDelay+800))
        window.testChoice=mxClient.IS_WIN ? null : delayedChoice()
        const save = f.save
        let saves = 0
        f.save = function(...args) { saves++; return save.apply(this,args) }
        if (mxClient.IS_WIN) {
          await closeFile('cancel')
          if (ui.getCurrentFile() !== f || !f.isModified()) throw Error('cancel lost edits')
          await closeFile('discard', delayedChoice)
        } else await ui.actions.get('close').funct()
        if (saves || ui.getCurrentFile() === f) throw Error('discard triggered save or failed to close')
        await invoke('report',{message:'PASS discard without save'})
        await window.desktopClose()
        return
      }
      if(f?.fileHandle?.name==='导出.drawio'){
        ui.editor.autosave=false
        try { await testExports(ui,invoke) }
        catch(e) { await invoke('report',{message:'FAIL '+String(e)+' '+e.stack}) }
        await invoke('snapshot',{data:null})
        await invoke('close_editor')
        return
      }
      const restored=graph.getChildVertices(parent).find(c=>['existing','untitled'].includes(c.value))
      if(restored && f.isModified()) {
        if ((restored.value === 'existing') !== !!f.fileHandle) throw Error('wrong recovery binding')
        if (ui.pages.length !== 2 || !ui.isPageGroupsEnabled() || ui.pages[1].getGroup() !== '恢复' ||
            graph.getGlobalVariable('draftOwner') !== restored.value) throw Error('lost draft metadata')
        ui.selectPage(ui.pages[1])
        if (!graph.getChildVertices(graph.getDefaultParent()).some(c=>c.value===restored.value+' 第二页'))
          throw Error('lost second page')
        await invoke('report',{message:'PASS recovery '+restored.value+' two pages'})
        await closeFile('cancel')
        if (ui.getCurrentFile() !== f || !f.isModified()) throw Error('close cancelled but file changed')
        if (restored.value === 'untitled') {
          await closeFile('discard')
          const blank=ui.getCurrentFile()
          if (!blank || blank === f || blank.fileHandle || blank.isModified() ||
              graph.getChildVertices(graph.getDefaultParent()).length) throw Error('close did not leave a blank diagram')
          await invoke('report',{message:'PASS close diagram keeps window'})
          return window.desktopClose()
        }
        window.testChoice='cancel'
        await window.desktopClose()
        if (!f.isModified()) throw new Error('cancel lost changes')
        window.testChoice='discard'
        await window.desktopClose()
        return
      }
      function editDraft(owner) {
        Editor.defaultCompressed = owner === 'untitled'
        graph.insertVertex(parent,null,owner,10,10,100,40)
        ui.fileNode.setAttribute('vars',JSON.stringify({draftOwner:owner}))
        ui.insertPage().setGroup('恢复')
        ui.setPageGroupsEnabled(true)
        graph.insertVertex(graph.getDefaultParent(),null,owner+' 第二页',10,10,100,40)
      }
      if(f?.fileHandle?.name==='恢复测试.drawio') {
        await invoke('report',{message:'autosave '+f.isAutosave()})
        ui.editor.autosave=false
        await testMenu(ui,invoke)
        editDraft('existing')
        await invoke('new_window')
        return
      }
      if(window.__TAURI__.webviewWindow.getCurrentWebviewWindow().label!=='main') {
        try { await invoke('read_document',{id:0}); throw new Error('leaked handle') }
        catch(e) { if(!String(e).includes('Unknown document')) throw e }
        await testMenu(ui,invoke)
        editDraft('untitled')
        return
      }
      if(f && !f.fileHandle) {
        if (startupReads()!==1) throw Error('blank startup history '+window.recentReads+' focus '+focuses)
        let calls=0, cancel, ended=false
        window.showSaveFilePicker = () => new Promise((resolve,reject) => {
          calls++
          cancel=()=>reject(new DOMException('Cancelled','AbortError'))
        })
        graph.insertVertex(parent,null,'unsaved',0,0,100,50)
        window.testChoice='save'
        const closing=window.desktopClose().then(()=>{ ended=true })
        for(let i=0;i<100&&!cancel;i++) await new Promise(resolve=>setTimeout(resolve,20))
        await window.desktopClose()
        if(ended || calls!==1) throw Error('duplicate close during picker')
        cancel()
        await closing
        if(!ended || !f.isModified() || f.fileHandle) throw Error('cancel lost changes')
        const originalTitle=f.getTitle(), fail=f.handleFileError
        let picks=0, releases=0
        window.showSaveFilePicker=async()=>{
          picks++
          return {getFile:async()=>({name:'failed.drawio'}),createWritable:async()=>{throw Error('write failed')},release:()=>{releases++}}
        }
        f.handleFileError=()=>ui.spinner.stop()
        await window.desktopClose()
        await ui.saveFile(false)
        f.handleFileError=fail
        if(picks!==2 || releases!==2 || f.fileHandle || f.getTitle()!==originalTitle || !f.isModified()) throw Error('first save rollback')
        await invoke('report',{message:'PASS first save rollback and retry'})
        const spin=ui.spinner.spin
        let released=false
        window.showSaveFilePicker=async()=>({getFile:async()=>({name:'busy.drawio'}),release:()=>{released=true}})
        ui.spinner.spin=()=>false
        await window.desktopClose()
        ui.spinner.spin=spin
        if(!released || f.fileHandle || !f.isModified()) throw Error('busy picker rebound file')
        await invoke('report',{message:'PASS blank and pending picker'})
        window.testChoice='discard'
        await window.desktopClose()
        return
      }
      if(f?.fileHandle?.name!=='回读.drawio') return
      const g=ui.editor.graph
      if(g.getChildVertices(g.getDefaultParent()).some(c=>c.value==='Tauri 中文')) {
        if(g.getChildVertices(g.getDefaultParent()).length===2) {
          // Start at a discrete zoom stop regardless of the previously fitted scale.
          if (mxClient.IS_MAC) window.desktopPrecise=false
          g.zoomTo(1)
          const rect=g.container.getBoundingClientRect()
          const clientX=rect.left+rect.width/2, clientY=rect.top+rect.height/2
          const canvas=document.elementFromPoint(clientX,clientY)
          let unconsumed
          const wheel=async (target,deltaY,altKey=false)=>{
            const event = new WheelEvent('wheel',{bubbles:true,cancelable:true,clientX,clientY,deltaY,altKey})
            // Chromium identifies notched wheels by their legacy delta.
            if (mxClient.IS_WIN) Object.defineProperty(event,'wheelDeltaY',{value:-120*Math.sign(deltaY)})
            unconsumed=target.dispatchEvent(event)
            await new Promise(resolve=>setTimeout(resolve,700))
            return g.view.scale
          }
          const scale=g.view.scale
          if (await wheel(canvas,-40)<=scale || Math.abs(await wheel(canvas,40)-scale)>0.001)
            throw Error('plain wheel did not zoom in and out')
          if (mxClient.IS_MAC) {
            window.desktopPrecise=true
            if (await wheel(canvas,-12)!==scale || !unconsumed) throw Error('trackpad native scroll blocked')
            window.desktopPrecise=false
            await invoke('report',{message:'PASS WebKit precision scroll handoff'})
          }
          const top=g.container.scrollTop
          if (await wheel(canvas,12,true)!==scale || g.container.scrollTop===top) throw Error('Alt did not scroll')
          if (await wheel(ui.sidebar.container,-40)!==scale) throw Error('sidebar wheel zoomed')
          await invoke('report',{message:'PASS reopened and canvas wheel zoom, Alt, sidebar'})
        } else if(g.getChildVertices(g.getDefaultParent()).length===3) {
          ui.showError = async title => {
            if (title !== mxResources.get('errorLoadingFile')) return
            try { await invoke('write_document',{id:f.fileHandle.id,data:btoa('stale')}) }
            catch (e) { if(String(e).includes('changed')) await invoke('report',{message:'PASS external'}) }
            await invoke('close_editor')
          }
          await invoke('report',{message:'WATCH ready'})
          return
        } else {
          const destination=f.fileHandle
          f.fileHandle=null
          f.mode=null
          ui.setMode(null)
          window.showSaveFilePicker=async()=>destination
          g.insertVertex(g.getDefaultParent(),null,'first save',40,160,140,70)
          await new Promise(resolve=>ui.saveFile(false,resolve))
          if(!f.isModified()) await invoke('report',{message:'PASS first-save'})
        }
      } else {
        g.insertVertex(g.getDefaultParent(),null,'Tauri 中文',40,40,140,70)
        window.testChoice='save'
        await invoke('report',{message:'closing with save'})
        await window.desktopClose()
        return
      }
      await invoke('close_editor')
    },2000)
  }
}
