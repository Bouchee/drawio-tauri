window.installSync = (ui, handle,invoke) => {
  const graph = ui.editor.graph
  const fail = error => ui.handleError({message: String(error?.message || error)})
  const active = file => ui.getCurrentFile() === file && !file.savingFile && !ui.dialog && !graph.isEditing() && !graph.isMouseDown
  let busy = false
  let warned

  let paths, recentRequest = 0
  // finishOpen starts the first read after the initial document or its fallback.
  const refresh = ui.refreshRecent = () => {
    const request = ++recentRequest
    paths ??= []
    return invoke('recent_files').then(list => {
      if (request !== recentRequest) return
      // App.addRecent displays ten items. Preserve the existing on-disk history.
      paths = list.slice(0,10)
      ui.scheduleAppMenuUpdate?.()
    }).catch(error => {
      if (request === recentRequest) fail(error)
    })
  }
  ui.editor.addListener('fileLoaded',() => {
    if (paths) refresh()
    const file = ui.getCurrentFile()
    if (file?.recordOwnState && !file.ownStateHashes) {
      file.recordOwnState()
      file.addListener('contentChanged', () => file.recordOwnState())
    }
  })
  window.addEventListener('focus',() => { if (paths) refresh() })
  window.installRecentMenu.call(ui.menus,{
    getRecent: () => (paths || []).map(window.recentEntry),
    resetRecent: () => invoke('clear_recent').then(refresh).catch(fail),
    // The host checks for unsaved edits again after opening the handle.
    openRecent: path => ui.openRecent(path).catch(fail)
  })
  async function read(source) {
    const result = await window.readDesktopFile(source)
    const pages = result.getShadowPages()
    if (!pages?.length || pages.some(page => !page)) throw new Error(mxResources.get('notADiagramFile'))
    return result
  }

  window.installRecovery(async (id, success, error) => {
    let source, backup
    try {
      source = handle(await invoke('backup_document',{id}))
      const incoming = await read(source)
      backup = {data:incoming.getData(),modified:(await source.getFile()).lastModified}
    } catch (e) { return error(e) }
    finally { await source?.release() }
    success(backup)
  })

  function mergeDiffs(file, incoming) {
    // DrawioFile.mergeFile patches whole file attributes separately from diffPages.
    const conflicts = (before, current, next) => current !== before && next !== before && current !== next
    if (conflicts(file.getShadowVars(), ui.fileNode?.getAttribute('vars') ?? null, incoming.getShadowVars())) return false
    const shadow = file.getShadowAttributes()
    const current = file.getSyncedFileAttributes()
    const next = incoming.getShadowAttributes()
    if (Object.keys(current).some(key => conflicts(shadow[key], current[key], next[key]))) return false

    const base = file.getShadowPages()
    const currentPages = ui.pages
    const nextPages = incoming.getShadowPages()
    const local = ui.diffPages(base, currentPages)
    const remote = ui.diffPages(base, nextPages)
    if (local.i || local.r || remote.i || remote.r) return false
    const ids = cells => [
      ...Object.keys(cells?.u || {}), ...(cells?.r || []), ...(cells?.i || []).map(c => c.id)
    ]
    for (const [id, patch] of Object.entries(remote.u || {})) {
      const other = local.u?.[id]
      if (!other) continue
      if (Object.keys(patch).some(key => key !== 'cells' && key in other)) return false
      const edited = new Set(ids(other.cells))
      if (ids(patch.cells).some(cell => edited.has(cell))) return false
    }
    return {base, checked:new Map([[currentPages,local],[nextPages,remote]])}
  }

  function mergeFile(file,incoming,resolve,reject) {
    const revision = file.lastChanged
    const diffs = mergeDiffs(file,incoming)
    if (!diffs) throw new Error(mxResources.get('saveFileOutOfSync'))
    file.clearAutosave()
    if (file.sync || file.isRealtime()) return file.synchronizeFile(resolve,reject,incoming)

    // With a supplied LocalFile, upstream consumes both diffs synchronously, before patching.
    const own = Object.hasOwn(ui,'diffPages')
    const diff = ui.diffPages
    ui.diffPages = function(base,pages) {
      if (arguments.length === 2 && base === diffs.base && diffs.checked.has(pages)) {
        if (file.lastChanged !== revision) throw new Error(mxResources.get('saveFileOutOfSync'))
        const result = diffs.checked.get(pages)
        diffs.checked.delete(pages)
        return result
      }
      return diff.apply(this,arguments)
    }
    try { file.synchronizeFile(resolve,reject,incoming) }
    finally {
      diffs.checked.clear()
      if (own) ui.diffPages = diff
      else delete ui.diffPages
    }
  }

  async function sync(manual = false, merge = false) {
    const file = ui.getCurrentFile()
    const id = file?.fileHandle?.id
    if (id == null) {
      if (manual) ui.showError(mxResources.get('openFile'), mxResources.get('fileNotLoaded'), mxResources.get('ok'))
      return
    }
    if (manual) graph.stopEditing(false)
    if (busy || !active(file) || (!manual && warned === id)) return
    busy = true
    const previous = file.fileHandle
    let entry
    try {
      if (!await invoke('changed', {id})) {
        if (warned === id && file.inConflictState && !file.invalidChecksum) {
          file.clearConflict()
          file.handleFileSuccess(false)
        } else if (manual) ui.editor.setStatus(mxResources.get('noChange'))
        warned = undefined
        return
      }
      if (!active(file) || file.fileHandle?.id !== id) return
      const conflict = action => {
        // ElectronApp.handleFileChange leaves a clickable warning instead of interrupting edits.
        file.setConflict()
        warned = id
        file.addConflictStatus(null, () => {
          if (ui.getCurrentFile() === file && file.fileHandle?.id === id) return sync(true)
        })
        if (!manual) return
        // A stale Tauri handle cannot overwrite the other version. Offer Save As instead.
        ui.showError(mxResources.get('externalChanges'), mxResources.get('fileChangedSyncDialog'), mxResources.get('cancel'),
          null, null, mxResources.get(action), () => {
            if (ui.getCurrentFile() === file && file.fileHandle?.id === id) return sync(true, true)
          }, ui.actions.get('saveAs').label, () => {
            ui.hideDialog()
            if (ui.getCurrentFile() === file) ui.saveFile(true)
          }, 440)
      }
      if (file.isModified() && !merge) return conflict('merge')
      entry = handle(await invoke('refresh_document', {id}))
      const incoming = await read(entry)
      if (!active(file) || file.fileHandle?.id !== id || (file.isModified() && !merge)) return
      if (!merge && file.isOlderDesktopVersion(incoming)) {
        // Finish snapshot cleanup before publishing a link whose first click would hit the busy guard.
        await entry.release()
        entry = null
        if (!active(file) || file.fileHandle?.id !== id) return
        return conflict(file.isModified() ? 'merge' : 'synchronize')
      }
      if (file.isModified()) {
        await new Promise((resolve,reject) => mergeFile(file,incoming,resolve,reject))
        file.fileHandle = incoming.fileHandle
        file.desc = incoming.desc
        if (file.editable !== incoming.editable) file.setEditable(incoming.editable)
        file.setModified(true)
        file.addUnsavedStatus()
        entry = null
      } else {
        ui.fileLoaded(incoming)
        if (ui.getCurrentFile() !== incoming) throw new Error(mxResources.get('errorLoadingFile'))
        incoming.handleFileSuccess(false)
        entry = null
      }
      warned = undefined
      await previous.release()
    } catch (error) {
      warned = id
      if (ui.getCurrentFile() === file) {
        const detail = mxUtils.htmlEntities(String(error?.message || error))
        ui.showError(mxResources.get('errorLoadingFile'), detail,
          mxResources.get('ok'), null, null, ui.actions.get('saveAs').label, () => ui.saveFile(true))
      }
    } finally {
      try { if (entry) await entry.release() }
      finally { busy = false }
    }
  }

  ui.synchronizeCurrentFile = () => sync(true)
  const synchronize = ui.actions.get('synchronize')
  synchronize.funct = ui.synchronizeCurrentFile
  // ElectronApp.js uses fileObject. Tauri binds the document through fileHandle.
  synchronize.isEnabled = () => ui.getCurrentFile()?.fileHandle != null
  // Each webview owns its timer. Resolve the current handle again after Save As.
  let timer
  const watch = () => {
    timer ??= setInterval(() => sync(), 1500)
  }
  window.addEventListener('pagehide', () => {
    clearInterval(timer)
    timer = undefined
  })
  window.addEventListener('pageshow', watch)
  watch()
  return () => busy
}
