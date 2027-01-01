export async function testSync(ui, invoke) {
  const check = (ok, step) => { if (!ok) throw new Error('sync: ' + step) }
  const file = () => ui.getCurrentFile()
  const graph = ui.editor.graph
  const cell = id => graph.model.getCell(id)
  const write = (id, xml) => invoke('write_document', {id, data: btoa(xml)})
  const baseVars = `vars='{"project":"A"}'`
  const external = async (a,b,attrs = baseVars) => {
    const {id} = await invoke('refresh_document', {id: file().fileHandle.id})
    const vertex = (key,value,x) => '<mxCell id="'+key+'" value="'+value+'" vertex="1" parent="1">'+
      '<mxGeometry x="'+x+'" width="80" height="30" as="geometry"/></mxCell>'
    await write(id, '<mxfile '+attrs+'><diagram id="page" name="Main"><mxGraphModel><root>'+
      '<mxCell id="0"/><mxCell id="1" parent="0"/>'+vertex('a',a,0)+vertex('b',b,150)+
      '</root></mxGraphModel></diagram></mxfile>')
    await invoke('release_document',{id})
  }
  const paths = await invoke('recent_files')
  check(paths[0]?.split(/[\\/]/).pop() === '同步.drawio', 'recent list')
  let rejected = false
  try { await invoke('open_recent',{path: paths[0]+'.not-registered'}) } catch { rejected = true }
  check(rejected, 'unknown path refused')
  const bad = new File(['graph TD\nA[',new Uint8Array([255]),'] --> B'],'invalid.mmd')
  const source = await invoke('refresh_document',{id:file().fileHandle.id})
  let decodingError
  await ui.openFileHandle(null,bad.name,bad,true,{
    id:source.id, release:() => invoke('release_document',{id:source.id})
  },null,null,e => { decodingError = e })
  check(decodingError instanceof TypeError, 'reject malformed UTF-8 before conversion')
  let retired = false
  try { await invoke('read_document',{id:source.id}) } catch (e) { retired = String(e).includes('Unknown document') }
  check(retired, 'release failed conversion')
  // Use native snapshots with the editor's real empty-file and discard paths.
  for (const data of ['', '<mxGraphModel><root/></mxGraphModel>']) {
    const entry = await invoke('refresh_document',{id:file().fileHandle.id})
    const previous = file()
    const modified = previous.isModified()
    const confirm = ui.confirm
    let outcome
    try {
      previous.setModified(true)
      ui.confirm = (...args) => args.at(-1)()
      await ui.openFileHandle(data,entry.name,new File([data],entry.name),false,{
        id:entry.id, release:() => invoke('release_document',{id:entry.id})
      },true,null,() => { outcome = 'error' },() => { outcome = 'cancel' })
      await new Promise(resolve => setTimeout(resolve,30))
      check(outcome === (data ? 'cancel' : 'error') && file() === previous, 'empty or cancelled open')
      let gone = false
      try { await invoke('read_document',{id:entry.id}) } catch (e) { gone = String(e).includes('Unknown document') }
      check(gone, 'release unused ordinary document')
      await invoke('read_document',{id:previous.fileHandle.id})
    } finally {
      ui.confirm = confirm
      previous.setModified(modified)
    }
  }
  const handleError = ui.handleError
  const original = file()
  try {
    for (let i=0; i<3; i++) {
      const entry = await invoke('refresh_document',{id:original.fileHandle.id})
      let failed = false
      ui.handleError = () => { failed = true }
      await window.desktopOpen({...entry,name:'invalid.pdf'})
      check(failed && file() === original, 'reject PDF without embedded diagram')
      let released = false
      try { await invoke('read_document',{id:entry.id}) } catch (e) { released = String(e).includes('Unknown document') }
      check(released, 'release rejected PDF')
    }
  } finally { ui.handleError = handleError }
  const showError = ui.showError
  let merge, synchronize, error
  ui.showError = (title, message, btn, fn, retry, label, callback) => {
    if (label === mxResources.get('merge')) merge = callback
    else if (label === mxResources.get('synchronize')) synchronize = callback
    else error = title+' '+message
  }
  try {
    await external('A','B')
    await window.desktopMenu('synchronize')
    let stale = false
    try { await original.fileHandle.getFile() } catch (e) { stale = e.message === 'Unknown document' }
    check(stale, 'invalidate cached descriptor after sync')
    check(!error && cell('a')?.value === 'A' && !file().isModified(), 'refresh '+error)
    graph.model.setValue(cell('a'), 'Local')
    await external('Conflict','B')
    for (let i=0; i<120 && !file().inConflictState; i++) await new Promise(resolve=>setTimeout(resolve,40))
    check(file().inConflictState && !merge && !error && cell('a').value === 'Local', 'background conflict interrupted edits')
    check(ui.editor.status?.includes('geStatusAlert') && ui.editor.statusFunction, 'clickable upstream conflict status')
    const syncing = ui.editor.statusFunction()
    await window.checkLiveBusy('sync')
    await syncing
    check(merge, 'prompt before conflicting merge')
    await merge()
    check(error?.includes(mxResources.get('saveFileOutOfSync')) && cell('a').value === 'Local', 'overlap refused '+error)
    error = merge = null
    const localVars = '{"project":"B"}'
    ui.fileNode.setAttribute('vars', localVars)
    ui.updateFileVars()
    ui.setPageGroupsEnabled(true)
    const localHandle = file().fileHandle
    for (const attrs of [`vars='{"project":"C"}'`, '', baseVars+' pageGroups="0"']) {
      await external('A','Remote',attrs)
      await ui.synchronizeCurrentFile()
      check(merge, 'prompt for file attributes '+attrs)
      await merge()
      check(error?.includes(mxResources.get('saveFileOutOfSync')) && file().fileHandle === localHandle &&
        file().isModified() && ui.fileNode.getAttribute('vars') === localVars && ui.isPageGroupsEnabled() &&
        cell('b').value === 'B', 'conflicting file attributes '+attrs+' '+error)
      error = merge = null
    }
    await external('A','Remote',baseVars+' pageGroups="1"')
    await ui.synchronizeCurrentFile()
    check(merge && cell('a').value === 'Local', 'prompt before merge '+error)
    rejected = false
    try { await write(file().fileHandle.id, 'stale') } catch { rejected = true }
    check(rejected, 'stale save refused')
    const merging = file()
    const diff = ui.diffPages
    const shadow = merging.getShadowPages()
    const sync = merging.synchronizeFile
    const ownSync = Object.hasOwn(merging,'synchronizeFile')
    merging.synchronizeFile = () => { throw Error('injected sync failure') }
    try { await merge() }
    finally {
      if (ownSync) merging.synchronizeFile = sync
      else delete merging.synchronizeFile
    }
    check(error?.includes('injected sync failure') && ui.diffPages === diff &&
      merging.fileHandle === localHandle && cell('b').value === 'B', 'failed merge changed state')
    error = null
    // A draft opened read-only can become writable before the next sync.
    merging.setEditable(false)
    let passes = 0
    const ownDiff = Object.hasOwn(ui,'diffPages')
    const count = ui.diffPages = function(...args) {
      if (args[0] === shadow && args.length === 2) passes++
      return diff.apply(this,args)
    }
    try {
      await merge()
      check(ui.diffPages === count && passes === 2, 'merge diff passes: '+passes)
    } finally {
      if (ownDiff) ui.diffPages = diff
      else delete ui.diffPages
    }
    check(file().isEditable() && graph.isEnabled(), 'merged file adopts current permissions')
    check(!error && file().isModified() && cell('a').value === 'Local' &&
      cell('b').value === 'Remote', 'disjoint changes merged '+error)
    check(!file().inConflictState, 'merge did not resolve conflict')
    await invoke('report',{message:'PASS clickable conflict status, refuse overlap and merge disjoint edits'})
    const before = await file().fileHandle.getFile()
    rejected = false
    try { await invoke('write_document',{id:file().fileHandle.id,data:btoa('wrong'),text:'wrong'}) }
    catch { rejected = true }
    check(rejected, 'ambiguous payload rejected')
    await new Promise(resolve => ui.saveFile(false,resolve))
    const after = await file().fileHandle.getFile()
    const saved = await invoke('read_document',{id:file().fileHandle.id})
    check(after !== before && after.lastModified === saved.modified &&
      await after.text() === new TextDecoder().decode(Uint8Array.from(atob(saved.data), c => c.charCodeAt(0))),
      'descriptor reflects the committed bytes')
    check(!file().isModified(), 'save merged')
    // A truncated tag gives the real chooser a lossy alternative without damaging the file.
    const damaged = await after.text() + '<'
    const candidates = await new Promise(resolve => ui.getRecoveryData(file(),damaged,null,resolve))
    check(candidates[1]?.type === 'repair' && candidates[1].lossy, 'expected a repair alternative')
    check(candidates[0]?.type === 'backup' && candidates[0].lossy === false &&
      candidates[0].label === mxResources.get('restoreBackupCopy') &&
      candidates[0].data.includes('Remote'), 'upstream recovery chooser did not find the native backup')
    const {id} = file().fileHandle
    const title = file().getTitle()
    check(await window.desktopClose(true), 'close saved file before recovery')
    let released = false
    try { await invoke('read_document',{id}) } catch (e) { released = String(e).includes('Unknown document') }
    check(released, 'original handle retained after close')
    ui.showRecoveryDialog(candidates,title)
    const dialog = document.querySelector('.geDialog')
    check(dialog?.textContent.includes(candidates[0].label), 'backup missing from recovery chooser')
    const open = dialog.querySelector('.gePrimaryBtn') || dialog.querySelector('.geDialogSection')
    open.click()
    check(!ui.dialog && !file().fileHandle && !file().fileObject && file().isModified() && cell('a').value === 'A' &&
      cell('b').value === 'Remote', 'backup as independent copy '+error)
    check(await new Promise(resolve => file().getRecoveryVersion(resolve)) === null, 'unbound copy inherited backup')
    await invoke('report',{message:'PASS upstream recovery candidate and unbound copy'})
    const confirm = ui.confirm
    const beforeRecent = file()
    try {
      ui.confirm = (msg,cancel) => cancel()
      await ui.openRecent(paths[0])
      check(file() === beforeRecent && file().isModified(),'recent cancel')
      ui.confirm = (msg,cancel,discard) => discard()
      await ui.openRecent(paths[0])
      for(let i=0;i<100 && !file()?.fileHandle;i++) await new Promise(r => setTimeout(r,20))
      check(cell('a')?.value === 'Local' && cell('b')?.value === 'Remote' && !file().isModified(),'recent in same window')
      check(ui.fileNode.getAttribute('vars') === localVars && ui.isPageGroupsEnabled(),
        'one-sided vars and matching page groups survived merge and reopen')
      check((await invoke('read_document',{id:file().fileHandle.id})).data === saved.data, 'recovery changed original bytes')
      await invoke('report',{message:'PASS recent reopen'})
    } finally { ui.confirm = confirm }
    const current = file()
    graph.model.setValue(cell('a'), 'Newest')
    await new Promise(resolve => ui.saveFile(false,resolve))
    const older = await invoke('refresh_document',{id:current.fileHandle.id})
    try { await invoke('write_document',{id:older.id,data:saved.data}) }
    finally { await invoke('release_document',{id:older.id}) }
    // Act as soon as the link is published. Polling can hide an outstanding snapshot release.
    await new Promise(resolve => {
      const done = () => {
        clearTimeout(timer)
        ui.editor.removeListener(changed)
        resolve()
      }
      const changed = () => { if (current.inConflictState) done() }
      const timer = setTimeout(done,4800)
      ui.editor.addListener('statusChanged',changed)
      changed()
    })
    check(file() === current && current.inConflictState && cell('a').value === 'Newest',
      'older external version silently adopted: '+cell('a')?.value)
    check(!synchronize, 'background rollback opened a modal')
    await ui.editor.statusFunction()
    check(synchronize && cell('a').value === 'Newest', 'rollback needs an explicit choice')
    await synchronize()
    check(file() !== current && cell('a').value === 'Local' && !file().isModified(), 'explicit older version')
    await invoke('report',{message:'PASS older external version requires explicit synchronization'})
    const originalConfirm = ui.confirm
    const originalError = ui.handleError
    const active = file()
    const openAction = () => ui.actions.get('open').funct()
    let picks = 0
    try {
      graph.model.setValue(cell('a'), 'Keep until opened')
      window.testOpen = async () => { picks++; return null }
      ui.confirm = (msg, cancel) => cancel()
      await openAction()
      check(!picks && file() === active && active.isModified(), 'cancel before picker')
      ui.confirm = (msg, cancel, discard) => discard()
      await openAction()
      check(picks === 1 && file() === active && active.isModified(), 'picker cancel keeps edits')
      let failed = false
      ui.handleError = () => { failed = true }
      const invalid = await invoke('open_recent',{path:paths[0]})
      window.testOpen = async () => ({...invalid, name:'invalid.pdf'})
      await openAction()
      check(failed && file() === active && cell('a').value === 'Keep until opened', 'bad input keeps edits')
      const released = id => invoke('read_document',{id}).then(() => false, e => String(e).includes('Unknown document'))
      check(await released(invalid.id), 'failed open released its handle')
      const picker = window.showOpenFilePicker
      const undo = ui.editor.undoManager
      const history = undo.indexOfNextAdd
      let offered = false
      try {
        window.showOpenFilePicker = async () => [{
          name:'broken.drawio', getFile:async () => new File([damaged],'broken.drawio')
        }]
        ui.handleError = (e, title, close) => {
          offered = !!e.alternateAction
          close?.()
        }
        await openAction()
        check(offered && file() === active && active.isModified() && undo.indexOfNextAdd === history &&
          cell('a').value === 'Keep until opened', 'cancel repair keeps edits and undo')
        const corrupt = '<mxfile><diagram id="first"><mxGraphModel><root/></mxGraphModel></diagram>'+
          '<diagram id="second">!!!</diagram></mxfile>'
        check(ui.isFileDataLoadable(corrupt), 'root-only check accepts damaged second page')
        window.showOpenFilePicker = async () => [{
          name:'second.drawio', getFile:async () => new File([corrupt],'second.drawio')
        }]
        await openAction()
        check(file() === active && active.isModified() && undo.indexOfNextAdd === history &&
          cell('a').value === 'Keep until opened', 'full preflight protects edits from damaged second page')
      } finally { window.showOpenFilePicker = picker }
      const late = await invoke('open_recent',{path:paths[0]})
      window.testOpen = async () => {
        graph.model.setValue(cell('a'), 'Edited during open')
        return late
      }
      await openAction()
      check(file() === active && cell('a').value === 'Edited during open', 'late edit survives picker')
      check(await released(late.id) && !await released(active.fileHandle.id), 'only stale selection released')
      const previousHandle = active.fileHandle
      window.testOpen = () => invoke('open_recent',{path:paths[0]})
      await openAction()
      check(file() !== active && !file().isModified() && cell('a')?.value === 'Local', 'replace in place')
      check(await released(previousHandle.id), 'successful open released previous handle')
      check(await previousHandle.queryPermission({mode:'readwrite'}) === 'denied', 'failed permission check is read-only')
      check((await invoke('read_document',{id:file().fileHandle.id})).data === saved.data, 'open did not write discarded changes')
      await invoke('report',{message:'PASS open in place, cancellation, failed read and late edit'})
      const graphml = '<graphml xmlns="http://graphml.graphdrawing.org/xmlns">'+
        '<graph edgedefault="directed"><node id="n0"/></graph></graphml>'
      const converted = title => file().getTitle() === title && file().getMode() == null &&
        !file().fileHandle && !file().isAutosave() && graph.getChildVertices(graph.getDefaultParent()).length === 1
      const fromUrl = ui.desktopUrlImport
      try {
        let releases = 0
        const pick = data => async () => [{name:'local.xml',getFile:async()=>new File([data],'local.xml'),
          release:()=>{ releases++ }}]
        const before = file()
        window.showOpenFilePicker = pick(graphml.replace('</graphml>','<graph/></graphml>'))
        let message
        ui.handleError = e => { message = e.message }
        await openAction()
        check(message?.includes('GraphML') && file() === before && releases === 1, 'reject partial GraphML')
        window.showOpenFilePicker = pick(graphml)
        await openAction()
        check(converted('local.drawio') && releases === 2, 'GraphML in place: '+message)
        await window.desktopClose(true,async ()=>'discard')
        window.installUrlImport(ui,null,async()=>new TextEncoder().encode(graphml))
        await ui.desktopUrlImport('openFrom','https://example.invalid/web.graphml')
        check(converted('web.drawio'), 'URL GraphML: '+message)
        await invoke('report',{message:'PASS GraphML temporary files and damaged second page protection'})
      } finally {
        window.showOpenFilePicker = picker
        ui.desktopUrlImport = fromUrl
      }
    } finally {
      delete window.testOpen
      ui.confirm = originalConfirm
      ui.handleError = originalError
    }
    await invoke('report',{message:'PASS sync'})
  } finally {
    ui.showError = showError
  }
}
