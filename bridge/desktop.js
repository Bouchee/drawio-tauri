(() => {
  const rawInvoke = window.__TAURI__.core.invoke
  async function invoke(command,args,options) {
    try { return await rawInvoke(command,args,options) }
    catch (error) {
      if (typeof error === 'string' && error.startsWith('mx:')) {
        throw mxResources.get(error.slice(3),null,error)
      }
      throw error
    }
  }
  // A failed report must not trigger another unhandled rejection.
  const report = error => invoke('report', {message: String(error)}).catch(console.error)
  window.addEventListener('error', e => report(e.message))
  window.addEventListener('unhandledrejection', e => report(e.reason))
  const pdfName = name => /\.pdf$/i.test(name)
  const asUrl = blob => new Promise((resolve, reject) =>
    EditorUi.readEmbedBlob(blob, 'dataUrl', resolve, event => reject(event.target.error)))
  let editorUi
  function handle(entry, saveAs = false) {
    if (!entry) throw new DOMException('Cancelled', 'AbortError')
    const {id, name} = entry
    // A handle has one immutable baseline. Synchronization registers a new handle.
    let descriptor, released = false, committed = false
    const describe = (bytes, modified) => new File([bytes], name,
      {lastModified: modified, type: /\.jpe?g$/i.test(name) ? 'image/jpeg' : /\.gif$/i.test(name) ? 'image/gif' : /\.png$/i.test(name) ? 'image/png' : /\.svg$/i.test(name) ? 'image/svg+xml' : pdfName(name) ? 'application/pdf' : ''})
    return {
      kind: 'file', name, id, path:entry.path,
      get committed() { return committed },
      async release() {
        if (released) return
        released = true
        descriptor = undefined
        await invoke('release_document',{id}).catch(report)
      },
      async queryPermission({mode} = {}) {
        // App.loadFileSystemEntry only handles fulfilled permission requests.
        if (mode !== 'readwrite') return 'granted'
        try { return await invoke('writable',{id}) ? 'granted' : 'denied' }
        catch (error) { report(error); return 'denied' }
      },
      async isSameEntry(other) { return other.id === id },
      async getFile(library = false) {
        if (released) throw Error('Unknown document')
        if (!descriptor) {
          const {data, modified} = await invoke('read_document', {id,skipRecent:saveAs || library === true})
          if (released) throw Error('Unknown document')
          descriptor ??= describe(window.decodeDiagramBase64(data), modified)
        }
        return descriptor
      },
      async createWritable() {
        let payload, content
        return {
          async write(value) {
            if (pdfName(name) && typeof value === 'string') {
              if (editorUi.getCurrentFile()?.fileHandle?.id !== id || !/^\s*<(mxfile|mxGraphModel)\b/.test(value)) {
                throw new Error(mxResources.get('didYouMeanToExportToPdf'))
              }
              value = await editorUi.desktopPdf({embed:true,xml:value,restore:true,capture:editorUi.desktopPdfMode(true)})
            }
            content = value
            payload = typeof value === 'string' ? {text:value}
              : {data:(await asUrl(new Blob([value]))).split(',')[1]}
          },
          async close() {
            const modified = await invoke('write_document', {id, ...payload, saveAs, backup:window.desktopSetting('desktop.backup')})
            committed = true
            if (saveAs) {
              saveAs = false
              editorUi.refreshRecent()
            }
            if (descriptor) descriptor = describe(content, modified)
          },
          async abort() { payload = content = undefined }
        }
      }
    }
  }
  const source = () => editorUi?.getCurrentFile()?.fileHandle?.id ?? null
  window.showOpenFilePicker = async ({purpose='open'} = {}) => [handle(await invoke('pick',{
    name:null, purpose, filters:purpose === 'import' ? [] : window.desktopOpenFilters
  }))]
  window.showSaveFilePicker = async ({suggestedName,purpose='save'} = {}) => {
    const name = suggestedName || editorUi.defaultFilename
    const ext = name.split('.').pop().toLowerCase()
    const filters = purpose === 'saveLibrary' ? editorUi.createLibraryFileSystemFilters()
      : purpose === 'export' ? window.desktopExportFilters(ext) : editorUi.createFileSystemFilters(ext)
    return handle(await invoke('pick',{purpose,source:source(),name,filters}),purpose === 'save')
  }
  // Both launch paths consume the same first job, including job zero.
  let firstJob
  if (window.cliViewer) window.preloadViewerJob = async () => {
    firstJob = await invoke('cli_job',{jobId:window.cliJobId})
    return firstJob
  }
  window.desktopReady = ui => {
    if (window.desktopCli) {
      let jobId = window.cliJobId
      const run = async () => {
        if (!window.cliSvg) window.installExports(ui,invoke)
        do {
          const profile = window.cliProfile
          if (profile) profile.ready = Date.now()
          const job = firstJob ?? await invoke('cli_job',{jobId})
          firstJob = null
          const result = await window.renderCli(ui, job, jobId)
          const data = typeof result === 'string' ? result : (await asUrl(new Blob([result]))).split(',')[1]
          if (profile) profile.encoded = Date.now()
          jobId = await invoke('cli_done',{jobId,data,profile,reuse:window.canReuseCli?.(ui)})
          if (jobId != null && profile) window.cliProfile = {reused:true}
        } while (jobId != null)
      }
      // Rust ignores stale job IDs if the result arrived but its acknowledgement failed.
      run().catch(e=>invoke('cli_done',{jobId,error:String(e?.message || e)})).catch(report)
      return
    }
    window.installEnvironment(ui,invoke)
    editorUi = ui
    window.installSaveFilters(ui)
    if (mxClient.IS_WIN && Editor.isSimpleModern()) {
      // WebView2 stalls when it first blurs the canvas. Only X/Y hints have adjacent pairs.
      const style = document.createElement('style')
      style.textContent = `.geDiagramContainer > .geHint.geSmHint:has(> .geSmHintPair + .geSmHintPair) {
        background:var(--sm-surface); backdrop-filter:none;
      }`
      document.head.appendChild(style)
      // WebView2 can anchor the initial Fusion layout below the search field.
      if (ui.sidebar?.wrapper) requestAnimationFrame(() => {
        const panel = ui.sidebar.wrapper
        const input = panel.querySelector('#geOmniSearch')
        if (mxSettings.settings.search && panel.scrollTop > 0 && input?.offsetWidth &&
            input.getBoundingClientRect().top < panel.getBoundingClientRect().top) {
          panel.scrollTop = 0
        }
      })
    }
    let liveReady = false
    let initialRead
    function finishOpen() {
      initialRead = null
      const blank = ui.desktopBlank
      delete ui.desktopBlank
      // fileLoaded handles its own recovery dialog and creates a blank on cancellation.
      if (blank && !ui.getCurrentFile() && !ui.fileLoadedError) blank()
      if (!liveReady) ui.refreshRecent()
      liveReady = true
    }
    if (window.desktopDiagnostics) report('ready ' + EditorUi.VERSION + ' native=' + EditorUi.nativeFileSupport)
    const syncTitle = () => invoke('set_title',{title: document.title})
    new MutationObserver(syncTitle).observe(document.querySelector('title'), {childList:true, subtree:true})
    syncTitle()
    const drafts = window.createDrafts(ui, payload => invoke('snapshot',payload))
    let closing = false
    EditorUi.enableDrafts = false
    let draftTimer
    // WebKit can suspend timers when another editor covers this window.
    const tick = () => {
      if (!closing && EditorUi.draftSaveDelay > 0) drafts.tick()
    }
    window.addEventListener('blur',tick)
    document.addEventListener('visibilitychange',() => { if (document.hidden) tick() })
    ui.scheduleDrafts = () => {
      clearInterval(draftTimer)
      const seconds = mxSettings.getDraftSaveDelay() ?? 5
      EditorUi.draftSaveDelay = seconds * 1000
      if (seconds > 0) draftTimer = setInterval(tick, EditorUi.draftSaveDelay)
    }
    ui.scheduleDrafts()
    const readSettings = raw => {
      try {
        const parsed = raw ? JSON.parse(raw) : null
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
      } catch { return null }
    }
    const readDiskSettings = () => {
      try { return readSettings(localStorage.getItem(mxSettings.key)) }
      catch { return null }
    }
    const snapshotSettings = value => {
      const out = Object.create(null)
      if (!value || typeof value !== 'object' || Array.isArray(value)) return out
      for (const key of Object.keys(value)) {
        const json = JSON.stringify(value[key])
        if (json !== undefined) out[key] = json
      }
      return out
    }
    let settingsBase = snapshotSettings(mxSettings.settings)
    if (typeof mxSettings.load === 'function') {
      const loadSettings = mxSettings.load.bind(mxSettings)
      mxSettings.load = () => {
        loadSettings()
        settingsBase = snapshotSettings(mxSettings.settings)
      }
    }
    if (typeof mxSettings.save === 'function') {
      const saveSettings = mxSettings.save.bind(mxSettings)
      mxSettings.save = () => {
        if (!Editor.isSettingsEnabled() || !mxSettings.settings || typeof mxSettings.settings !== 'object') {
          return saveSettings()
        }
        delete mxSettings.settings.isNew
        mxSettings.settings.version = mxSettings.currentVersion
        const current = snapshotSettings(mxSettings.settings)
        const disk = readDiskSettings()
        if (disk && disk.configVersion == Editor.configVersion) {
          const merged = {...disk}
          for (const key of new Set([...Object.keys(settingsBase), ...Object.keys(current)])) {
            if (current[key] === settingsBase[key]) continue
            if (key in current) merged[key] = JSON.parse(current[key])
            else delete merged[key]
          }
          for (const key of Object.keys(mxSettings.settings)) {
            if (!Object.hasOwn(merged, key)) delete mxSettings.settings[key]
          }
          Object.assign(mxSettings.settings, merged)
        }
        saveSettings()
        const saved = readDiskSettings()
        if (saved) settingsBase = snapshotSettings(saved)
      }
    }
    window.addEventListener('storage', event => {
      if (event.key !== mxSettings.key || !event.newValue) return
      const incoming = readSettings(event.newValue)
      if (!incoming || incoming.configVersion != Editor.configVersion ||
          !mxSettings.settings || typeof mxSettings.settings !== 'object') return
      const next = snapshotSettings(incoming)
      const current = snapshotSettings(mxSettings.settings)
      for (const key of new Set([...Object.keys(settingsBase), ...Object.keys(next)])) {
        if (current[key] !== settingsBase[key]) continue
        if (key in next) mxSettings.settings[key] = JSON.parse(next[key])
        else delete mxSettings.settings[key]
      }
      settingsBase = next
      const seconds = mxSettings.getDraftSaveDelay() ?? 5
      if (seconds * 1000 !== EditorUi.draftSaveDelay) ui.scheduleDrafts()
    })
    const savePending = window.installDocumentSave(ui,drafts)
    ui.saveLocalFile = async (data, filename, mime, encoded) => {
      let file
      try {
        file = await window.showSaveFilePicker({suggestedName:filename,purpose:'export'})
        const writer = await file.createWritable()
        await writer.write(encoded ? ui.base64ToBlob(data,mime) : data)
        await writer.close()
        return true
      } catch (e) {
        if (e.name !== 'AbortError') ui.handleError({message:String(e)})
        return false
      } finally {
        await file?.release?.()
      }
    }
    async function boundFile(source,desc,xml) {
      const editable = await source.queryPermission({mode:'readwrite'}) === 'granted'
      return new LocalFile(ui,xml,desc.name,false,source,desc,editable)
    }
    window.readDesktopFile = async fileHandle => {
      if (!pdfName(fileHandle.name)) {
        return new Promise((resolve,reject) => ui.loadFileSystemEntry(fileHandle,resolve,reject))
      }
      const desc = await fileHandle.getFile()
      const xml = window.diagramImport.pdf(await asUrl(desc))
      return boundFile(fileHandle,desc,xml)
    }
    const {foreign} = window.diagramImport
    const openFileHandle = ui.openFileHandle.bind(ui)
    ui.openFileHandle = async (data,name,file,temp,source,editable,done,error,cancel) => {
      if (source?.id != null && /^\s*(?:<\?xml[^>]*>\s*)?<mxlibrary\b/.test(data)) {
        ui.spinner.stop()
        try {
          await ui.openDesktopLibrary(source,data)
          cancel?.()
        } catch (e) {
          if (error) error(e)
          else ui.handleError({message:String(e?.message || e)})
        } finally {
          if (source === initialRead) finishOpen()
        }
        return
      }
      if (!foreign(name)) {
        if (!source?.release) return openFileHandle(data,name,file,temp,source,editable,done,error,cancel)
        // Opening can wait for a discard prompt or an asynchronous importer.
        const finish = callback => (...args) => {
          if (source === initialRead) finishOpen()
          if (ui.fileLoadedError || ui.getCurrentFile()?.fileHandle !== source) source.release()
          callback?.(...args)
        }
        const fail = finish(error || ((e,title) => ui.handleError(e,title)))
        try {
          return await openFileHandle(data,name,file,temp,source,editable,finish(done),fail,finish(cancel))
        } catch (e) { fail(e) }
        return
      }
      try {
        const current = ui.getCurrentFile()
        const xml = await window.diagramImport.convert(ui,file,name,window.launchTransform?.mermaidImage)
        if (ui.getCurrentFile() !== current) throw Error(mxResources.get('fileChanged'))
        window.diagramImport.model(xml,name)
        ui.spinner.stop()
        // Converted XML must never autosave over a source file.
        ui.openLocalFile(xml,name.replace(/\.[^.]+$/,'.drawio'),true,null,null,null,done,cancel)
      } catch (e) {
        ui.spinner.stop()
        if (error) error(e)
        else ui.handleError({message:String(e?.message || e)})
      } finally {
        await source?.release?.()
      }
    }
    function markUnsaved(file) {
      file.setModified(true)
      file.addUnsavedStatus()
    }
    // A null index releases the native locks without discarding a recovery candidate.
    const cancelDraft = () => invoke('choose_draft',{index:null,restore:false}).catch(report)
    async function chooseDraft(source) {
      const list = await invoke('file_drafts',{id:source.id})
      if (!list.length) return
      const choice = await new Promise(resolve => {
        const choose = restore => i => {
          ui.hideDialog()
          resolve({index:Number(i || 0),restore})
        }
        const dlg = new DraftDialog(ui,mxResources.get('unsavedChanges'),
          list.length === 1 ? list[0].data : null,choose(true),choose(false),null,null,null,
          list.length > 1 ? list : null)
        const size = ui.getDraftLayoutSize?.(dlg,640,480) || {width:640,height:480}
        ui.showDialog(dlg.container,size.width,size.height,true,false)
        dlg.init()
      })
      let file
      if (choice.restore) {
        const xml = list[choice.index].data
        window.diagramImport.model(xml,source.name)
        file = await boundFile(source,await source.getFile(),xml)
      }
      return {file,commit:() => invoke('choose_draft',choice)}
    }
    window.desktopOpen = async entry => {
      const source = handle(entry)
      if (!foreign(entry.name)) {
        try {
          const draft = await chooseDraft(source)
          if (draft?.file) {
            ui.fileLoaded(draft.file)
            if (ui.fileLoadedError || ui.getCurrentFile() !== draft.file) throw Error(mxResources.get('draftReadErr'))
            markUnsaved(draft.file)
            finishOpen()
          }
          if (draft) await draft.commit()
          if (draft?.file) return
        } catch (error) {
          await cancelDraft()
          ui.handleError({message:String(error)})
          if (ui.getCurrentFile()?.fileHandle === source) return
        }
      }
      if (!pdfName(entry.name) && !foreign(entry.name)) {
        initialRead = source
        return ui.loadFileSystemEntry(source,null,(e,title) => {
          finishOpen()
          source.release()
          ui.handleError(e,title)
        },finishOpen)
      }
      const fail = e => {
        // Creating the fallback document closes dialogs, so show the error afterwards.
        finishOpen()
        ui.handleError({message:String(e?.message || e)})
      }
      try {
        if (foreign(entry.name)) return await ui.openFileHandle(null,entry.name,await source.getFile(),true,source,null,null,fail)
        ui.fileLoaded(await window.readDesktopFile(source))
      } catch (e) {
        fail(e)
      } finally {
        if (ui.getCurrentFile()?.fileHandle !== source) await source.release()
      }
    }
    async function readSelection(source) {
      if (!pdfName(source.name) && foreign(source.name)) {
        const xml = await window.diagramImport.convert(ui,await source.getFile(),source.name)
        return new LocalFile(ui,xml,source.name.replace(/\.[^.]+$/,'.drawio'),true)
      }
      return window.readDesktopFile(source)
    }
    // Keep the current document attached until the user accepts an upstream recovery candidate.
    async function recoverSelection(next,data,error) {
      const candidates = await new Promise(resolve => ui.getRecoveryData(next,data,error,resolve))
      if (!candidates.length) throw error
      const single = candidates.length === 1 && candidates[0]
      const accepted = await new Promise(resolve => ui.handleError({
        message:String(error?.message || error),
        alternateAction:{label:single ? single.label : mxResources.get('recover'),
          funct:() => { resolve(true); ui.hideDialog() }}
      },mxResources.get('errorLoadingFile'),() => resolve(false),true))
      if (!accepted) return
      if (single) {
        if (!single.lossy) return single
        return new Promise(resolve => ui.confirm(mxResources.get('recoveryWarning'),
          () => resolve(single),() => resolve(),null,null,null,() => setTimeout(resolve,0)))
      }
      return new Promise(resolve => {
        // The chooser hides itself before opening the copy. Recheck the original revision first.
        const chooser = Object.create(ui)
        chooser.hideDialog = () => ui.hideDialog()
        chooser.showDialog = (...args) => ui.showDialog(...args,() => setTimeout(resolve,0))
        chooser.openRecoveredCopy = candidate => resolve(candidate)
        chooser.showRecoveryDialog(candidates,next.getTitle())
      })
    }
    // Only the original untouched document can accept a file from the OS.
    function offerInitial(blank) {
      const {graph,undoManager} = ui.editor
      const revision = blank?.lastChanged
      const title = blank?.getTitle()
      const model = graph.model
      const invalidate = () => {
        if (!blank) return
        blank = null
        // mxEventSource walks the live listener array during CHANGE.
        queueMicrotask(() => model.removeListener(invalidate))
      }
      if (blank) model.addListener(mxEvent.CHANGE,invalidate)
      const available = () => blank && blank === ui.getCurrentFile() &&
        blank.lastChanged === revision && blank.getTitle() === title && !blank.fileHandle && !blank.savingFile &&
        !window.desktopIsUnsaved(blank) && !ui.fileLoadedError && !ui.dialogs?.length &&
        !graph.isEditing() && !graph.isMouseDown && graph.isEnabled() && !graph.model.updateLevel &&
        !savePending() && !syncBusy() && !undoManager.history.length && ui.pages?.length === 1 &&
        model === graph.model && model.getChildCount(model.getRoot()) === 1 &&
        model.getChildCount(graph.getDefaultParent()) === 0

      window.desktopOpenInitial = async () => {
        delete window.desktopOpenInitial
        const open = {canReuse:available,retry:false}
        try {
          if (closing || !available()) open.retry = true
          else await window.desktopOpenInPlace(open,null)
        } finally {
          invalidate()
          await invoke('finish_initial',{retry:open.retry}).catch(report)
        }
      }
    }
    async function replaceDocument(keepWindow = false, confirmDiscard = null, open = null) {
      if (closing || savePending()) return
      closing = true
      let paused, selected, draftChoice, recovery
      try {
        if (!open?.canReuse) ui.editor.graph.stopEditing(false)
        const file = ui.getCurrentFile()
        if (file?.savingFile) return
        // DrawioFile replaces lastChanged on every edit, even when already dirty.
        const revision = file?.lastChanged
        const original = file?.fileHandle
        const finish = async (discard = false, replacement = null) => {
          // A user edit during the asynchronous read wins. Cancel and read errors never retry.
          if (open?.canReuse && !open.canReuse()) {
            open.retry = true
            return
          }
          if (file !== ui.getCurrentFile()) return
          if (file?.savingFile || ui.editor.graph.isEditing() || (open && (savePending() || file?.fileHandle !== original)) ||
              file?.lastChanged !== revision || (!discard && file && window.desktopIsUnsaved(file))) {
            if (EditorUi.draftSaveDelay > 0) await drafts.tick()
            return
          }
          if (!keepWindow) {
            await invoke('close_editor')
            paused = null
            return
          }
          const next = replacement || new LocalFile(ui,ui.emptyDiagramXml,null,true)
          // fileLoaded closes the old file before opening the new one. Keep its unsaved data for rollback.
          if (discard) {
            if (replacement) file.setData(ui.getFileData(true))
            file.setModified(false)
          }
          if (recovery) ui.openRecoveredCopy(recovery,selected.name)
          else ui.fileLoaded(next,!!replacement)
          if (ui.fileLoadedError || (recovery ? ui.getCurrentFile() === file : ui.getCurrentFile() !== next)) {
            if (discard && ui.getCurrentFile() === file) markUnsaved(file)
            if (replacement) throw Error(mxResources.get('errorLoadingFile'))
            return
          }
          if (draftChoice?.file) markUnsaved(next)
          await file?.fileHandle?.release?.()
          if (replacement) await drafts.clear()
          if (draftChoice) {
            await draftChoice.commit()
            draftChoice = null
          }
          return true
        }
        const modified = file && window.desktopIsUnsaved(file)
        if (modified) {
          // An outstanding autosave must not commit changes while the user considers Discard.
          if (file.autosaveThread != null) paused = file
          file.clearAutosave()
          if (EditorUi.draftSaveDelay > 0) await drafts.checkpoint(file)
          const choice = confirmDiscard ? await confirmDiscard() : await invoke('close_choice')
          if (file !== ui.getCurrentFile()) return
          if (choice === 'save') {
            if (!await ui.saveFile(false)) return
            return await finish()
          }
          if (choice !== 'discard') return
        }
        if (open) {
          if (file !== ui.getCurrentFile() || file?.lastChanged !== revision) return
          if (open.canReuse) {
            const entry = await invoke('claim_initial')
            if (!entry) return
            selected = handle(entry)
            if (!open.canReuse()) {
              open.retry = true
              return
            }
          } else {
            selected = open.path == null ? (await window.showOpenFilePicker())[0]
              : handle(await invoke('open_recent',{path:open.path}))
          }
          if (!selected) return
          if (selected.id != null && !foreign(selected.name)) {
            // Release candidate locks even if reading a chosen draft fails.
            draftChoice = await chooseDraft(selected).catch(async e => {
              await cancelDraft()
              throw e
            })
          }
          let next = draftChoice?.file || await readSelection(selected)
          const data = ui.validateFileData(next.getData())
          // The normal window loader also recognizes foreign content such as GraphML in .xml files.
          if (open.canReuse && !draftChoice && !/^\s*(?:<\?xml[^>]*>\s*)?<(?:mxfile|mxGraphModel|mxlibrary)\b/.test(data)) {
            open.retry = true
            return
          }
          if (/^\s*(?:<\?xml[^>]*>\s*)?<mxlibrary\b/.test(data)) {
            if (foreign(selected.name)) {
              ui.loadLibrary(new LocalLibrary(ui,data,next.getTitle()))
              ui.showSidebar()
            } else {
              await ui.openDesktopLibrary(selected,data)
              selected = null
            }
            return
          }
          // Decode all pages before detaching the current document or clearing its draft.
          let root
          try {
            root = data && mxUtils.parseXml(data).documentElement
            if (!draftChoice && root?.nodeName === 'graphml') {
              const result = await window.diagramImport.graphML(ui,root,data,selected.name)
              next = new LocalFile(ui,result.data,result.title,true)
              root = result.model
            }
            // WebKit can return complete pages alongside a parsererror for a damaged tail.
            if (!root || Editor.extractParserError(root) != null || !ui.getPagesForNode(root).length) {
              throw Error(mxResources.get('notADiagramFile'))
            }
          } catch (error) {
            if (draftChoice || !next.fileHandle || root?.nodeName === 'graphml') throw error
            recovery = await recoverSelection(next,data,error)
            if (!recovery) return
          }
          return await finish(modified,next)
        }
        await drafts.clear()
        return await finish(modified)
      } catch (e) {
        if (e?.name !== 'AbortError') ui.handleError({message:String(e?.message || e)})
      } finally {
        if (draftChoice) await cancelDraft()
        if (selected && ui.getCurrentFile()?.fileHandle !== selected) await selected.release?.()
        closing = false
        if (paused && paused === ui.getCurrentFile() && paused.isModified() &&
            !paused.savingFile && paused.autosaveThread == null && paused.isAutosave()) {
          paused.fileChanged(false)
        }
      }
    }
    window.desktopClose = (keepWindow = false, confirmDiscard = null) =>
      replaceDocument(keepWindow, confirmDiscard, null)
    window.desktopOpenInPlace = (open = {}, confirmDiscard = null) =>
      replaceDocument(true, confirmDiscard, open)
    window.installExports(ui,invoke)
    window.installMenu(ui,invoke)
    window.installUrlImport(ui,asUrl,invoke)
    const syncBusy = window.installSync(ui,handle,invoke)
    window.installLive(ui, () => liveReady, () => closing || savePending() || syncBusy())
    window.installLibraries(ui,handle,invoke)
    invoke('ready').then(async ({initial, entry, draft, copy, pdfBatch, pdfSeries}) => {
      if (initial) offerInitial(ui.getCurrentFile())
      ui.desktopPdfBatch = pdfBatch
      ui.desktopPdfSeries = pdfSeries
      if (copy) {
        const file = new LocalFile(ui,copy.xml,copy.title,true)
        ui.fileLoaded(file)
        if (ui.fileLoadedError || ui.getCurrentFile() !== file) throw Error(mxResources.get('errorLoadingFile'))
        markUnsaved(file)
      }
      if (entry) await window.desktopOpen(entry)
      if (draft) await drafts.restore(draft)
      // Normal files finish in openFileHandle after the asynchronous FileReader.
      if (!initialRead) finishOpen()
      if (!window.desktopDiagnostics) return
      setTimeout(() => {
        const graph = ui.editor.graph
        const cells = graph.getChildVertices(graph.getDefaultParent())
        report(JSON.stringify({
          version: EditorUi.VERSION,
          fusion: Editor.isSimpleModern() && !!document.querySelector('.geSimpleModern') &&
            !!document.querySelector('link[rel="stylesheet"][href*="fusion.min.css"]'),
          canvas: [graph.container.clientWidth,graph.container.clientHeight],
          vertices: cells.length,
          rendered: cells.filter(c => graph.view.getState(c)?.shape?.node?.isConnected).length,
          local: !!ui.getCurrentFile()?.fileHandle
        }))
      }, 2000)
    }).catch(error => {
      finishOpen()
      ui.showError(mxResources.get('errorLoadingFile'), String(error), mxResources.get('ok'))
    })
  }
})()
