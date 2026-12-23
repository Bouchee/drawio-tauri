export async function testSync(ui, invoke) {
  const check = (ok, step) => { if (!ok) throw new Error('sync: ' + step) }
  const file = () => ui.getCurrentFile()
  const graph = ui.editor.graph
  const cell = id => graph.model.getCell(id)
  const write = (id, xml) => invoke('write_document', {id, data: btoa(xml)})
  const external = async (a,b) => {
    const {id} = await invoke('refresh_document', {id: file().fileHandle.id})
    const vertex = (key,value,x) => '<mxCell id="'+key+'" value="'+value+'" vertex="1" parent="1">'+
      '<mxGeometry x="'+x+'" width="80" height="30" as="geometry"/></mxCell>'
    await write(id, '<mxfile><diagram id="page" name="Main"><mxGraphModel><root>'+
      '<mxCell id="0"/><mxCell id="1" parent="0"/>'+vertex('a',a,0)+vertex('b',b,150)+
      '</root></mxGraphModel></diagram></mxfile>')
    await invoke('release_document',{id})
  }
  const paths = await invoke('recent_files')
  check(paths[0]?.endsWith('/同步.drawio'), 'recent list')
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
  let merge, error
  ui.showError = (title, message, btn, fn, retry, label, callback) => {
    if (label === '合并更改') merge = callback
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
    const syncing = ui.synchronizeCurrentFile()
    await window.checkLiveBusy('sync')
    await syncing
    check(merge, 'prompt before conflicting merge')
    await merge()
    check(error?.includes('相同图形') && cell('a').value === 'Local', 'overlap refused '+error)
    error = merge = null
    await external('A','Remote')
    await ui.synchronizeCurrentFile()
    check(merge && cell('a').value === 'Local', 'prompt before merge '+error)
    rejected = false
    try { await write(file().fileHandle.id, 'stale') } catch { rejected = true }
    check(rejected, 'stale save refused')
    await merge()
    check(!error && file().isModified() && cell('a').value === 'Local' &&
      cell('b').value === 'Remote', 'disjoint changes merged '+error)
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
    await window.desktopMenu('recoverBackup')
    check(!file().fileHandle && file().isModified() && cell('a').value === 'A' &&
      cell('b').value === 'Remote', 'backup as independent copy '+error)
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
      await invoke('report',{message:'PASS recent reopen'})
    } finally { ui.confirm = confirm }
    await invoke('report',{message:'PASS sync'})
  } finally {
    ui.showError = showError
  }
}
