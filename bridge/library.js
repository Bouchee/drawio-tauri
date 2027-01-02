window.installLibraries = (ui,handle,invoke) => {
  const fail = (e,title) => {
    if (e?.name !== 'AbortError') ui.handleError({message:String(e?.message || e)},title)
  }
  const pick = ui.pickLibrary.bind(ui)
  const save = ui.saveLibrary.bind(ui)
  const close = ui.closeLibrary.bind(ui)
  const existing = hash => ui.openLibraries?.find(item => item.file.getHash() === hash)?.file
  let skippedRestores = new Set()

  // Fusion looks up panels to build preview buttons and restore an open preview after refresh.
  if (ui.getSimpleLibraryPalettes && ui.sidebar?.loadDesktopPalettes) {
    const palettes = ui.getSimpleLibraryPalettes.bind(ui)
    ui.getSimpleLibraryPalettes = id => {
      ui.sidebar.loadDesktopPalettes()
      return palettes(id)
    }
  }

  // Keep LocalLibrary's storage policy. DesktopLibrary.getHash exposes the path.
  function desktopLibrary(source,xml,getHash) {
    const file = new LocalLibrary(ui,xml,source.name)
    file.desktopSource = source
    file.getHash = getHash
    return file
  }

  async function open(source,hash,data) {
    try {
      const xml = data ?? await (await source.getFile(true)).text()
      // Only startup restores already have a hash.
      if (hash != null && (existing(hash) || skippedRestores.has(hash))) return source.release()
      const file = desktopLibrary(source,xml,() => hash)
      const content = window.diagramImport.decodeLibrary(ui,file)
      hash ??= await invoke('remember_library',{id:source.id})
      const prior = existing(hash)
      if (prior?.isModified()) throw Error(mxResources.get('unsavedChanges'))
      ui.libraryLoaded(file,...content)
      if (prior?.desktopSource && prior.desktopSource !== source) await prior.desktopSource.release()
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
    if (ui.getModeForNewFile(mode) !== App.MODE_DEVICE) return pick(mode)
    try {
      await ui.openDesktopLibrary((await window.showOpenFilePicker({purpose:'openLibrary'}))[0])
    } catch (e) { fail(e,mxResources.get('errorLoadingFile')) }
  }

  ui.closeLibrary = async file => {
    const source = file?.desktopSource
    if (!source) return close(file)
    try {
      // The close button already removed the entry from openLibraries.
      skippedRestores?.add(file.getHash())
      await invoke('forget_library',{id:source.id})
      close(file)
      await source.release()
    } catch (e) { fail(e) }
  }

  ui.saveLibrary = async (name,images,file,mode,noSpin,noReload,done) => {
    if (file ? !(file instanceof LocalLibrary) : ui.getModeForNewFile(mode) !== App.MODE_DEVICE) {
      return save(name,images,file,mode,noSpin,noReload,done)
    }
    const previous = file?.desktopSource
    let target, replaced, written = false
    try {
      const xml = ui.createLibraryDataFromImages(images)
      target = previous && name === file.getTitle() ? previous :
        await window.showSaveFilePicker({purpose:'saveLibrary',suggestedName:name || ui.defaultLibraryName + '.xml'})
      const hasConflict = () => target !== previous && target.path && ui.openLibraries?.some(({file:other}) =>
        other !== file && other.desktopSource?.path === target.path && other.isModified())
      if (hasConflict()) throw Error(mxResources.get('unsavedChanges'))
      const writer = await target.createWritable()
      await writer.write(xml)
      if (hasConflict()) {
        await writer.abort?.().catch(() => {})
        throw Error(mxResources.get('unsavedChanges'))
      }
      await writer.close()
      written = true
      if (target !== previous) {
        const hash = await invoke('remember_library',{id:target.id})
        replaced = file && hash === file.getHash() ? file : existing(hash)
        if (replaced !== file && replaced?.isModified()) {
          if (!noSpin) ui.hideDialog(true)
          await target.release()
          target = null
          ui.handleError({message:mxResources.get('unsavedChanges')})
          return
        }
        if (file && replaced !== file) await ui.closeLibrary(file)
        file = desktopLibrary(target,xml,() => hash)
        noReload = false
      }
      file.setData(xml)
      // The sidebar stays editable while the native writer is pending.
      file.setModified(ui.createLibraryDataFromImages(images) !== xml)
      if (!noSpin) ui.hideDialog(true)
      if (!noReload) ui.libraryLoaded(file,images)
      if (replaced?.desktopSource && replaced.desktopSource !== target) await replaced.desktopSource.release()
    } catch (e) {
      if (target && target !== previous) await target.release()
      fail(e,written ? undefined : mxResources.get('errorSavingFile'))
    } finally { done?.() }
  }

  return invoke('restore_libraries').then(async entries => {
    for (const [entry,hash] of entries) {
      try { await open(handle(entry),hash) }
      catch (e) { console.warn(entry.name,e) }
    }
  }).catch(fail).finally(() => { skippedRestores = null })
}

// Keep Fusion's factories and search index. Delay the hidden specialist libraries as one group.
window.installDeferredPalettes = () => {
  const proto = Sidebar.prototype
  const show = proto.showPalette
  const title = proto.getPaletteTitle
  const update = proto.updateSearchIndex
  const matches = proto.getShapeMatches
  const search = proto.searchEntries
  const shape = proto.getLibraryShape
  const searched = new WeakMap()
  const pending = new WeakMap()
  const panels = new WeakMap()
  const eager = new WeakSet()

  proto.registerDesktopPalettes = function(register) {
    searched.delete(this)
    pending.delete(this)
    panels.delete(this)
    if (eager.has(this) || !Editor.isSimpleModern() || this.createdSearchIndex != null || this.customEntries != null ||
        this.appendCustomLibraries || mxSettings.getLibraryOrder()?.length) {
      register()
    } else {
      pending.set(this, register)
    }
  }

  // Factories index their entries before building panels. Replay both builders to preserve virtual sizing.
  function indexEntries(sidebar,register) {
    const jobs = []
    const restore = []
    try {
      for (const method of ['addPalette','addPaletteFunctions']) {
        const original = sidebar[method]
        const own = Object.hasOwn(sidebar,method)
        restore.push(() => {
          if (own) sidebar[method] = original
          else delete sidebar[method]
        })
        sidebar[method] = (...args) => { jobs.push({method,args}) }
      }
      register()
    } finally {
      for (const reset of restore) reset()
    }
    panels.set(sidebar,jobs)
  }

  proto.loadDesktopPalettes = function(indexOnly=false) {
    const sidebar = this
    const register = pending.get(sidebar)
    const jobs = panels.get(sidebar)
    if (!register && (indexOnly || !jobs)) return
    pending.delete(sidebar)
    panels.delete(sidebar)
    const before = new Set(Object.keys(sidebar.palettes))
    try {
      if (indexOnly) return indexEntries(sidebar,register)
      if (jobs) {
        for (const {method,args} of jobs) sidebar[method](...args)
      } else register()
    } catch (error) {
      // A factory can fail after adding panels. Refresh clears partial DOM and indexes.
      console.warn(error)
      eager.add(sidebar)
      sidebar.refresh()
      return
    }
    // showEntries may already have visited these IDs. Only the caller decides what to reveal.
    for (const id of Object.keys(sidebar.palettes)) {
      if (!before.has(id)) show.call(sidebar,id,false)
    }
    if (sidebar.defaultPaletteOrder) {
      const added = sidebar.getCurrentPaletteOrder().filter(id => !before.has(id))
      sidebar.defaultPaletteOrder.push(...added)
      sidebar.applyPaletteOrder()
    }
  }

  // Shape search and the inline toolbar read library names before a panel is visible.
  proto.getPaletteTitle = function(id) {
    if (!this.palettes[id]) {
      const job = panels.get(this)?.find(({args}) => args[0] === id)
      if (job) return mxUtils.trim(job.args[1])
    }
    return title.call(this,id)
  }

  proto.showPalette = function(id,visible) {
    if (visible !== false && !this.palettes[id]) this.loadDesktopPalettes()
    return show.apply(this,arguments)
  }
  // A search result can be dragged before the idle style index reaches its library.
  proto.searchEntries = function(term,count,page,success,...rest) {
    return search.call(this,term,count,page,(results,...more) => {
      if (!this.isStyleToLibsLoaded()) {
        const libs = searched.get(this) || new Map()
        for (const entry of results) {
          for (const lib of entry.parentLibraries || []) libs.set(this.getPaletteIdForLibrary(lib),lib)
        }
        searched.set(this,libs)
      }
      return success(results,...more)
    },...rest)
  }

  // Restore saved recent shapes without building their hidden panels.
  proto.getLibraryShape = function(id,name,key,title) {
    const known = shape.apply(this,arguments)
    if (known || !id || (!name && !key)) return known
    if (!this.libraryPalettes?.[id]) this.loadDesktopPalettes(true)
    for (const lib of Object.keys(this.libraryPalettes?.[id] || {})) {
      const hit = this.getShapeEntry({id,lib},name,key,title)
      if (hit) return hit
    }
    return known
  }

  // A copied shape can come from an unopened library. Finish the style map
  // before the editor decides whether to add it to Recent Shapes.
  // A similar shape can hide an exact match in an unopened library.
  proto.getShapeMatches = function(style) {
    const found = matches.call(this,style)
    if (!style) return found
    const key = this.getKeyStyle(style)
    if (found?.[0]?.key === key || (!key && !this.getShapeName(style))) return found
    if (!pending.has(this)) {
      if (this.isStyleToLibsLoaded() || !searched.has(this)) return found
      const name = this.getShapeName(style)
      const exact = new Map()
      for (const lib of searched.get(this).values()) {
        if (this.getShapeEntry(lib,name,key)) exact.set(lib.id,{name,key,lib})
      }
      return exact.size ? [...exact.values()] : found
    }
    if (!this.isStyleToLibsLoaded()) {
      this.updateStyleToLibs()
      const known = matches.call(this,style)
      if (known?.[0]?.key === key) return known
    }
    this.loadDesktopPalettes()
    this.updateStyleToLibs()
    return matches.call(this,style)
  }

  // Both search scopes share an index. Populate it in upstream order even if
  // the first query only searches visible libraries.
  proto.updateSearchIndex = function() {
    this.loadDesktopPalettes(true)
    return update.apply(this,arguments)
  }
}
