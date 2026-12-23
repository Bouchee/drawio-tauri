window.installLibraries = (ui,handle) => {
  const invoke = window.__TAURI__.core.invoke
  const fail = e => {
    if (e?.name !== 'AbortError') ui.handleError({message:String(e?.message || e)})
  }
  const pick = ui.pickLibrary.bind(ui)
  const save = ui.saveLibrary.bind(ui)
  const close = ui.closeLibrary.bind(ui)
  const existing = hash => ui.openLibraries?.find(item => item.file.getHash() === hash)?.file

  async function open(source,hash,data) {
    try {
      const xml = data ?? await (await source.getFile(true)).text()
      const root = mxUtils.parseXml(xml).documentElement
      if (root.nodeName !== 'mxlibrary' || !Array.isArray(JSON.parse(mxUtils.getTextContent(root)))) {
        throw Error(mxResources.get('notALibraryFile'))
      }
      const file = new LocalLibrary(ui,xml,source.name)
      hash ??= await invoke('remember_library',{id:source.id})
      const prior = existing(hash)
      if (prior?.isModified()) throw Error('请先保存已修改的图形库')
      file.desktopSource = source
      file.getHash = () => hash
      ui.loadLibrary(file)
      if (prior?.desktopSource) await prior.desktopSource.release()
    } catch (e) {
      await source.release()
      throw e
    }
  }

  ui.openDesktopLibrary = async (source,data) => {
    await open(source,null,data)
    ui.showSidebar()
  }

  ui.pickLibrary = async mode => {
    if ((mode ?? ui.mode) !== App.MODE_DEVICE) return pick(mode)
    try {
      await ui.openDesktopLibrary((await window.showOpenFilePicker({purpose:'openLibrary'}))[0])
    } catch (e) { fail(e) }
  }

  ui.closeLibrary = async file => {
    const source = file?.desktopSource
    if (!source) return close(file)
    try {
      await invoke('forget_library',{id:source.id})
      close(file)
      await source.release()
    } catch (e) { fail(e) }
  }

  ui.saveLibrary = async (name,images,file,mode,noSpin,noReload,done) => {
    if (file ? !(file instanceof LocalLibrary) : (mode ?? ui.mode) !== App.MODE_DEVICE) {
      return save(name,images,file,mode,noSpin,noReload,done)
    }
    const previous = file?.desktopSource
    let target
    try {
      const xml = ui.createLibraryDataFromImages(images)
      target = previous && name === file.getTitle() ? previous :
        await window.showSaveFilePicker({purpose:'saveLibrary',suggestedName:name || 'Library.xml'})
      const writer = await target.createWritable()
      await writer.write(xml)
      await writer.close()
      if (target !== previous) {
        const hash = await invoke('remember_library',{id:target.id})
        if (file && hash !== file.getHash()) await ui.closeLibrary(file)
        if (previous && hash === file.getHash()) await previous.release()
        file = new LocalLibrary(ui,xml,target.name)
        file.desktopSource = target
        file.getHash = () => hash
        noReload = false
      }
      file.setData(xml)
      // The sidebar stays editable while the native writer is pending.
      file.setModified(ui.createLibraryDataFromImages(images) !== xml)
      if (!noSpin) ui.hideDialog(true)
      if (!noReload) ui.libraryLoaded(file,images)
    } catch (e) {
      if (target && target !== previous) await target.release()
      fail(e)
    } finally { done?.() }
  }

  return invoke('restore_libraries').then(async entries => {
    for (const [entry,hash] of entries) {
      try { await open(handle(entry),hash) }
      catch (e) { console.warn(entry.name,e) }
    }
  }).catch(fail)
}
