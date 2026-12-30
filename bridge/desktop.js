(() => {
  const native = window.nativePreview === true
  const rawInvoke = window.desktop.invoke
  async function invoke(command,args) {
    // Publish the blocked menu before the picker takes focus.
    if (native && command === 'pick') editorUi?.updateAppMenu?.()
    try { return await rawInvoke(command,args) }
    catch (error) {
      const message = error?.message ?? error
      if (typeof message === 'string' && message.startsWith('mx:')) {
        throw mxResources.get(message.slice(3),null,message)
      }
      throw error
    }
  }
  // Reporting a failed IPC call must not trigger another unhandled rejection.
  const report = error => invoke('report', {message: String(error)}).catch(console.error)
  window.addEventListener('error', e => report(e.message))
  window.addEventListener('unhandledrejection', e => report(e.reason))
  const pdfName = name => /\.pdf$/i.test(name)
  const asUrl = blob => new Promise((resolve, reject) =>
    EditorUi.readEmbedBlob(blob, 'dataUrl', resolve, event => reject(event.target.error)))
  let editorUi
  function handle(entry) {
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
          const {data, modified} = await invoke('read_document', {id,library:library === true})
          if (released) throw Error('Unknown document')
          descriptor ??= describe(Uint8Array.fromBase64?.(data) ?? Uint8Array.from(atob(data), c => c.charCodeAt(0)), modified)
        }
        return descriptor
      },
      async createWritable() {
        let payload, content
        return {
          async write(value) {
            if (native && /\.png$/i.test(name) && typeof value === 'string') throw Error(mxResources.get('unsupportedFormat'))
            if (pdfName(name) && typeof value === 'string') {
              if (editorUi.getCurrentFile()?.fileHandle?.id !== id || !/^\s*<(mxfile|mxGraphModel)\b/.test(value)) {
                throw new Error(mxResources.get('didYouMeanToExportToPdf'))
              }
              value = await editorUi.desktopPdf({embed:true,xml:value,restore:true})
            }
            content = value
            payload = typeof value === 'string' ? {text:value}
              : {data:(await asUrl(new Blob([value]))).split(',')[1]}
          },
          async close() {
            const modified = await invoke('write_document', {id, ...payload, backup:window.desktopSetting('desktop.backup',true)})
            committed = true
            // Keep first reads on the native path for recent-file registration.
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
    return handle(await invoke('pick',{purpose,source:source(),name,filters}))
  }
  function installNativeFiles(ui) {
    ui.saveEmbeddedImage = async (blob,name,live) => {
      const data = (await asUrl(blob)).split(',')[1]
      if (!live()) return
      const target = await invoke('pick',{purpose:'image',source:source(),name,filters:[]})
      if (!target) return
      const {id} = target
      if (!live()) return invoke('release_document',{id})
      await invoke('write_image',{id,data})
    }
    // Native snapshots own recovery. Keep the browser draft store disabled.
    EditorUi.enableDrafts = false
    ui.smShareBtn?.remove()
    ui.actions.get('share')?.setVisible(false)
    ui.editor.diagramFileTypes = ui.editor.diagramFileTypes.filter(type =>
      ['drawio','png','svg','pdf'].includes(type.extension))
    ui.editor.diagramFileTypes.push({description:'diagramXmlDesc', extension:'xml', mimeType:'text/xml'})
    window.desktopOpenFilters = [{name:'draw.io', extensions:ui.editor.diagramFileTypes.map(type => type.extension)}]
    ui.actions.get('import')?.setVisible(false)
    ui.menus.get('exportAs').funct = (menu,parent) => ui.menus.addMenuItem(menu,'exportPdf',parent)
    ui.pickFile = () => window.desktopClose(true,null,{})
    ui.actions.get('open').funct = ui.pickFile
    ui.actions.get('new').funct = () => invoke('new_window',{copy:null}).catch(report)
    ui.actions.get('close').funct = () => window.desktopClose()
    ui.actions.addAction('exit', () => invoke('quit_editors').catch(report))
    ui.actions.get('new').shortcut = Editor.ctrlKey + '+N'
    ui.actions.get('open').shortcut = Editor.ctrlKey + '+O'
    // Keep services without a native handler out of both Fusion and the system menu.
    ui.menus.hiddenMenuItems = {...ui.menus.hiddenMenuItems, openRecent:true, newLibrary:true,
      openLibrary:true, openLibraryFrom:true, plugins:true, openDevTools:true, lastExport:true,
      simpleExport:true, quickStart:true, website:true, support:true}
    if (mxClient.IS_WIN) {
      for (const [name,code,shortcut] of [['close',87,'Ctrl+W'],['exit',81,'Ctrl+Q'],['fullscreen',122,'F11']]) {
        ui.actions.get(name).shortcut = shortcut
        ui.keyHandler.bindAction(code,name !== 'fullscreen',name)
      }
      // Fusion's File button builds the diagram menu instead of the desktop File menu.
      const diagram = ui.menus.get('diagram')
      const build = diagram.funct
      diagram.funct = function(menu,parent) {
        build.apply(this,arguments)
        ui.menus.addMenuItem(menu,'exit',parent)
      }
    }
    window.desktop.on('close-requested', async () => {
      if (!await window.desktopClose()) await invoke('cancel_close').catch(report)
    })
  }
  function nativeCloseChoice(ui) {
    return new Promise(resolve => ui.showError(mxResources.get('unsavedChanges'),
      mxResources.get('allChangesLost'), mxResources.get('cancel'), () => resolve('cancel'), null,
      mxResources.get('save'), () => resolve('save'),
      mxResources.get('discardChanges'), () => { ui.hideDialog(); resolve('discard') },
      440, null, true, () => setTimeout(() => resolve('cancel'),0)))
  }
  window.desktopReady = ui => {
    if (window.desktopCli) {
      let jobId = window.cliJobId
      const run = async () => {
        do {
          const profile = window.cliProfile
          let completion
          try {
            if (!window.cliSvg && jobId === window.cliJobId) window.installExports(ui)
            if (profile) profile.ready = Date.now()
            const result = await window.renderCli(ui, await invoke('cli_job',{jobId}), jobId)
            const data = typeof result === 'string' ? result : (await asUrl(new Blob([result]))).split(',')[1]
            if (profile) profile.encoded = Date.now()
            completion = {jobId,data,profile,reuse:window.canReuseCli?.(ui)}
          } catch (error) {
            completion = {jobId,error:String(error?.message || error)}
          }
          // A failed acknowledgement must not resubmit an already completed job.
          jobId = await invoke('cli_done',completion)
          if (jobId != null && profile) window.cliProfile = {reused:true}
        } while (jobId != null)
      }
      run().catch(report)
      return
    }
    window.installMac(ui,invoke)
    editorUi = ui
    window.installSaveFilters(ui)
    // WebView2 can anchor the initial Fusion layout below the search field.
    if (mxClient.IS_WIN && Editor.isSimpleModern() && ui.sidebar?.wrapper) {
      requestAnimationFrame(() => {
        const panel = ui.sidebar.wrapper
        const input = panel.querySelector('#geOmniSearch')
        if (mxSettings.settings.search && panel.scrollTop > 0 && input?.offsetWidth &&
            input.getBoundingClientRect().top < panel.getBoundingClientRect().top) {
          panel.scrollTop = 0
        }
      })
    }
    let liveReady = false
    report('ready ' + EditorUi.VERSION + ' native=' + EditorUi.nativeFileSupport)
    if (native) installNativeFiles(ui)
    // WebKit blocks window.open. Send only the document data, never the source handle.
    ui.actions.get('makeCopy').funct = () => {
      const file = ui.getCurrentFile()
      if (!file) return
      ui.editor.graph.stopEditing(false)
      const copy = {title:ui.getCopyFilename(file),xml:ui.getFileData(true)}
      return invoke('new_window',{copy}).catch(error => ui.handleError({message:String(error)}))
    }
    const syncTitle = () => invoke('set_title',{title: document.title})
    new MutationObserver(syncTitle).observe(document.querySelector('title'), {childList:true, subtree:true})
    syncTitle()
    const drafts = window.createDrafts(ui, payload => invoke('snapshot',payload))
    let closing = false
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
    window.addEventListener('storage', event => {
      if (event.key === mxSettings.key && event.newValue) {
        const seconds = JSON.parse(event.newValue).draftSaveDelay ?? 5
        if (seconds * 1000 === EditorUi.draftSaveDelay) return
        mxSettings.setDraftSaveDelay(seconds)
        ui.scheduleDrafts()
      }
    })
    const savePending = window.installDocumentSave(ui,drafts)
    const outputPending = window.installExports(ui)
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
    window.readDesktopFile = async fileHandle => {
      const desc = await fileHandle.getFile()
      const xml = window.diagramImport.pdf(await asUrl(desc))
      return new LocalFile(ui,xml,desc.name,false,fileHandle,desc,true)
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
          liveReady = true
        }
        return
      }
      if (!foreign(name)) {
        if (!source?.release) return openFileHandle(data,name,file,temp,source,editable,done,error,cancel)
        // Opening can wait for a discard prompt or an asynchronous importer.
        const finish = callback => (...args) => {
          liveReady = true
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
    async function chooseDraft(source) {
      const list = await invoke('file_drafts',{id:source.id})
      if (!list.length) return
      const {index,restore} = await new Promise(resolve => {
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
      if (restore) {
        const xml = list[index].data
        window.diagramImport.model(xml,source.name)
        const desc = await source.getFile()
        const file = new LocalFile(ui,xml,source.name,false,source,desc,
          await source.queryPermission({mode:'readwrite'}) === 'granted')
        return {index,restore,file}
      }
      return {index,restore}
    }
    async function recover(source) {
      const choice = await chooseDraft(source)
      if (!choice) return false
      const {index,restore,file} = choice
      if (restore) {
        ui.fileLoaded(file)
        if (ui.fileLoadedError || ui.getCurrentFile() !== file) throw Error(mxResources.get('draftReadErr'))
        ui.setMode(App.MODE_DEVICE)
        file.setModified(true)
        file.addUnsavedStatus()
        liveReady = true
      }
      await invoke('choose_draft',{index,restore})
      return restore
    }
    window.desktopOpen = async entry => {
      const source = handle(entry)
      if (!native && !foreign(entry.name)) {
        try { if (await recover(source)) return }
        catch (error) {
          await invoke('choose_draft',{index:null,restore:false}).catch(report)
          ui.handleError({message:String(error)})
          if (ui.getCurrentFile()?.fileHandle === source) return
        }
      }
      if (!pdfName(entry.name) && !foreign(entry.name)) {
        return ui.loadFileSystemEntry(source,null,(e,title) => {
          liveReady = true
          source.release()
          ui.handleError(e,title)
        })
      }
      try {
        if (foreign(entry.name)) return await ui.openFileHandle(null,entry.name,await source.getFile(),true,source)
        const file = await window.readDesktopFile(source)
        ui.fileLoaded(file)
        ui.setMode(App.MODE_DEVICE)
      } catch (e) {
        ui.handleError({message:String(e)})
      } finally {
        if (ui.getCurrentFile()?.fileHandle !== source) await source.release()
      }
    }
    async function readSelection(source) {
      if (pdfName(source.name)) return window.readDesktopFile(source)
      if (foreign(source.name)) {
        const xml = await window.diagramImport.convert(ui,await source.getFile(),source.name)
        return new LocalFile(ui,xml,source.name.replace(/\.[^.]+$/,'.drawio'),true)
      }
      return new Promise((resolve,reject) => ui.loadFileSystemEntry(source,resolve,reject))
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
    window.desktopClose = async (keepWindow = false, confirmDiscard = null, open = null) => {
      if (closing || savePending() || (native && (ui.dialog || outputPending()))) return
      closing = true
      let paused, selected, draftChoice, recovery
      try {
        ui.editor.graph.stopEditing(false)
        const file = ui.getCurrentFile()
        if (file?.savingFile) return
        // DrawioFile replaces lastChanged on every edit, even when already dirty.
        const revision = file?.lastChanged
        let original = file?.fileHandle
        const finish = async (discard = false, replacement = null) => {
          if (file !== ui.getCurrentFile()) return
          if (file?.savingFile || ui.editor.graph.isEditing() || (open && (savePending() || file?.fileHandle !== original)) ||
              file?.lastChanged !== revision || (!discard && file && window.desktopIsUnsaved(file))) {
            if (EditorUi.draftSaveDelay > 0) await drafts.tick()
            return
          }
          if (!keepWindow) {
            await invoke('close_editor')
            paused = null
            return true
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
            if (discard && ui.getCurrentFile() === file) {
              file.setModified(true)
              file.addUnsavedStatus()
            }
            if (replacement) throw Error(mxResources.get('errorLoadingFile'))
            return
          }
          if (draftChoice?.restore) {
            next.setModified(true)
            next.addUnsavedStatus()
          }
          await file?.fileHandle?.release?.()
          if (replacement) await drafts.clear()
          if (draftChoice) {
            const {index,restore} = draftChoice
            await invoke('choose_draft',{index,restore})
            draftChoice = null
          }
          // Native opens resolve here, without going through openFileHandle.
          if (native) liveReady = true
          return true
        }
        let modified = file && window.desktopIsUnsaved(file)
        if (modified) {
          // An outstanding autosave must not commit changes while the user considers Discard.
          if (file.autosaveThread != null) paused = file
          file.clearAutosave()
          if (EditorUi.draftSaveDelay > 0) await drafts.checkpoint(file)
          const choice = confirmDiscard ? await confirmDiscard() : native ? await nativeCloseChoice(ui) : await invoke('close_choice')
          if (file !== ui.getCurrentFile()) return
          if (choice === 'save') {
            if (!await ui.saveFile(false)) return
            if (!open) return await finish()
            original = file.fileHandle
            modified = false
          } else if (choice !== 'discard') return
        }
        if (open) {
          if (file !== ui.getCurrentFile() || file?.lastChanged !== revision) return
          if (open.entry) selected = handle(open.entry)
          else selected = open.path == null ? (await window.showOpenFilePicker())[0]
            : handle(await invoke('open_recent',{path:open.path}))
          if (!selected) return
          if (selected.id != null && !foreign(selected.name)) {
            // Release candidate locks even if reading a chosen draft fails.
            draftChoice = await chooseDraft(selected).catch(async e => {
              await invoke('choose_draft',{index:null,restore:false}).catch(report)
              throw e
            })
          }
          const next = draftChoice?.file || await readSelection(selected)
          const data = ui.validateFileData(next.getData())
          if (/^\s*(?:<\?xml[^>]*>\s*)?<mxlibrary\b/.test(data)) {
            if (native) throw Error(mxResources.get('notADiagramFile'))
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
          try {
            const root = data && mxUtils.parseXml(data).documentElement
            // WebKit can return complete pages alongside a parsererror for a damaged tail.
            if (!root || Editor.extractParserError(root) != null || !ui.getPagesForNode(root).length) {
              throw Error(mxResources.get('notADiagramFile'))
            }
          } catch (error) {
            if (draftChoice || !next.fileHandle) throw error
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
        if (draftChoice) await invoke('choose_draft',{index:null,restore:false}).catch(report)
        if (selected && ui.getCurrentFile()?.fileHandle !== selected) await selected.release?.()
        closing = false
        if (paused && paused === ui.getCurrentFile() && paused.isModified() &&
            !paused.savingFile && paused.autosaveThread == null && paused.isAutosave()) {
          paused.fileChanged(false)
        }
      }
    }
    const busy = () => closing || savePending() || (native && outputPending())
    const blocked = native ? busy : undefined
    window.installMenu(ui,blocked)
    if (!native) window.installUrlImport(ui,asUrl,invoke)
    const syncBusy = window.installSync(ui,handle,invoke,blocked)
    window.installLive(ui, () => liveReady, () => busy() || syncBusy())
    if (!native) window.installLibraries(ui,handle)
    invoke('ready').then(async ({entry, draft, copy, pdfBatch, pdfSeries}) => {
      ui.desktopPdfBatch = pdfBatch
      ui.desktopPdfSeries = pdfSeries
      if (copy) {
        const file = new LocalFile(ui,copy.xml,copy.title,true)
        ui.fileLoaded(file)
        if (ui.fileLoadedError || ui.getCurrentFile() !== file) throw Error(mxResources.get('errorLoadingFile'))
        file.setModified(true)
        file.addUnsavedStatus()
      }
      if (entry && native) await window.desktopClose(true,null,{entry})
      else if (entry) await window.desktopOpen(entry)
      if (draft) await drafts.restore(draft)
      // Tauri opens ordinary files asynchronously via openFileHandle.
      if (!entry || (!native && (pdfName(entry.name) || foreign(entry.name)))) liveReady = true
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
    }).catch(error => ui.showError(mxResources.get('errorLoadingFile'), String(error), mxResources.get('ok')))
      .finally(() => {
        // Open may return without a file after a cancelled recovery or a read error.
        const create = ui.desktopBlank
        if (!create) return
        delete ui.desktopBlank
        if (!ui.getCurrentFile()) {
          create()
          liveReady = true
        }
      })
  }
})()
