// Window locks disable the graph, but users must still be able to save a lock they just set.
window.desktopCanEdit = (ui,file) => !!file && file === ui.getCurrentFile() && file.isEditable()

// LocalFile serializes using its current title and handle, including for PNG and PDF.
window.installDocumentSave = (ui, drafts) => {
  // LocalFile.saveFile calls saveDraft even when the browser timer is off.
  LocalFile.prototype.saveDraft = () => {}
  const handleError = LocalFile.prototype.handleFileError
  LocalFile.prototype.handleFileError = function(error,...args) {
    // Manual Save As restores the old handle before arriving here. Autosave uses the same callback.
    if (error && ui.getCurrentFile() === this && this.isModified() && EditorUi.draftSaveDelay > 0) drafts.tick()
    return handleError.call(this,error,...args)
  }
  const upstream = ui.saveFile.bind(ui)
  let pending = false

  async function save(file, saveAs) {
    if (pending) return false
    pending = true
    let target, previous, started = false
    const current = () => ui.getCurrentFile() === file
    async function finish() {
      if (!current() || file.isModified()) return false
      try { await drafts.clear() }
      catch (err) {
        ui.showError(mxResources.get('saved') + ' – ' + mxResources.get('draftWriteErr'),String(err),mxResources.get('ok'))
        return false
      }
      return current() && !file.isModified()
    }
    // A timeout can precede the actual write callback. Only that callback settles ownership.
    function settle(written) {
      if (!previous) return
      const old = previous
      previous = null
      if (written || target.committed) {
        if (old.fileHandle !== target) old.fileHandle?.release?.()
        if (current() && file.fileHandle === target) ui.setMode(App.MODE_DEVICE)
      } else {
        if (file.fileHandle === target) Object.assign(file,old)
        if (old.fileHandle !== target) target.release?.()
      }
    }
    try {
      if (ui.editor.graph.isEditing()) ui.editor.graph.stopEditing(false)
      if (file.savingFile) {
        const finished = await new Promise(resolve => {
          const timeout = setTimeout(() => resolve(false),3 * ui.timeout)
          file.afterSave(() => { clearTimeout(timeout); resolve(true) })
        })
        if (!current()) return false
        if (!finished) {
          ui.handleError({message:mxResources.get('timeout')})
          return false
        }
        if (!saveAs && !file.isModified()) return await finish()
      }
      if (!saveAs && !file.invalidFileHandle && file.fileHandle?.queryPermission) {
        const permission = await file.fileHandle.queryPermission({mode:'readwrite'})
        if (!current()) return false
        if (!window.desktopCanEdit(ui,file) || permission !== 'granted') {
          saveAs = await new Promise(resolve => ui.confirm(mxResources.get('errorSavingFileReadOnlyMode'),
            () => resolve(true), () => resolve(false), mxResources.get('saveAs'), mxResources.get('cancel'),
            null, () => setTimeout(() => resolve(false), 0)))
          if (!saveAs || !current()) return false
        }
      }
      if (saveAs || !file.fileHandle || file.invalidFileHandle) {
        target = await window.showSaveFilePicker({suggestedName:ui.normalizeFilename(file.getTitle())})
        if (!target) return false
      }
      const desc = target && await target.getFile()
      if (!current() || file.savingFile || ui.editor.graph.isEditing()) return false
      const saved = await new Promise((resolve,reject) => {
        if (!ui.spinner.spin(document.body,mxResources.get('saving'),reject,3 * ui.timeout)) return resolve(false)
        started = true
        // Keep the unsaved indicator until the write succeeds. Clear any earlier error on retry.
        if (target || !file.isModified() || ui.getSimpleFileStateText?.() !== mxResources.get('notSaved')) ui.clearStatus()
        if (target) {
          const {fileHandle,desc:oldDesc,title,mode,invalidFileHandle,editable,inConflictState} = file
          previous = {fileHandle,desc:oldDesc,title,mode,invalidFileHandle,editable,inConflictState}
          Object.assign(file,{fileHandle:target,desc,title:desc.name,mode:App.MODE_DEVICE,invalidFileHandle:null,editable:null,inConflictState:false})
        }
        const failed = err => { settle(false); reject(err) }
        try { file.save(true,() => { settle(true); resolve(true) },failed) }
        catch (err) { failed(err) }
      })
      if (!saved) return false
      file.handleFileSuccess(true)
      return await finish()
    } catch (err) {
      if (!started) {
        if (err?.name !== 'AbortError') ui.handleError(err)
        return false
      }
      Editor.addRetryToError(err,() => { if (current()) ui.saveFile(saveAs) })
      file.handleFileError(err,err?.name !== 'AbortError')
      return false
    } finally {
      pending = false
      if (target && !started && file.fileHandle !== target) await target.release?.()
    }
  }
  ui.saveFile = async (forceDialog, success) => {
    const file = ui.getCurrentFile()
    if (!(file instanceof LocalFile)) return upstream(forceDialog,success)
    const saved = await save(file,forceDialog)
    if (saved) success?.()
    return saved
  }
  return () => pending
}
