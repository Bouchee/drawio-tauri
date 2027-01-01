// One native draft per window. Update the deduplication key only after a successful write.
window.createDrafts = (ui, snapshot) => {
  let owner, saved, warned = false
  let pending = Promise.resolve()

  function enqueue(file, data, preserve = false) {
    const source = file?.fileHandle?.id ?? null
    const result = pending.then(async () => {
      if (file && owner === file && saved.source === source && saved.title === data.title && saved.xml === data.xml) return
      await snapshot({data,preserve,source})
      owner = file
      saved = data && {...data,source}
      warned = false
    })
    // Each caller receives its own error. Failed writes must not block subsequent retries.
    pending = result.catch(() => {})
    return result
  }

  const clear = () => enqueue(null,null)
  const checkpoint = file => enqueue(file,{
    title:file.getTitle() || 'Diagram.drawio', xml:file.getDraftData()
  })
  return {
    clear, checkpoint,
    async tick() {
      const file = ui.getCurrentFile()
      if (!file || file.savingFile) return
      try {
        if (file.isModified()) await checkpoint(file)
        else if (owner && (file !== owner || file.fileHandle)) await clear()
      } catch (e) {
        if (!warned) ui.showError(mxResources.get('errorSavingDraft'),String(e),mxResources.get('ok'))
        warned = true
      }
    },
    restore(draft) {
      const prefix = mxResources.get('recoverTitle')+' - '
      const title = draft.title.startsWith(prefix) ? draft.title : prefix+draft.title
      const file = new LocalFile(ui,draft.xml,title,true)
      ui.fileLoaded(file)
      if (ui.fileLoadedError || ui.getCurrentFile() !== file) {
        return enqueue(null,null,true)
      }
      file.setModified(true)
      owner = file
      saved = {title:file.getTitle(),xml:draft.xml,source:null}
    }
  }
}
